import type { Database } from "../store.js";
import { ThreadEvents } from "../t3/events.js";
import { dayIn } from "../time.js";
import { ROLE_LABELS } from "./stats.js";
import { TaskStore } from "./tasks.js";

/** The time scales the numbers group by, in the order the page offers them. */
export const BUCKETS = ["day", "week", "month"] as const;
export type Bucket = (typeof BUCKETS)[number];

/** The roles of the coding threads Analytics counts, as ROLE_LABELS names them. */
type Role = "engineer" | "reviewer";

interface BucketCounts {
  /** The bucket's first calendar day, as YYYY-MM-DD, in the zone the numbers were asked for: the day itself, a Monday, or the 1st. */
  start: string;
  /** The period covers only some of the bucket's days, as for a week or month cut by its start or end. */
  partial: boolean;
  /** Distinct PRs that first reached the merge gate in the period in this bucket. */
  prs: number;
  /** Reviews started: each time a task entered Reviewing with a PR, so one PR can count again. */
  reviews: number;
  merges: number;
  reverts: number;
  escalations: number;
  abandoned: number;
  /** Median hours from first thread to Done for tasks done in the bucket, or null when none were. */
  cycleHours: number | null;
  /** Recorded cost, in US dollars, of the threads each role started in the bucket. */
  spend: Record<Role, number>;
  /** Recorded input and output tokens of the threads each role started in the bucket. */
  tokens: Record<Role, number>;
  /** Lines added and deleted by the PRs merged in the bucket whose size was recorded. */
  added: number;
  deleted: number;
  /** PRs merged in the bucket whose size was not recorded, which added and deleted leave out. */
  unsized: number;
}

/** What the engineer and reviewer threads started in the period used, as far as it was recorded. */
interface Usage {
  threads: number;
  /** Threads with no recorded cost, which spend leaves out. */
  unpriced: number;
  /** Threads with no recorded tokens, which tokens leaves out. */
  uncounted: number;
  /** Null when no thread had a recorded cost. */
  spend: number | null;
  /** Null when no thread had recorded tokens. */
  tokens: number | null;
}

export interface Analytics {
  bucket: Bucket;
  buckets: BucketCounts[];
  totals: {
    prs: number;
    reviews: number;
    merges: number;
    reverts: number;
    escalations: number;
    abandoned: number;
  };
  /** Hours from a task's first thread to Done, for tasks done in the period. */
  cycleHours: { median: number | null; p90: number | null; count: number };
  usage: Usage & { byModel: (Usage & { model: string })[] };
  /**
   * What the engineer and reviewer threads of each task with a PR merged in the period cost over
   * the task's life. A task with a thread whose cost was not recorded is left out and counted.
   */
  taskCost: { average: number | null; median: number | null; count: number; unpriced: number };
  /** Lines changed, added plus deleted, of the PRs merged in the period whose size was recorded. */
  prSize: {
    merged: number;
    /** Merged PRs whose size was not recorded, which every other figure here leaves out. */
    unrecorded: number;
    added: number;
    deleted: number;
    average: number | null;
    median: number | null;
  };
  /**
   * Review rounds of the tasks whose PRs merged in the period, each round one entry into review
   * over the task's life.
   */
  reviews: {
    merged: number;
    /** The percentage of merged PRs with exactly one review round, or null when none merged. */
    firstPass: number | null;
    averageRounds: number | null;
  };
}

const DAY_MS = 86_400_000;

function emptyUsage(): Usage {
  return { threads: 0, unpriced: 0, uncounted: 0, spend: null, tokens: null };
}

function average(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
}

/** The middle value of a sorted list, or the mean of the two middle values when its length is even. */
function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

// Calendar days step in UTC from a date in the zone, so a zone's DST change moves no day.
function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function dayOfMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The first day of the bucket a day falls in: itself, the Monday on or before it, or the 1st of its month. */
function bucketStart(day: string, bucket: Bucket): string {
  if (bucket === "day") return day;
  if (bucket === "month") return `${day.slice(0, 7)}-01`;
  const ms = dayMs(day);
  return dayOfMs(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS);
}

/** The first day of the bucket after the one that starts on the given day. */
function nextStart(start: string, bucket: Bucket): string {
  if (bucket === "day") return dayOfMs(dayMs(start) + DAY_MS);
  if (bucket === "week") return dayOfMs(dayMs(start) + 7 * DAY_MS);
  const date = new Date(dayMs(start));
  return dayOfMs(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/**
 * Throughput, merges, reverts, cycle time, escalations, thread spend and tokens, PR size, and
 * review rounds over the last so many days, or since the first recorded one with "all", grouped
 * by day, Monday-start week, or calendar month in the given zone (UTC by default), for one
 * factory project or all of them, read from the task log, the merge record, and the recorded
 * thread usage.
 */
export function analytics(
  db: Database,
  options: {
    repo?: string;
    days?: number | "all";
    bucket?: Bucket;
    now?: Date;
    zone?: string;
  } = {},
): Analytics {
  const span = options.days ?? 30;
  const bucket = options.bucket ?? "day";
  const zone = options.zone ?? "UTC";
  const dayOf = (iso: string): string => dayIn(iso, zone);
  const today = dayIn((options.now ?? new Date()).getTime(), zone);
  const spanFirst = span === "all" ? undefined : dayOfMs(dayMs(today) - (span - 1) * DAY_MS);
  // No zone is more than 14 hours ahead of UTC, so reading from a day early covers the first day;
  // the rows before it fall on no day in the period and are skipped.
  const since = spanFirst === undefined ? "" : new Date(dayMs(spanFirst) - DAY_MS).toISOString();
  const repoFilter = options.repo === undefined ? "" : " AND c.repo = ?";
  const repoArgs = options.repo === undefined ? [] : [options.repo];

  const events = db
    .prepare(
      `SELECT e.kind, e.at, e.detail, c.repo FROM task_events e JOIN tasks c ON c.id = e.task_id
       WHERE e.at >= ? AND e.kind IN ('stage:Reviewing', 'stage:Merging', 'stage:Escalated', 'stage:Reverting', 'stage:Abandoned')${repoFilter}
       ORDER BY e.at, e.id`,
    )
    .all(since, ...repoArgs) as { kind: string; at: string; detail: string; repo: string }[];
  const merges = db
    .prepare(
      `SELECT m.at, m.revert, m.task_id AS taskId, m.additions, m.deletions
       FROM merges m JOIN tasks c ON c.id = m.task_id
       WHERE m.at >= ?${repoFilter}`,
    )
    .all(since, ...repoArgs) as {
    at: string;
    revert: number;
    taskId: number;
    additions: number | null;
    deletions: number | null;
  }[];
  const done = db
    .prepare(
      `SELECT c.started_at AS startedAt, e.at AS doneAt FROM tasks c
       JOIN task_events e ON e.task_id = c.id AND e.kind = 'stage:Done'
       WHERE e.at >= ? AND c.started_at IS NOT NULL${repoFilter}`,
    )
    .all(since, ...repoArgs) as { startedAt: string; doneAt: string }[];
  const threads = new ThreadEvents(db);
  // No zone is more than 12 hours behind UTC, so reading to two days after today covers today.
  const until = new Date(dayMs(today) + 2 * DAY_MS).toISOString();
  const used = threads.threadUse({ since, until }, options.repo ?? null);

  const eventDays = events.map((event) => dayOf(event.at));
  const mergeDays = merges.map((merge) => dayOf(merge.at));
  const threadDays = used.map((row) => dayOf(row.createdAt));
  const cycles = done
    .map((row) => ({
      day: dayOf(row.doneAt),
      hours: (Date.parse(row.doneAt) - Date.parse(row.startedAt)) / 3_600_000,
    }))
    .filter(({ hours }) => Number.isFinite(hours) && hours >= 0);
  // All time starts on the first day anything was recorded, or today when nothing was.
  const first =
    spanFirst ??
    [...eventDays, ...mergeDays, ...threadDays, ...cycles.map((cycle) => cycle.day)].reduce(
      (least, day) => (day < least ? day : least),
      today,
    );

  const buckets: BucketCounts[] = [];
  const byStart = new Map<string, BucketCounts>();
  for (let start = bucketStart(first, bucket); start <= today; start = nextStart(start, bucket)) {
    const last = dayOfMs(dayMs(nextStart(start, bucket)) - DAY_MS);
    const counts: BucketCounts = {
      start,
      partial: start < first || last > today,
      prs: 0,
      reviews: 0,
      merges: 0,
      reverts: 0,
      escalations: 0,
      abandoned: 0,
      cycleHours: null,
      spend: { engineer: 0, reviewer: 0 },
      tokens: { engineer: 0, reviewer: 0 },
      added: 0,
      deleted: 0,
      unsized: 0,
    };
    buckets.push(counts);
    byStart.set(start, counts);
  }
  const bucketOf = (day: string): BucketCounts | undefined =>
    day < first || day > today ? undefined : byStart.get(bucketStart(day, bucket));

  const gated = new Set<string>();
  events.forEach((event, index) => {
    const counts = bucketOf(eventDays[index] ?? "");
    if (counts === undefined) return;
    const pr = /^PR #(\d+)/.exec(event.detail)?.[1];
    // A PR reaches the gate through review, or straight to Merging when the policy needs none.
    if (
      event.kind === "stage:Reviewing" ||
      (event.kind === "stage:Merging" && event.detail.includes("needs no review"))
    ) {
      if (pr === undefined) return;
      if (event.kind === "stage:Reviewing") counts.reviews += 1;
      const key = `${event.repo}#${pr}`;
      if (!gated.has(key)) {
        gated.add(key);
        counts.prs += 1;
      }
    } else if (event.kind === "stage:Escalated") counts.escalations += 1;
    else if (event.kind === "stage:Abandoned") counts.abandoned += 1;
  });

  const merged: typeof merges = [];
  const sizes: number[] = [];
  // A revert counts when its revert PR merged, so a task that re-enters Reverting counts once.
  merges.forEach((merge, index) => {
    const counts = bucketOf(mergeDays[index] ?? "");
    if (counts === undefined) return;
    if (merge.revert === 1) {
      counts.reverts += 1;
      return;
    }
    counts.merges += 1;
    merged.push(merge);
    if (merge.additions !== null && merge.deletions !== null) {
      counts.added += merge.additions;
      counts.deleted += merge.deletions;
      sizes.push(merge.additions + merge.deletions);
    } else counts.unsized += 1;
  });
  sizes.sort((a, b) => a - b);
  const mergedTasks = [...new Set(merged.map((merge) => merge.taskId))];
  const entries = new TaskStore(db).reviewEntries(mergedTasks);
  const rounds = merged.map((merge) => entries.get(merge.taskId) ?? 0);

  const usage = { ...emptyUsage(), byModel: new Map<string, Usage>() };
  const use = (into: Usage, cost: number | null, tokens: number | null): void => {
    into.threads += 1;
    if (cost === null) into.unpriced += 1;
    else into.spend = (into.spend ?? 0) + cost;
    if (tokens === null) into.uncounted += 1;
    else into.tokens = (into.tokens ?? 0) + tokens;
  };
  used.forEach((row, index) => {
    const counts = bucketOf(threadDays[index] ?? "");
    if (counts === undefined) return;
    const role = ROLE_LABELS[row.kind] as Role;
    const tokens =
      row.input === null && row.output === null ? null : (row.input ?? 0) + (row.output ?? 0);
    if (row.cost !== null) counts.spend[role] += row.cost;
    if (tokens !== null) counts.tokens[role] += tokens;
    use(usage, row.cost, tokens);
    let model = usage.byModel.get(row.model);
    if (model === undefined) {
      model = emptyUsage();
      usage.byModel.set(row.model, model);
    }
    use(model, row.cost, tokens);
  });

  const taskUse = new Map(threads.taskThreadUse(mergedTasks).map((row) => [row.taskId, row]));
  const costs: number[] = [];
  for (const id of mergedTasks) {
    const task = taskUse.get(String(id));
    if (task !== undefined && task.priced === task.threads) costs.push(task.cost ?? 0);
  }
  costs.sort((a, b) => a - b);

  const all: number[] = [];
  const perBucket = new Map<BucketCounts, number[]>();
  for (const cycle of cycles) {
    const counts = bucketOf(cycle.day);
    if (counts === undefined) continue;
    all.push(cycle.hours);
    const hours = perBucket.get(counts) ?? [];
    hours.push(cycle.hours);
    perBucket.set(counts, hours);
  }
  for (const [counts, hours] of perBucket) {
    counts.cycleHours = percentile(
      hours.sort((a, b) => a - b),
      0.5,
    );
  }
  all.sort((a, b) => a - b);

  const sum = (
    key:
      "prs" | "reviews" | "merges" | "reverts" | "escalations" | "abandoned" | "added" | "deleted",
  ): number => buckets.reduce((total, counts) => total + counts[key], 0);
  return {
    bucket,
    buckets,
    totals: {
      prs: sum("prs"),
      reviews: sum("reviews"),
      merges: sum("merges"),
      reverts: sum("reverts"),
      escalations: sum("escalations"),
      abandoned: sum("abandoned"),
    },
    cycleHours: {
      median: percentile(all, 0.5),
      p90: percentile(all, 0.9),
      count: all.length,
    },
    usage: {
      threads: usage.threads,
      unpriced: usage.unpriced,
      uncounted: usage.uncounted,
      spend: usage.spend,
      tokens: usage.tokens,
      byModel: [...usage.byModel]
        .map(([model, modelUse]) => ({ model, ...modelUse }))
        .sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0) || a.model.localeCompare(b.model)),
    },
    taskCost: {
      average: average(costs),
      median: median(costs),
      count: costs.length,
      unpriced: mergedTasks.length - costs.length,
    },
    prSize: {
      merged: merged.length,
      unrecorded: merged.length - sizes.length,
      added: sum("added"),
      deleted: sum("deleted"),
      average: average(sizes),
      median: median(sizes),
    },
    reviews: {
      merged: merged.length,
      firstPass:
        merged.length === 0
          ? null
          : (rounds.filter((count) => count === 1).length / merged.length) * 100,
      averageRounds: average(rounds),
    },
  };
}
