import { type Database, transaction } from "../store.js";
import type { ThreadItem } from "./adapter.js";

/** Thread statuses after which T3 runs nothing more until someone sends a message. */
export const ENDED_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
  // Set by Hephaestus when T3 no longer has the thread; its stored history stays.
  "unavailable",
]);
/** Thread statuses in which T3 runs nothing until someone answers the thread's question. */
const IDLE_STATUSES = new Set(["waiting"]);
/** The working time recorded plus, while the thread works, the span from its last status change to the at parameter. */
const WORK_AT = `CASE WHEN work_ms IS NOT NULL AND status NOT IN (${[
  ...ENDED_STATUSES,
  ...IDLE_STATUSES,
]
  .map((status) => `'${status}'`)
  .join(", ")})
    THEN work_ms + CAST(ROUND((julianday(@at) - julianday(status_at)) * 86400000) AS INTEGER)
    ELSE work_ms END`;
/** The SET terms of a status change at the at parameter, which close the span the old status started. */
const ADD_WORK = `work_ms = ${WORK_AT}, status_at = @at`;
/** Item statuses that will not change again. */
const FINAL_ITEM_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "declined",
  "interrupted",
]);
const FINAL_STATUS_PLACEHOLDERS = [...FINAL_ITEM_STATUSES].map(() => "?").join(", ");

/** What a thread used, when something recorded it. Each field is absent when it was not recorded. */
interface ThreadUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface FactoryThread {
  environmentId: string;
  threadId: string;
  title: string;
  providerInstanceId: string;
  model: string;
  /** The effort level the thread runs at; null when none was set. Absent means null. */
  effort?: string | null;
  configVersion: number;
  taskId: string | null;
  /** What the thread is for, such as `implement`, `review`, or `setup`. */
  kind?: string;
}

interface PendingLaunch extends Omit<FactoryThread, "threadId"> {
  clientRequestId: string;
  kind: string;
  updatedAt: string;
}

interface Launch {
  status: "pending" | "launched" | "failed";
  environmentId: string;
  threadId: string | null;
  providerInstanceId: string;
  model: string;
  effort: string | null;
}

export interface StoredThread extends FactoryThread {
  kind: string;
  status: string;
  /** The run T3 last reported for the thread, when a read has seen one. */
  latestRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A thread that holds a slot: one that runs, or a launch T3 has not answered yet. */
export interface Busy {
  environmentId: string;
  kind: string;
  taskId: string | null;
  /** The running thread; null for a launch. */
  threadId: string | null;
  /** The unanswered launch's request id; null for a thread. */
  clientRequestId: string | null;
}

/** A factory thread with its task, for reports on what threads used. */
export interface ThreadUse {
  environmentId: string;
  threadId: string;
  threadTitle: string;
  createdAt: string;
  status: string;
  /**
   * Time the thread spent neither ended nor waiting on an answer, summed over its runs up to now,
   * or null when it was not measured.
   */
  workMs: number | null;
  configVersion: number;
  kind: string;
  model: string;
  taskId: number | null;
  repo: string | null;
  title: string | null;
  input: number | null;
  output: number | null;
  cost: number | null;
}

/** What the implement and review threads of each task used, by task id. */
interface TaskThreadUse {
  taskId: string;
  threads: number;
  /** Threads with a recorded cost, which cost sums. */
  priced: number;
  cost: number | null;
  input: number | null;
  output: number | null;
}

/**
 * The SQL condition on a tasks row, under `alias`, that none of the task's threads waits to be
 * settled and no launch for it is unanswered.
 */
export function threadsSettledSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM factory_threads f
           WHERE f.task_id = CAST(${alias}.id AS TEXT) AND f.settled_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM factory_launches l
           WHERE l.task_id = CAST(${alias}.id AS TEXT) AND l.status = 'pending')`;
}

interface ThreadRow {
  environment_id: string;
  thread_id: string;
  title: string;
  provider_instance_id: string;
  model: string;
  effort: string | null;
  config_version: number;
  task_id: string | null;
  kind: string;
  status: string;
  latest_run_id: string | null;
  created_at: string;
  updated_at: string;
}

function toThread(row: ThreadRow): StoredThread {
  return {
    environmentId: row.environment_id,
    threadId: row.thread_id,
    title: row.title,
    providerInstanceId: row.provider_instance_id,
    model: row.model,
    effort: row.effort,
    configVersion: row.config_version,
    taskId: row.task_id,
    kind: row.kind,
    status: row.status,
    latestRunId: row.latest_run_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Every factory thread and its activity, kept in Hephaestus's own store so the
 * record outlives T3's cleanup of threads and worktrees. Items are keyed by
 * T3's item id, so reading an item again updates it in place.
 */
export class ThreadEvents {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  recordThread(thread: FactoryThread): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO factory_threads (environment_id, thread_id, title, provider_instance_id, model,
           effort, config_version, task_id, kind, status, created_at, updated_at, work_ms, status_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, 0, ?)
         ON CONFLICT (environment_id, thread_id) DO NOTHING`,
      )
      .run(
        thread.environmentId,
        thread.threadId,
        thread.title,
        thread.providerInstanceId,
        thread.model,
        thread.effort ?? null,
        thread.configVersion,
        thread.taskId,
        thread.kind ?? "factory",
        at,
        at,
        at,
      );
  }

  thread(environmentId: string, threadId: string): StoredThread | undefined {
    const row = this.db
      .prepare("SELECT * FROM factory_threads WHERE environment_id = ? AND thread_id = ?")
      .get(environmentId, threadId) as ThreadRow | undefined;
    return row === undefined ? undefined : toThread(row);
  }

  /** The threads with this id, one per environment that has one, oldest first. */
  withId(threadId: string): StoredThread[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM factory_threads WHERE thread_id = ? ORDER BY created_at, environment_id",
        )
        .all(threadId) as ThreadRow[]
    ).map(toThread);
  }

  /** Every thread a task has had, oldest first. */
  forTask(taskId: number): StoredThread[] {
    return (
      this.db
        .prepare("SELECT * FROM factory_threads WHERE task_id = ? ORDER BY created_at, thread_id")
        .all(String(taskId)) as ThreadRow[]
    ).map(toThread);
  }

  /** Threads that have not ended, oldest first. */
  following(): StoredThread[] {
    const ended = [...ENDED_STATUSES];
    return (
      this.db
        .prepare(
          `SELECT * FROM factory_threads WHERE status NOT IN (${ended.map(() => "?").join(", ")})
           ORDER BY created_at, thread_id`,
        )
        .all(...ended) as ThreadRow[]
    ).map(toThread);
  }

  /** Ended threads Hephaestus has not settled in T3 yet, oldest first. */
  unsettledEnded(): StoredThread[] {
    const ended = [...ENDED_STATUSES];
    return (
      this.db
        .prepare(
          `SELECT * FROM factory_threads WHERE settled_at IS NULL
           AND status IN (${ended.map(() => "?").join(", ")}) ORDER BY updated_at, thread_id`,
        )
        .all(...ended) as ThreadRow[]
    ).map(toThread);
  }

  /** How many messages Hephaestus has sent the thread, which a settle checks are unchanged. */
  sends(environmentId: string, threadId: string): number {
    const row = this.db
      .prepare("SELECT sends FROM factory_threads WHERE environment_id = ? AND thread_id = ?")
      .get(environmentId, threadId) as { sends: number } | undefined;
    return row?.sends ?? 0;
  }

  /**
   * Records a thread as settled while it is still ended and has been sent nothing since `sends`
   * was read: T3 runs a newer message in its active list, so the thread is settled again after.
   */
  markSettled(environmentId: string, threadId: string, sends: number): void {
    const ended = [...ENDED_STATUSES];
    this.db
      .prepare(
        `UPDATE factory_threads SET settled_at = ? WHERE environment_id = ? AND thread_id = ?
         AND sends = ? AND status IN (${ended.map(() => "?").join(", ")})`,
      )
      .run(this.now().toISOString(), environmentId, threadId, sends, ...ended);
  }

  /**
   * Records a message sent to the thread, which counts as active from then, as T3 makes it for
   * the run. Says whether it was settled before.
   */
  markSent(environmentId: string, threadId: string): boolean {
    const settled = this.db
      .prepare(
        `SELECT settled_at IS NOT NULL AS settled FROM factory_threads
         WHERE environment_id = ? AND thread_id = ?`,
      )
      .get(environmentId, threadId) as { settled: number } | undefined;
    this.db
      .prepare(
        `UPDATE factory_threads SET settled_at = NULL, sends = sends + 1
         WHERE environment_id = ? AND thread_id = ?`,
      )
      .run(environmentId, threadId);
    return settled?.settled === 1;
  }

  /** Records the instance, model, and effort a thread was moved to. */
  setModel(
    environmentId: string,
    threadId: string,
    selection: Pick<FactoryThread, "providerInstanceId" | "model" | "effort">,
  ): void {
    this.db
      .prepare(
        `UPDATE factory_threads SET provider_instance_id = ?, model = ?, effort = ?, updated_at = ?
         WHERE environment_id = ? AND thread_id = ?`,
      )
      .run(
        selection.providerInstanceId,
        selection.model,
        selection.effort ?? null,
        this.now().toISOString(),
        environmentId,
        threadId,
      );
  }

  setStatus(environmentId: string, threadId: string, status: string): void {
    this.db
      .prepare(
        `UPDATE factory_threads SET status = @status, ${ADD_WORK}, updated_at = @at
         WHERE environment_id = @environmentId AND thread_id = @threadId`,
      )
      .run({ status, at: this.now().toISOString(), environmentId, threadId });
  }

  /**
   * Sets the status only if it is still the expected one, and reports whether it did. A run id
   * T3 reported with the status is kept with it.
   */
  setStatusIf(
    environmentId: string,
    threadId: string,
    expected: string,
    status: string,
    latestRunId: string | null = null,
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE factory_threads SET status = @status, latest_run_id = COALESCE(@latestRunId, latest_run_id),
           ${ADD_WORK}, updated_at = @at
         WHERE environment_id = @environmentId AND thread_id = @threadId AND status = @expected`,
      )
      .run({
        status,
        latestRunId,
        at: this.now().toISOString(),
        environmentId,
        threadId,
        expected,
      });
    return result.changes > 0;
  }

  /** Keeps the usage given; a field left out keeps what was recorded before. */
  setUsage(environmentId: string, threadId: string, usage: ThreadUsage): void {
    this.db
      .prepare(
        `UPDATE factory_threads SET input_tokens = COALESCE(?, input_tokens),
           output_tokens = COALESCE(?, output_tokens), cost_usd = COALESCE(?, cost_usd)
         WHERE environment_id = ? AND thread_id = ?`,
      )
      .run(
        usage.inputTokens ?? null,
        usage.outputTokens ?? null,
        usage.costUsd ?? null,
        environmentId,
        threadId,
      );
  }

  upsertItems(environmentId: string, threadId: string, items: ThreadItem[]): void {
    const at = this.now().toISOString();
    const upsert = this.db.prepare(
      `INSERT INTO thread_items (environment_id, thread_id, item_id, position, type, status, text, run_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (environment_id, thread_id, item_id) DO UPDATE SET
         position = excluded.position, type = excluded.type, status = excluded.status,
         text = excluded.text, run_id = excluded.run_id, updated_at = excluded.updated_at`,
    );
    transaction(this.db, () => {
      for (const item of items) {
        upsert.run(
          environmentId,
          threadId,
          item.itemId,
          item.position,
          item.type,
          item.status,
          item.text,
          item.runId ?? null,
          at,
        );
      }
    });
  }

  /** A thread's items after `afterPosition`, or all of them, oldest first. */
  items(environmentId: string, threadId: string, afterPosition = -1): ThreadItem[] {
    return this.db
      .prepare(
        `SELECT item_id AS itemId, position, type, status, text, run_id AS runId FROM thread_items
         WHERE environment_id = ? AND thread_id = ? AND position > ? ORDER BY position, item_id`,
      )
      .all(environmentId, threadId, afterPosition) as ThreadItem[];
  }

  /**
   * The `afterPosition` for the next read: just before the oldest item that may
   * still change, or the newest position when every item is final. T3 updates
   * items in place, so a cursor that only moves forward would miss their final status.
   */
  resumePosition(environmentId: string, threadId: string): number {
    const row = this.db
      .prepare(
        `SELECT MIN(CASE WHEN status NOT IN (${FINAL_STATUS_PLACEHOLDERS}) THEN position END) AS open,
           MAX(position) AS last
         FROM thread_items WHERE environment_id = ? AND thread_id = ?`,
      )
      .get(...FINAL_ITEM_STATUSES, environmentId, threadId) as {
      open: number | null;
      last: number | null;
    };
    if (row.open !== null) return row.open - 1;
    return row.last ?? -1;
  }

  /** Whether any stored item of the thread may still change. */
  hasOpenItems(environmentId: string, threadId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM thread_items WHERE environment_id = ? AND thread_id = ?
           AND status NOT IN (${FINAL_STATUS_PLACEHOLDERS})) AS open`,
      )
      .get(environmentId, threadId, ...FINAL_ITEM_STATUSES) as { open: number };
    return row.open === 1;
  }

  /**
   * Records a launch before T3 is called, so a crash between the two leaves a trace. A launch
   * sent again takes the instance, model and effort it is sent with now: it is recorded only
   * when no thread of an earlier attempt was found to adopt, so the thread T3 starts for it, if
   * any, runs on these.
   */
  recordLaunch(clientRequestId: string, thread: Omit<FactoryThread, "threadId">): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO factory_launches (client_request_id, environment_id, title, provider_instance_id,
           model, effort, config_version, task_id, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT (client_request_id) DO UPDATE SET status = 'pending', error = NULL,
           environment_id = CASE WHEN factory_launches.status = 'failed' THEN excluded.environment_id ELSE factory_launches.environment_id END,
           provider_instance_id = excluded.provider_instance_id, model = excluded.model,
           effort = excluded.effort,
           updated_at = excluded.updated_at`,
      )
      .run(
        clientRequestId,
        thread.environmentId,
        thread.title,
        thread.providerInstanceId,
        thread.model,
        thread.effort ?? null,
        thread.configVersion,
        thread.taskId,
        thread.kind ?? "factory",
        at,
        at,
      );
  }

  finishLaunch(clientRequestId: string, outcome: { threadId: string } | { error: string }): void {
    const at = this.now().toISOString();
    if ("threadId" in outcome) {
      this.db
        .prepare(
          "UPDATE factory_launches SET status = 'launched', thread_id = ?, updated_at = ? WHERE client_request_id = ?",
        )
        .run(outcome.threadId, at, clientRequestId);
    } else {
      this.db
        .prepare(
          "UPDATE factory_launches SET status = 'failed', error = ?, updated_at = ? WHERE client_request_id = ?",
        )
        .run(outcome.error, at, clientRequestId);
    }
  }

  /** Launches whose reply never came, oldest first. */
  pendingLaunches(): PendingLaunch[] {
    return this.db
      .prepare(
        `SELECT client_request_id AS clientRequestId, environment_id AS environmentId, title,
           provider_instance_id AS providerInstanceId, model, effort, config_version AS configVersion,
           task_id AS taskId, kind, updated_at AS updatedAt
         FROM factory_launches WHERE status = 'pending' ORDER BY created_at, client_request_id`,
      )
      .all() as PendingLaunch[];
  }

  /**
   * Marks a pending launch failed only if nothing touched it since `updatedAt`, so a replay
   * that started meanwhile keeps its own outcome.
   */
  failPendingLaunch(clientRequestId: string, updatedAt: string, error: string): void {
    this.db
      .prepare(
        `UPDATE factory_launches SET status = 'failed', error = ?, updated_at = ?
         WHERE client_request_id = ? AND status = 'pending' AND updated_at = ?`,
      )
      .run(error, this.now().toISOString(), clientRequestId, updatedAt);
  }

  /** A launch's outcome, its worker, and the instance and model it was first sent with. */
  launch(clientRequestId: string): Launch | undefined {
    return this.db
      .prepare(
        `SELECT status, environment_id AS environmentId, thread_id AS threadId,
           provider_instance_id AS providerInstanceId, model, effort
         FROM factory_launches WHERE client_request_id = ?`,
      )
      .get(clientRequestId) as Launch | undefined;
  }

  /**
   * The last reply or error of a thread's run, and with `withText` the text of its last reply.
   * With no run id, the run of the newest item counts, or every item when it has none. Only the
   * columns asked for are read, so a check for a new result reads no message text.
   */
  lastReply(
    environmentId: string,
    threadId: string,
    runId: string | null,
    withText: boolean,
  ): { run: string | null; itemId: string | undefined; text: string | undefined } {
    const run =
      runId ??
      (
        this.db
          .prepare(
            `SELECT run_id AS runId FROM thread_items WHERE environment_id = ? AND thread_id = ?
             ORDER BY position DESC, item_id DESC LIMIT 1`,
          )
          .get(environmentId, threadId) as { runId: string | null } | undefined
      )?.runId ??
      null;
    const last = (types: string, column: string): Record<string, string> | undefined =>
      this.db
        .prepare(
          `SELECT ${column} FROM thread_items WHERE environment_id = ? AND thread_id = ?
           AND type IN (${types}) AND (? IS NULL OR run_id = ?)
           ORDER BY position DESC, item_id DESC LIMIT 1`,
        )
        .get(environmentId, threadId, run, run) as Record<string, string> | undefined;
    return {
      run,
      itemId: last("'assistant_message', 'error'", "item_id AS value")?.value,
      text: withText ? last("'assistant_message'", "text AS value")?.value : undefined,
    };
  }

  /**
   * Every thread that holds a slot: threads that have not ended or stopped on a question, and
   * launches T3 has not answered. One read serves every count of running threads.
   */
  busy(): Busy[] {
    return [
      ...this.following()
        .filter((thread) => !IDLE_STATUSES.has(thread.status))
        .map((thread) => ({
          environmentId: thread.environmentId,
          kind: thread.kind,
          taskId: thread.taskId,
          threadId: thread.threadId,
          clientRequestId: null,
        })),
      ...this.pendingLaunches().map((launch) => ({
        environmentId: launch.environmentId,
        kind: launch.kind,
        taskId: launch.taskId,
        threadId: null,
        clientRequestId: launch.clientRequestId,
      })),
    ];
  }

  /** The threads of the kind on the worker that have not ended. */
  running(environmentId: string, kind: string): string[] {
    const ended = [...ENDED_STATUSES];
    return (
      this.db
        .prepare(
          `SELECT thread_id FROM factory_threads WHERE environment_id = ? AND kind = ?
           AND status NOT IN (${ended.map(() => "?").join(", ")})`,
        )
        .all(environmentId, kind, ...ended) as { thread_id: string }[]
    ).map((row) => row.thread_id);
  }

  /** Whether any launch was ever sent for the task. */
  everLaunched(taskId: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM factory_launches WHERE task_id = ? LIMIT 1")
        .get(String(taskId)) !== undefined
    );
  }

  /** Whether a launch for the task waits for T3's answer. */
  launchPending(taskId: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM factory_launches WHERE task_id = ? AND status = 'pending'")
        .get(String(taskId)) !== undefined
    );
  }

  /** Launches of the kinds sent since `since`. */
  launchesSince(kinds: readonly string[], since: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM factory_launches WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND created_at >= ?`,
        )
        .get(...kinds, since) as { n: number }
    ).n;
  }

  /** Launches that failed in the window, newest last, for the host's health report. */
  failedLaunches(since: string, until: string): { at: string; message: string }[] {
    return this.db
      .prepare(
        `SELECT updated_at AS at, COALESCE(error, '') AS message FROM factory_launches
         WHERE status = 'failed' AND updated_at >= ? AND updated_at <= ?`,
      )
      .all(since, until) as { at: string; message: string }[];
  }

  /**
   * The newest implement thread recorded for a task, as a thread or as a launch T3 answered,
   * which the task may not have learned of yet.
   */
  implementThreadOf(taskId: number): { environmentId: string; threadId: string } | undefined {
    return this.db
      .prepare(
        `SELECT environmentId, threadId FROM (
           SELECT environment_id AS environmentId, thread_id AS threadId, created_at AS at
           FROM factory_threads WHERE task_id = ? AND kind = 'implement'
           UNION ALL
           SELECT environment_id, thread_id, created_at FROM factory_launches
           WHERE task_id = ? AND kind = 'implement' AND status = 'launched' AND thread_id IS NOT NULL
         ) ORDER BY at DESC LIMIT 1`,
      )
      .get(String(taskId), String(taskId)) as
      { environmentId: string; threadId: string } | undefined;
  }

  /**
   * Implement and review threads started in the window, oldest first, with their task, of one
   * project's tasks when `repo` is given.
   */
  threadUse(window: { since: string; until: string }, repo: string | null): ThreadUse[] {
    return this.db
      .prepare(
        `SELECT t.environment_id AS environmentId, t.thread_id AS threadId, t.title AS threadTitle,
           t.created_at AS createdAt,
           t.status, ${WORK_AT} AS workMs, t.config_version AS configVersion,
           t.kind, t.model, c.id AS taskId, c.repo, c.title,
           t.input_tokens AS input, t.output_tokens AS output, t.cost_usd AS cost
         FROM factory_threads t LEFT JOIN tasks c ON CAST(t.task_id AS INTEGER) = c.id AND t.task_id GLOB '[0-9]*'
         WHERE t.kind IN ('implement', 'review') AND t.created_at >= @since AND t.created_at <= @until
           AND (@repo IS NULL OR c.repo = @repo) ORDER BY t.created_at`,
      )
      .all({
        repo,
        since: window.since,
        until: window.until,
        at: this.now().toISOString(),
      }) as ThreadUse[];
  }

  /** What the implement and review threads of the tasks used, for tasks that had any. */
  taskThreadUse(taskIds: readonly number[]): TaskThreadUse[] {
    return this.db
      .prepare(
        `SELECT task_id AS taskId, COUNT(*) AS threads, COUNT(cost_usd) AS priced, SUM(cost_usd) AS cost,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output
         FROM factory_threads
         WHERE task_id IN (SELECT value FROM json_each(?)) AND kind IN ('implement', 'review')
         GROUP BY task_id`,
      )
      .all(JSON.stringify(taskIds.map(String))) as TaskThreadUse[];
  }
}
