import type { Database } from "../store.js";
import { dayIn } from "../time.js";

export interface DailyCounts {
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
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
}

/**
 * Throughput, merges, reverts, cycle time, and escalations over the last
 * `days` days in `zone` (UTC by default), for one factory project or all of
 * them, read from the task log and the merge record.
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
      `SELECT m.at, m.revert FROM merges m JOIN tasks c ON c.id = m.task_id
       WHERE m.at >= ?${repoFilter}`,
    )
    .all(since, ...repoArgs) as { at: string; revert: number }[];
  // A revert counts when its revert PR merged, so a task that re-enters Reverting counts once.
  for (const merge of merges) {
    const counts = byDay.get(dayOf(merge.at));
    if (counts === undefined) continue;
    if (merge.revert === 1) counts.reverts += 1;
    else counts.merges += 1;
  }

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
  };
}
