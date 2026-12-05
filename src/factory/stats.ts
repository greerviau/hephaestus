import type { Database } from "../store.js";
import { ThreadEvents, type ThreadUse } from "../t3/events.js";

/** The longest window a stats call may ask for. */
const MAX_WINDOW_DAYS = 365;

export interface StatsWindow {
  /** What the owner asked for, such as `7d`. */
  label: string;
  since: string;
  until: string;
}

/**
 * A time window such as `24h`, `7d`, or `30d` ending now. Without one the
 * window is the last 7 days.
 */
export function parseWindow(window: string | undefined, now: Date): StatsWindow {
  const label = (window ?? "7d").trim().toLowerCase();
  const match = /^(\d{1,4})([hd])$/.exec(label);
  const amount = match === null ? 0 : Number(match[1]);
  const unit = match?.[2];
  const hours = unit === "d" ? amount * 24 : amount;
  if (match === null || amount < 1 || hours > MAX_WINDOW_DAYS * 24) {
    throw new Error(
      `The window "${window ?? ""}" is not valid. Use a number of hours or days, such as 24h, 7d, or 30d, up to ${String(MAX_WINDOW_DAYS)}d.`,
    );
  }
  return {
    label,
    since: new Date(now.getTime() - hours * 3_600_000).toISOString(),
    until: now.toISOString(),
  };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
}

function round(value: number, places = 1): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** A task done in a window, as stats, charts, and plots count it. */
interface DoneTask {
  id: number;
  repo: string;
  prNumber: number | null;
  startedAt: string | null;
  /** When the task reached Done for the first time. */
  doneAt: string;
  /** Review rounds over the task's whole life, across escalation and restart. */
  rounds: number;
  /** When its PR's merge was recorded, or null when no merge is recorded. */
  mergedAt: string | null;
}

/**
 * The tasks whose first Done falls in the window, in the order they were done. A task is done
 * once, so a later Done after a revert does not move it.
 */
export function doneTasks(db: Database, window: StatsWindow, repo: string | null): DoneTask[] {
  return db
    .prepare(
      `SELECT c.id, c.repo, c.pr_number AS prNumber, c.started_at AS startedAt, d.doneAt,
         c.rounds + c.earlier_rounds AS rounds, m.at AS mergedAt
       FROM (SELECT task_id, MIN(at) AS doneAt FROM task_events WHERE kind = 'stage:Done'
             GROUP BY task_id) d
       JOIN tasks c ON c.id = d.task_id
       LEFT JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number
       WHERE (@repo IS NULL OR c.repo = @repo) AND d.doneAt >= @since AND d.doneAt <= @until
       ORDER BY d.doneAt, c.id`,
    )
    .all({ repo, since: window.since, until: window.until }) as DoneTask[];
}

/** A task's PR that Hephaestus merged in a window, as the changelog report lists it. */
export interface MergedPr {
  repo: string;
  prNumber: number;
  /** The PR's title, or the task's when the merge recorded none. */
  title: string;
  issueNumber: number | null;
  mergedAt: string;
  /** Whether a revert PR for this merge has merged since. */
  reverted: boolean;
}

/**
 * The task PRs whose recorded merge falls in the window, in merge order. A merge
 * counts as reverted when a revert of its task merged after it and before the task's next merge.
 */
export function mergedPrs(db: Database, window: StatsWindow, repo: string | null): MergedPr[] {
  const rows = db
    .prepare(
      `SELECT m.repo, m.pr_number AS prNumber, COALESCE(m.title, c.title) AS title,
         c.issue_number AS issueNumber, m.at AS mergedAt,
         EXISTS (SELECT 1 FROM merges r WHERE r.task_id = m.task_id AND r.revert = 1 AND r.at >= m.at
           AND NOT EXISTS (SELECT 1 FROM merges n WHERE n.task_id = m.task_id AND n.revert = 0
             AND n.at > m.at AND n.at <= r.at)) AS reverted
       FROM merges m JOIN tasks c ON c.id = m.task_id
       WHERE m.revert = 0 AND m.at >= @since AND m.at <= @until AND (@repo IS NULL OR m.repo = @repo)
       ORDER BY m.at`,
    )
    .all({ repo, since: window.since, until: window.until }) as (Omit<MergedPr, "reverted"> & {
    reverted: number;
  })[];
  return rows.map((row) => ({ ...row, reverted: row.reverted === 1 }));
}

interface FactoryStats {
  window: StatsWindow;
  repo: string | null;
  /** Tasks as they stand now, not limited to the window. */
  tasksByStage: Record<string, number>;
  /** Tasks that reached Done in the window. */
  completed: number;
  /** Completed tasks per day over the window. */
  perDay: number;
  /** Hours from a task's first thread to Done, for tasks done in the window. */
  cycleHours: { median: number | null; p90: number | null; count: number };
  /** Review rounds of the tasks done in the window. */
  reviewRounds: { average: number | null; max: number | null; count: number };
  escalations: { total: number; byTarget: Record<string, number>; reasons: EscalationReason[] };
  /** Issues waiting for the owner, as they stand now. */
  heldIssues: { repo: string; awaitingOwner: number }[];
}

interface EscalationReason {
  taskId: number;
  repo: string;
  to: string;
  reason: string;
  at: string;
}

/** Tasks, throughput, cycle time, review rounds, escalations, and held issues. */
export function factoryStats(
  db: Database,
  options: { repo?: string | undefined; window?: string | undefined; now?: Date } = {},
): FactoryStats {
  const now = options.now ?? new Date();
  const window = parseWindow(options.window, now);
  const repo = options.repo ?? null;

  const stages = db
    .prepare(
      `SELECT stage, COUNT(*) AS n FROM tasks WHERE (@repo IS NULL OR repo = @repo) GROUP BY stage ORDER BY stage`,
    )
    .all({ repo }) as { stage: string; n: number }[];

  const done = doneTasks(db, window, repo);
  const cycles = done
    .filter((row) => row.startedAt !== null)
    .map((row) => (Date.parse(row.doneAt) - Date.parse(row.startedAt ?? "")) / 3_600_000)
    .filter((hours) => Number.isFinite(hours) && hours >= 0)
    .sort((a, b) => a - b);
  const rounds = done.map((row) => row.rounds);
  const days = (Date.parse(window.until) - Date.parse(window.since)) / 86_400_000;

  const escalationRows = db
    .prepare(
      `SELECT e.task_id AS taskId, c.repo, e.at, e.detail FROM task_events e JOIN tasks c ON c.id = e.task_id
       WHERE e.kind = 'stage:Escalated' AND e.at >= @since AND e.at <= @until
         AND (@repo IS NULL OR c.repo = @repo) ORDER BY e.id`,
    )
    .all({ repo, since: window.since, until: window.until }) as {
    taskId: number;
    repo: string;
    at: string;
    detail: string;
  }[];
  const reasons = escalationRows.map((row): EscalationReason => {
    // The pipeline records an escalation as "to the <target>: <reason>".
    const match = /^to the (\S+?):\s*([\s\S]*)$/.exec(row.detail);
    return {
      taskId: row.taskId,
      repo: row.repo,
      to: match?.[1] ?? "owner",
      reason: (match?.[2] ?? row.detail).trim(),
      at: row.at,
    };
  });
  const byTarget: Record<string, number> = {};
  for (const reason of reasons) byTarget[reason.to] = (byTarget[reason.to] ?? 0) + 1;

  const held = db
    .prepare(
      `SELECT repo, COUNT(*) AS awaitingOwner
       FROM issues WHERE state = 'awaiting-owner' AND closed = 0
         AND (@repo IS NULL OR repo = @repo) GROUP BY repo ORDER BY repo`,
    )
    .all({ repo }) as { repo: string; awaitingOwner: number }[];

  return {
    window,
    repo,
    tasksByStage: Object.fromEntries(stages.map((row) => [row.stage, row.n])),
    completed: done.length,
    perDay: days > 0 ? round(done.length / days, 2) : 0,
    cycleHours: {
      median: roundOrNull(percentile(cycles, 0.5)),
      p90: roundOrNull(percentile(cycles, 0.9)),
      count: cycles.length,
    },
    reviewRounds: {
      average:
        rounds.length === 0 ? null : round(rounds.reduce((a, b) => a + b, 0) / rounds.length),
      max: rounds.length === 0 ? null : Math.max(...rounds),
      count: rounds.length,
    },
    escalations: { total: reasons.length, byTarget, reasons },
    heldIssues: held,
  };
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : round(value);
}

/** What one group of threads used, with each total only when it was recorded. */
interface UsageGroup {
  threads: number;
  /** Threads with recorded token counts. */
  withTokens: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Threads with a recorded cost. */
  withCost: number;
  costUsd: number | null;
}

interface UsageStats {
  window: StatsWindow;
  repo: string | null;
  total: UsageGroup;
  /** Implement and review threads, as engineer and reviewer. */
  byRole: Record<string, UsageGroup>;
  byModel: Record<string, UsageGroup>;
  /** The tasks with the most threads first, at most 20. */
  byTask: (UsageGroup & { taskId: number; repo: string; title: string })[];
}

/** The role each kind of coding thread plays, as reports name it. */
export const ROLE_LABELS: Record<string, string> = { implement: "engineer", review: "reviewer" };

function emptyGroup(): UsageGroup {
  return {
    threads: 0,
    withTokens: 0,
    inputTokens: null,
    outputTokens: null,
    withCost: 0,
    costUsd: null,
  };
}

function add(group: UsageGroup, row: ThreadUse): void {
  group.threads += 1;
  if (row.input !== null || row.output !== null) {
    group.withTokens += 1;
    group.inputTokens = (group.inputTokens ?? 0) + (row.input ?? 0);
    group.outputTokens = (group.outputTokens ?? 0) + (row.output ?? 0);
  }
  if (row.cost !== null) {
    group.withCost += 1;
    group.costUsd = (group.costUsd ?? 0) + row.cost;
  }
}

/** The map's entry for `key`, made with `make` when there is none. */
function slot<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const made = make();
  map.set(key, made);
  return made;
}

function tidy<T extends UsageGroup>(group: T): T {
  return { ...group, costUsd: group.costUsd === null ? null : round(group.costUsd, 4) };
}

/**
 * Token usage and cost of the engineer and reviewer threads started in the
 * window, by role, model, and task. Only recorded usage is counted: a
 * thread with no report adds to the thread count and to nothing else, so a
 * total that is null means nothing was recorded, not that nothing was used.
 */
export function usageStats(
  db: Database,
  options: { repo?: string | undefined; window?: string | undefined; now?: Date } = {},
): UsageStats {
  const window = parseWindow(options.window, options.now ?? new Date());
  const repo = options.repo ?? null;
  const rows = new ThreadEvents(db).threadUse(window, repo);

  const total = emptyGroup();
  const byRole = new Map<string, UsageGroup>();
  const byModel = new Map<string, UsageGroup>();
  const byTask = new Map<number, UsageGroup & { taskId: number; repo: string; title: string }>();
  for (const row of rows) {
    add(total, row);
    const role = ROLE_LABELS[row.kind] ?? row.kind;
    add(slot(byRole, role, emptyGroup), row);
    add(slot(byModel, row.model, emptyGroup), row);
    if (row.taskId !== null) {
      const { taskId } = row;
      add(
        slot(byTask, taskId, () => ({
          ...emptyGroup(),
          taskId,
          repo: row.repo ?? "",
          title: row.title ?? "",
        })),
        row,
      );
    }
  }
  const finish = (map: Map<string, UsageGroup>): Record<string, UsageGroup> =>
    Object.fromEntries([...map].map(([key, group]) => [key, tidy(group)]));
  return {
    window,
    repo,
    total: tidy(total),
    byRole: finish(byRole),
    byModel: finish(byModel),
    byTask: [...byTask.values()]
      .sort((a, b) => b.threads - a.threads || a.taskId - b.taskId)
      .slice(0, 20)
      .map(tidy),
  };
}

/** One implement or review thread with what it took: its minutes and what it used. */
interface ThreadCost {
  environment_id: string;
  thread_id: string;
  title: string;
  kind: string;
  task_id: number | null;
  repo: string | null;
  task_title: string | null;
  status: string;
  model: string;
  config_version: number;
  started_at: string;
  /**
   * Minutes the thread spent working, summed over its runs up to now, without the time it sat
   * ended or waiting between runs; null when it was not measured.
   */
  minutes: number | null;
  /** Input and output tokens together, or null when none were recorded. */
  tokens: number | null;
  cost_usd: number | null;
}

/** The medians over the threads of one kind that have each value. */
interface ThreadMedians {
  threads: number;
  minutes: number | null;
  tokens: number | null;
  cost_usd: number | null;
}

/** A task's threads in the window, summed; a sum is null when no thread recorded it. */
interface TaskCost {
  task_id: number;
  repo: string;
  title: string;
  threads: number;
  minutes: number | null;
  tokens: number | null;
  cost_usd: number | null;
}

const sumOrNull = (a: number | null, b: number | null): number | null =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

function median(values: (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (known.length === 0) return null;
  const middle = known.slice((known.length - 1) >> 1, (known.length >> 1) + 1);
  return round(middle.reduce((sum, value) => sum + value, 0) / middle.length, 4);
}

/**
 * The implement and review threads started in the window, oldest first, each with its
 * minutes, tokens, and cost, the medians of each kind, and each task's sums, so a thread or task
 * far above the median stands out.
 */
export function threadCosts(
  db: Database,
  window: { since: string; until: string },
  now: Date,
): {
  since: string;
  until: string;
  medians: Record<string, ThreadMedians>;
  threads: ThreadCost[];
  tasks: TaskCost[];
} {
  const since = isoTime(window.since, "since");
  const until = isoTime(window.until, "until");
  const threads = new ThreadEvents(db, () => now)
    .threadUse({ since, until }, null)
    .map((row): ThreadCost => ({
      environment_id: row.environmentId,
      thread_id: row.threadId,
      title: row.threadTitle,
      kind: row.kind,
      task_id: row.taskId,
      repo: row.repo,
      task_title: row.title,
      status: row.status,
      model: row.model,
      config_version: row.configVersion,
      started_at: row.createdAt,
      minutes: row.workMs === null ? null : round(row.workMs / 60_000),
      tokens: sumOrNull(row.input, row.output),
      cost_usd: row.cost === null ? null : round(row.cost, 4),
    }));
  const byKind = new Map<string, ThreadCost[]>();
  const byTask = new Map<number, TaskCost>();
  for (const thread of threads) {
    slot(byKind, thread.kind, () => []).push(thread);
    if (thread.task_id === null) continue;
    const { task_id } = thread;
    const task = slot(byTask, task_id, () => ({
      task_id,
      repo: thread.repo ?? "",
      title: thread.task_title ?? "",
      threads: 0,
      minutes: null,
      tokens: null,
      cost_usd: null,
    }));
    task.threads += 1;
    task.minutes = roundOrNull(sumOrNull(task.minutes, thread.minutes));
    task.tokens = sumOrNull(task.tokens, thread.tokens);
    const cost = sumOrNull(task.cost_usd, thread.cost_usd);
    task.cost_usd = cost === null ? null : round(cost, 4);
  }
  const medians = Object.fromEntries(
    [...byKind].map(([kind, rows]) => [
      kind,
      {
        threads: rows.length,
        minutes: median(rows.map((row) => row.minutes)),
        tokens: median(rows.map((row) => row.tokens)),
        cost_usd: median(rows.map((row) => row.cost_usd)),
      },
    ]),
  );
  return { since, until, medians, threads, tasks: [...byTask.values()] };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

function isoTime(value: string, name: string): string {
  const ms = Date.parse(value);
  if (!ISO_TIME.test(value) || !Number.isFinite(ms))
    throw new Error(`${name} "${value}" is not an ISO 8601 time.`);
  return new Date(ms).toISOString();
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

function hours(value: number | null): string {
  return value === null ? "not available" : `${String(value)} h`;
}

/** The factory stats as bullet lines for a chat, with no table. */
export function formatFactoryStats(stats: FactoryStats): string {
  const scope = stats.repo === null ? "all projects" : stats.repo;
  const lines = [`Factory stats for ${scope}, last ${stats.window.label}:`];
  const stages = Object.entries(stats.tasksByStage);
  lines.push(
    stages.length === 0
      ? "- Tasks by stage: there are no tasks yet."
      : `- Tasks by stage: ${stages.map(([stage, n]) => `${stage} ${String(n)}`).join(", ")}.`,
  );
  lines.push(
    `- Completed: ${plural(stats.completed, "task")} reached Done (${String(stats.perDay)} per day).`,
  );
  lines.push(
    stats.cycleHours.count === 0
      ? "- Cycle time: not available, no task with a recorded start reached Done in this window."
      : `- Cycle time (first thread to Done, ${plural(stats.cycleHours.count, "task")}): median ${hours(stats.cycleHours.median)}, 90th percentile ${hours(stats.cycleHours.p90)}.`,
  );
  lines.push(
    stats.reviewRounds.count === 0
      ? "- Review rounds: not available, no task reached Done in this window."
      : `- Review rounds per completed task: average ${String(stats.reviewRounds.average)}, most ${String(stats.reviewRounds.max)}.`,
  );
  if (stats.escalations.total === 0) lines.push("- Escalations: none in this window.");
  else {
    const targets = Object.entries(stats.escalations.byTarget)
      .map(([to, n]) => `${String(n)} to the ${to}`)
      .join(", ");
    lines.push(`- Escalations: ${String(stats.escalations.total)} (${targets}).`);
    for (const reason of stats.escalations.reasons.slice(0, 10)) {
      lines.push(`  - Task ${String(reason.taskId)} (${reason.repo}): ${reason.reason}`);
    }
  }
  if (stats.heldIssues.length === 0) lines.push("- Held issues: none.");
  else {
    lines.push("- Held issues:");
    for (const held of stats.heldIssues) {
      lines.push(`  - ${held.repo}: ${String(held.awaitingOwner)} waiting for the owner.`);
    }
  }
  return lines.join("\n");
}

function group(label: string, g: UsageGroup): string {
  const tokens =
    g.withTokens === 0
      ? "tokens not recorded"
      : `${String(g.inputTokens)} input and ${String(g.outputTokens)} output tokens` +
        (g.withTokens < g.threads
          ? ` (recorded for ${String(g.withTokens)} of ${String(g.threads)})`
          : "");
  const cost =
    g.withCost === 0
      ? "cost not recorded"
      : `$${(g.costUsd ?? 0).toFixed(2)}` +
        (g.withCost < g.threads
          ? ` (recorded for ${String(g.withCost)} of ${String(g.threads)})`
          : "");
  return `${label}: ${plural(g.threads, "thread")}, ${tokens}, ${cost}`;
}

/** The usage stats as bullet lines for a chat, with no table. */
export function formatUsageStats(stats: UsageStats): string {
  const scope = stats.repo === null ? "all projects" : stats.repo;
  const lines = [`Token usage and cost for ${scope}, last ${stats.window.label}:`];
  if (stats.total.threads === 0) {
    lines.push("- No engineer or reviewer threads started in this window.");
    return lines.join("\n");
  }
  lines.push(`- ${group("Total", stats.total)}.`);
  if (stats.total.withTokens === 0 && stats.total.withCost === 0) {
    lines.push(
      "- No token counts or cost are recorded for these threads. Thread counts are real; any token or dollar figure would be a guess.",
    );
  }
  lines.push("- By role:");
  for (const [role, g] of Object.entries(stats.byRole)) lines.push(`  - ${group(role, g)}.`);
  lines.push("- By model:");
  for (const [model, g] of Object.entries(stats.byModel)) lines.push(`  - ${group(model, g)}.`);
  if (stats.byTask.length > 0) {
    lines.push("- By task (most threads first):");
    for (const task of stats.byTask.slice(0, 10)) {
      lines.push(`  - ${group(`Task ${String(task.taskId)} ${task.title}`, task)}.`);
    }
  }
  return lines.join("\n");
}
