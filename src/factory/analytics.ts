import type { Database } from "../store.js";
import { ThreadEvents } from "../t3/events.js";
import { dayIn } from "../time.js";
import { ROLE_LABELS } from "./stats.js";
import { TaskStore } from "./tasks.js";

/** The roles of the coding threads Analytics counts, as ROLE_LABELS names them. */
type Role = "engineer" | "reviewer";

interface DailyCounts {
  /** The day, `YYYY-MM-DD`, in the zone the numbers were asked for. */
  day: string;
  /** Distinct PRs that first reached the merge gate in the window on this day. */
  prs: number;
  /** Reviews started: each time a task entered Reviewing with a PR, so one PR can count again. */
  reviews: number;
  merges: number;
  reverts: number;
  escalations: number;
  abandoned: number;
  /** Median hours from first thread to Done for tasks done that day, or null when none were. */
  cycleHours: number | null;
  /** Recorded cost, in US dollars, of the threads each role started that day. */
  spend: Record<Role, number>;
  /** Recorded input and output tokens of the threads each role started that day. */
  tokens: Record<Role, number>;
  /** Lines added and deleted by the PRs merged that day whose size was recorded. */
  added: number;
  deleted: number;
  /** PRs merged that day whose size was not recorded, which added and deleted leave out. */
  unsized: number;
}

/** What the engineer and reviewer threads started in the window used, as far as it was recorded. */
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
  days: DailyCounts[];
  totals: {
    prs: number;
    reviews: number;
    merges: number;
    reverts: number;
    escalations: number;
    abandoned: number;
  };
  /** Hours from a task's first thread to Done, for tasks done in the window. */
  cycleHours: { median: number | null; p90: number | null; count: number };
  usage: Usage & { byModel: (Usage & { model: string })[] };
  /**
   * What the engineer and reviewer threads of each task with a PR merged in the window cost over
   * the task's life. A task with a thread whose cost was not recorded is left out and counted.
   */
  taskCost: { average: number | null; median: number | null; count: number; unpriced: number };
  /** Lines changed, added plus deleted, of the PRs merged in the window whose size was recorded. */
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
   * Review rounds of the tasks whose PRs merged in the window, each round one entry into review
   * over the task's life.
   */
  reviews: {
    merged: number;
    /** The percentage of merged PRs with exactly one review round, or null when none merged. */
    firstPass: number | null;
    averageRounds: number | null;
  };
}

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

/**
 * Throughput, merges, reverts, cycle time, escalations, thread spend and tokens, PR size, and
 * review rounds over the last given number of days in the given zone (UTC by default), for one
 * factory project or all of them, read from the task log, the merge record, and the recorded
 * thread usage.
 */
export function analytics(
  db: Database,
  options: { repo?: string; days?: number; now?: Date; zone?: string } = {},
): Analytics {
  const span = options.days ?? 30;
  const zone = options.zone ?? "UTC";
  const dayOf = (iso: string): string => dayIn(iso, zone);
  // Calendar days step in UTC from today's date in the zone, so a zone's DST change moves no day.
  const today = Date.parse(`${dayIn((options.now ?? new Date()).getTime(), zone)}T00:00:00Z`);
  const first = today - (span - 1) * 86_400_000;
  // No zone is more than 14 hours ahead of UTC, so reading from a day early covers the first day;
  // the rows before it fall on no day in the window and are skipped.
  const since = new Date(first - 86_400_000).toISOString();
  const repoFilter = options.repo === undefined ? "" : " AND c.repo = ?";
  const repoArgs = options.repo === undefined ? [] : [options.repo];

  const days: DailyCounts[] = [];
  const byDay = new Map<string, DailyCounts>();
  for (let i = 0; i < span; i++) {
    const day = new Date(first + i * 86_400_000).toISOString().slice(0, 10);
    const counts: DailyCounts = {
      day,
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
    days.push(counts);
    byDay.set(day, counts);
  }

  const events = db
    .prepare(
      `SELECT e.kind, e.at, e.detail, c.repo FROM task_events e JOIN tasks c ON c.id = e.task_id
       WHERE e.at >= ? AND e.kind IN ('stage:Reviewing', 'stage:Merging', 'stage:Escalated', 'stage:Reverting', 'stage:Abandoned')${repoFilter}
       ORDER BY e.at, e.id`,
    )
    .all(since, ...repoArgs) as { kind: string; at: string; detail: string; repo: string }[];
  const gated = new Set<string>();
  for (const event of events) {
    const counts = byDay.get(dayOf(event.at));
    if (counts === undefined) continue;
    const pr = /^PR #(\d+)/.exec(event.detail)?.[1];
    // A PR reaches the gate through review, or straight to Merging when the policy needs none.
    if (
      event.kind === "stage:Reviewing" ||
      (event.kind === "stage:Merging" && event.detail.includes("needs no review"))
    ) {
      if (pr === undefined) continue;
      if (event.kind === "stage:Reviewing") counts.reviews += 1;
      const key = `${event.repo}#${pr}`;
      if (!gated.has(key)) {
        gated.add(key);
        counts.prs += 1;
      }
    } else if (event.kind === "stage:Escalated") counts.escalations += 1;
    else if (event.kind === "stage:Abandoned") counts.abandoned += 1;
  }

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
  const merged: typeof merges = [];
  const sizes: number[] = [];
  // A revert counts when its revert PR merged, so a task that re-enters Reverting counts once.
  for (const merge of merges) {
    const counts = byDay.get(dayOf(merge.at));
    if (counts === undefined) continue;
    if (merge.revert === 1) {
      counts.reverts += 1;
      continue;
    }
    counts.merges += 1;
    merged.push(merge);
    if (merge.additions !== null && merge.deletions !== null) {
      counts.added += merge.additions;
      counts.deleted += merge.deletions;
      sizes.push(merge.additions + merge.deletions);
    } else counts.unsized += 1;
  }
  sizes.sort((a, b) => a - b);
  const entries = new TaskStore(db).reviewEntries([...new Set(merged.map((m) => m.taskId))]);
  const rounds = merged.map((merge) => entries.get(merge.taskId) ?? 0);

  const threads = new ThreadEvents(db);
  const usage = { ...emptyUsage(), byModel: new Map<string, Usage>() };
  const use = (into: Usage, cost: number | null, tokens: number | null): void => {
    into.threads += 1;
    if (cost === null) into.unpriced += 1;
    else into.spend = (into.spend ?? 0) + cost;
    if (tokens === null) into.uncounted += 1;
    else into.tokens = (into.tokens ?? 0) + tokens;
  };
  const window = { since, until: new Date(today + 2 * 86_400_000).toISOString() };
  for (const row of threads.threadUse(window, options.repo ?? null)) {
    const counts = byDay.get(dayOf(row.createdAt));
    if (counts === undefined) continue;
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
  }

  const mergedTasks = [...new Set(merged.map((merge) => merge.taskId))];
  const taskUse = new Map(threads.taskThreadUse(mergedTasks).map((row) => [row.taskId, row]));
  const costs: number[] = [];
  for (const id of mergedTasks) {
    const used = taskUse.get(String(id));
    if (used !== undefined && used.priced === used.threads) costs.push(used.cost ?? 0);
  }
  costs.sort((a, b) => a - b);

  const done = db
    .prepare(
      `SELECT c.started_at AS startedAt, e.at AS doneAt FROM tasks c
       JOIN task_events e ON e.task_id = c.id AND e.kind = 'stage:Done'
       WHERE e.at >= ? AND c.started_at IS NOT NULL${repoFilter}`,
    )
    .all(since, ...repoArgs) as { startedAt: string; doneAt: string }[];
  const cycles = done
    .map((row) => ({
      day: dayOf(row.doneAt),
      hours: (Date.parse(row.doneAt) - Date.parse(row.startedAt)) / 3_600_000,
    }))
    .filter(({ day, hours }) => byDay.has(day) && Number.isFinite(hours) && hours >= 0);
  const hours = cycles.map((cycle) => cycle.hours).sort((a, b) => a - b);
  for (const counts of days) {
    const that = cycles
      .filter((cycle) => cycle.day === counts.day)
      .map((cycle) => cycle.hours)
      .sort((a, b) => a - b);
    counts.cycleHours = percentile(that, 0.5);
  }

  const sum = (
    key: "prs" | "reviews" | "merges" | "reverts" | "escalations" | "abandoned",
  ): number => days.reduce((total, counts) => total + counts[key], 0);
  return {
    days,
    totals: {
      prs: sum("prs"),
      reviews: sum("reviews"),
      merges: sum("merges"),
      reverts: sum("reverts"),
      escalations: sum("escalations"),
      abandoned: sum("abandoned"),
    },
    cycleHours: {
      median: percentile(hours, 0.5),
      p90: percentile(hours, 0.9),
      count: hours.length,
    },
    usage: {
      threads: usage.threads,
      unpriced: usage.unpriced,
      uncounted: usage.uncounted,
      spend: usage.spend,
      tokens: usage.tokens,
      byModel: [...usage.byModel]
        .map(([model, used]) => ({ model, ...used }))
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
      added: days.reduce((sum, counts) => sum + counts.added, 0),
      deleted: days.reduce((sum, counts) => sum + counts.deleted, 0),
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
