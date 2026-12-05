import type { Database } from "../store.js";
import { dayIn } from "../time.js";

/** The time scales the numbers group by, in the order the page offers them. */
export const BUCKETS = ["day", "week", "month"] as const;
export type Bucket = (typeof BUCKETS)[number];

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
}

const DAY_MS = 86_400_000;

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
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
 * Throughput, merges, reverts, cycle time, and escalations over the last
 * so many days, or since the first recorded one with "all", grouped by day,
 * Monday-start week, or calendar month in the given zone (UTC by default), for one
 * factory project or all of them, read from the task log and the merge record.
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
      `SELECT m.at, m.revert FROM merges m JOIN tasks c ON c.id = m.task_id
       WHERE m.at >= ?${repoFilter}`,
    )
    .all(since, ...repoArgs) as { at: string; revert: number }[];
  const done = db
    .prepare(
      `SELECT c.started_at AS startedAt, e.at AS doneAt FROM tasks c
       JOIN task_events e ON e.task_id = c.id AND e.kind = 'stage:Done'
       WHERE e.at >= ? AND c.started_at IS NOT NULL${repoFilter}`,
    )
    .all(since, ...repoArgs) as { startedAt: string; doneAt: string }[];

  const eventDays = events.map((event) => dayOf(event.at));
  const mergeDays = merges.map((merge) => dayOf(merge.at));
  const cycles = done
    .map((row) => ({
      day: dayOf(row.doneAt),
      hours: (Date.parse(row.doneAt) - Date.parse(row.startedAt)) / 3_600_000,
    }))
    .filter(({ hours }) => Number.isFinite(hours) && hours >= 0);
  // All time starts on the first day anything was recorded, or today when nothing was.
  const first =
    spanFirst ??
    [...eventDays, ...mergeDays, ...cycles.map((cycle) => cycle.day)].reduce(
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

  // A revert counts when its revert PR merged, so a task that re-enters Reverting counts once.
  merges.forEach((merge, index) => {
    const counts = bucketOf(mergeDays[index] ?? "");
    if (counts === undefined) return;
    if (merge.revert === 1) counts.reverts += 1;
    else counts.merges += 1;
  });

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
    key: "prs" | "reviews" | "merges" | "reverts" | "escalations" | "abandoned",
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
  };
}
