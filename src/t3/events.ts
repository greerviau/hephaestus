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
export interface ThreadUsage {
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

export interface PendingLaunch extends Omit<FactoryThread, "threadId"> {
  clientRequestId: string;
  kind: string;
  updatedAt: string;
}

export interface StoredThread extends FactoryThread {
  kind: string;
  status: string;
  /** The run T3 last reported for the thread, when a read has seen one. */
  latestRunId: string | null;
  createdAt: string;
  updatedAt: string;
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
           effort, config_version, task_id, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)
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

  markSettled(environmentId: string, threadId: string): void {
    this.db
      .prepare(
        "UPDATE factory_threads SET settled_at = ? WHERE environment_id = ? AND thread_id = ?",
      )
      .run(this.now().toISOString(), environmentId, threadId);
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
        "UPDATE factory_threads SET status = ?, updated_at = ? WHERE environment_id = ? AND thread_id = ?",
      )
      .run(status, this.now().toISOString(), environmentId, threadId);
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
        "UPDATE factory_threads SET status = ?, latest_run_id = COALESCE(?, latest_run_id), updated_at = ? WHERE environment_id = ? AND thread_id = ? AND status = ?",
      )
      .run(status, latestRunId, this.now().toISOString(), environmentId, threadId, expected);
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

  items(environmentId: string, threadId: string): ThreadItem[] {
    return this.db
      .prepare(
        `SELECT item_id AS itemId, position, type, status, text, run_id AS runId FROM thread_items
         WHERE environment_id = ? AND thread_id = ? ORDER BY position, item_id`,
      )
      .all(environmentId, threadId) as ThreadItem[];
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

  /** A launch's outcome, and the instance and model it was first sent with. */
  launch(clientRequestId: string):
    | {
        status: "pending" | "launched" | "failed";
        threadId: string | null;
        providerInstanceId: string;
        model: string;
        effort: string | null;
      }
    | undefined {
    return this.db
      .prepare(
        `SELECT status, thread_id AS threadId, provider_instance_id AS providerInstanceId, model,
           effort FROM factory_launches WHERE client_request_id = ?`,
      )
      .get(clientRequestId) as
      | {
          status: "pending" | "launched" | "failed";
          threadId: string | null;
          providerInstanceId: string;
          model: string;
          effort: string | null;
        }
      | undefined;
  }
}
