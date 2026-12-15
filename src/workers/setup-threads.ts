import type { Database } from "../store.js";
import { effortOf } from "../config/effort.js";
import type { LaunchOptions, T3Adapter, ThreadItem } from "../t3/adapter.js";
import { T3ToolError } from "../t3/connection.js";
import { ENDED_STATUSES, type StoredThread, type ThreadEvents } from "../t3/events.js";
import { LaunchHeldError, type FactoryThreads } from "../t3/threads.js";

const MINUTE = 60_000;
/** A setup thread takes no new turn once it is this old, so its context stays small. */
const SETUP_THREAD_MAX_AGE_MS = 4 * 60 * MINUTE;
/**
 * A turn still under way this long after it was sent is taken as hung: its thread takes no more
 * turns, and the next setup job starts a new one. A job's own timeout ends its turn sooner; this
 * clears a turn whose job never ended it, such as one cut short by a crash.
 */
const STUCK_MS = 30 * MINUTE;

/** A setup job to run as a turn in the setup thread of a worker's factory instance. */
interface SetupTurn {
  environmentId: string;
  providerInstanceId: string;
  /** The title a new setup thread gets. */
  title: string;
  model: string;
  options?: LaunchOptions["options"];
  message: string;
  /** The job's own request id, which keys its turn and makes a replay of a lost reply one turn. */
  clientRequestId: string;
  configVersion: number;
  /**
   * Whether the job may not be sent now, such as a scheduled job while the factory is paused. It
   * is asked again just before the message goes, after any call to T3 that comes first.
   */
  held?: () => boolean;
}

/**
 * What a run of a turn came to: the thread it runs in, the setup thread being busy with another
 * turn, T3 refusing to start a thread for it, or the job held back unsent.
 */
type TurnOutcome = { threadId: string } | { busy: true } | { refused: string } | { held: true };

interface TurnRow {
  client_request_id: string;
  environment_id: string;
  provider_instance_id: string;
  thread_id: string | null;
  after_position: number;
  run_before: string | null;
  sent: number;
  created_at: string;
}

const TURN_COLUMNS =
  "client_request_id, environment_id, provider_instance_id, thread_id, after_position, run_before, sent, created_at";

/**
 * Runs each worker's setup jobs as turns in one long-lived T3 thread per factory instance, instead
 * of a thread per job. A job waits while that thread runs another turn. A thread past
 * SETUP_THREAD_MAX_AGE_MS, one whose last turn ended other than completed, one whose turn hung,
 * and one T3 refuses a message to are retired, and the next job starts a fresh thread. A setup
 * thread is settled like any other factory thread once it ends with no turn under way or to send.
 */
export class SetupThreads {
  constructor(
    private readonly db: Database,
    private readonly t3: Pick<T3Adapter, "threadState" | "configure">,
    private readonly threads: FactoryThreads,
    private readonly events: ThreadEvents,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Sends the job as a turn in the instance's setup thread, or starts a thread with it when none
   * is usable. Called again with the same request after its reply was lost, it resumes that turn:
   * a launch is replayed with its adoption by title, and a message T3 ran a new run for since is
   * not sent again. Throws when T3's reply was lost, leaving the turn to be resumed.
   */
  async run(turn: SetupTurn): Promise<TurnOutcome> {
    const recorded = this.turn(turn.clientRequestId);
    if (recorded !== undefined) {
      return recorded.thread_id === null ? this.launch(turn) : this.resend(turn, recorded);
    }
    const current = this.usable(turn);
    if (current === "busy") {
      this.db
        .prepare(
          `INSERT INTO setup_waits (client_request_id, environment_id, provider_instance_id)
           VALUES (?, ?, ?)
           ON CONFLICT (client_request_id) DO UPDATE SET
             environment_id = excluded.environment_id,
             provider_instance_id = excluded.provider_instance_id`,
        )
        .run(turn.clientRequestId, turn.environmentId, turn.providerInstanceId);
      return { busy: true };
    }
    this.unwait(turn.clientRequestId);
    if (current === undefined) return this.launch(turn);
    return this.send(turn, current);
  }

  /** The items of a job's turn: those after the thread's items before it, or all for a turn with no record. */
  items(clientRequestId: string, environmentId: string, threadId: string): ThreadItem[] {
    const after = this.turn(clientRequestId)?.after_position ?? -1;
    return this.events.items(environmentId, threadId, after);
  }

  /**
   * Whether the job's turn has ended in the thread: the thread ended on a run other than the one
   * before the turn was sent, or T3 no longer has the thread, which no run of the turn can follow.
   */
  ended(clientRequestId: string, thread: StoredThread): boolean {
    if (!ENDED_STATUSES.has(thread.status)) return false;
    if (thread.status === "unavailable") return true;
    // A second guard beside the follower, which keeps a sent thread off ended until a new run
    // shows: a status written by anything else must not end the turn on the earlier run.
    const before = this.turn(clientRequestId)?.run_before ?? null;
    return before === null || thread.latestRunId !== before;
  }

  /** The job's turn under way: its thread, if known, whether T3 confirmed it, and when it was sent. */
  turnOf(
    clientRequestId: string,
  ): { threadId: string | null; sent: boolean; sentAt: string } | undefined {
    const row = this.turn(clientRequestId);
    return row === undefined
      ? undefined
      : { threadId: row.thread_id, sent: row.sent === 1, sentAt: row.created_at };
  }

  /**
   * Forgets a job's turn once the job ends. With `retire`, its thread takes no more turns, as
   * after a turn that hung, hit a usage limit, or got no answer.
   */
  end(clientRequestId: string, retire: boolean): void {
    this.unwait(clientRequestId);
    const row = this.turn(clientRequestId);
    if (row === undefined) return;
    this.db.prepare("DELETE FROM setup_turns WHERE client_request_id = ?").run(clientRequestId);
    if (!retire || row.thread_id === null) return;
    this.retire(row.environment_id, row.thread_id);
    // No run of T3's was seen for the turn, so the thread is left on its earlier run, and is not
    // followed, or taken for a running deploy, for good.
    this.events.setStatusIf(row.environment_id, row.thread_id, "starting", "completed");
  }

  /**
   * The setup threads Hephaestus does not settle: those with a turn under way or still to be
   * sent, and the current one of each factory instance a job waits on to send its turn.
   * An idle one is settled, and T3 brings it back to the active list when its next turn runs.
   */
  held(): Set<string> {
    const turns = this.db
      .prepare("SELECT thread_id FROM setup_turns WHERE thread_id IS NOT NULL")
      .all() as { thread_id: string }[];
    const waited = this.db
      .prepare(
        `SELECT t.thread_id FROM setup_waits w JOIN setup_threads t
           ON t.environment_id = w.environment_id AND t.provider_instance_id = w.provider_instance_id`,
      )
      .all() as { thread_id: string }[];
    return new Set([...turns, ...waited].map((row) => row.thread_id));
  }

  private unwait(clientRequestId: string): void {
    this.db.prepare("DELETE FROM setup_waits WHERE client_request_id = ?").run(clientRequestId);
  }

  private turn(clientRequestId: string): TurnRow | undefined {
    return this.db
      .prepare(`SELECT ${TURN_COLUMNS} FROM setup_turns WHERE client_request_id = ?`)
      .get(clientRequestId) as TurnRow | undefined;
  }

  /**
   * Leaves the next job on each instance a fresh setup thread, as after a deploy or sign-in that
   * changed what a provider session started before it sees. A turn still under way there ends in
   * its thread first, since the instance stays busy until it does.
   */
  retireInstances(environmentId: string, providerInstanceIds: readonly string[]): void {
    this.db
      .prepare(
        `DELETE FROM setup_threads WHERE environment_id = ?
         AND provider_instance_id IN (SELECT value FROM json_each(?))`,
      )
      .run(environmentId, JSON.stringify(providerInstanceIds));
  }

  private retire(environmentId: string, threadId: string): void {
    this.db
      .prepare("DELETE FROM setup_threads WHERE environment_id = ? AND thread_id = ?")
      .run(environmentId, threadId);
  }

  /**
   * The instance's setup thread when it can take the turn now, "busy" while another turn is under
   * way on the instance, or undefined when a new thread must start. A turn under way past
   * STUCK_MS counts as hung, and its thread is retired.
   */
  private usable(turn: SetupTurn): StoredThread | "busy" | undefined {
    const { environmentId, providerInstanceId } = turn;
    const at = this.now().getTime();
    const inFlight = this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM setup_turns WHERE environment_id = ? AND provider_instance_id = ?`,
      )
      .all(environmentId, providerInstanceId) as TurnRow[];
    if (inFlight.some((row) => at - Date.parse(row.created_at) < STUCK_MS)) return "busy";
    for (const row of inFlight) this.end(row.client_request_id, true);
    const current = this.db
      .prepare(
        "SELECT thread_id, started_at FROM setup_threads WHERE environment_id = ? AND provider_instance_id = ?",
      )
      .get(environmentId, providerInstanceId) as
      { thread_id: string; started_at: string } | undefined;
    if (current === undefined) return undefined;
    const thread = this.events.thread(environmentId, current.thread_id);
    const fresh = at - Date.parse(current.started_at) < SETUP_THREAD_MAX_AGE_MS;
    if (
      thread?.status === "completed" &&
      fresh &&
      thread.providerInstanceId === providerInstanceId
    ) {
      return thread;
    }
    if (thread !== undefined && !ENDED_STATUSES.has(thread.status)) {
      // A run no turn of Hephaestus's accounts for, such as one T3 resumed after a snooze.
      if (at - Date.parse(thread.updatedAt) < STUCK_MS) return "busy";
    }
    this.retire(environmentId, current.thread_id);
    return undefined;
  }

  private async launch(turn: SetupTurn): Promise<TurnOutcome> {
    const { environmentId, providerInstanceId, clientRequestId } = turn;
    this.db
      .prepare(
        `INSERT INTO setup_turns (client_request_id, environment_id, provider_instance_id, thread_id,
           after_position, run_before, sent, created_at)
         VALUES (?, ?, ?, NULL, -1, NULL, 0, ?)
         ON CONFLICT (client_request_id) DO NOTHING`,
      )
      .run(clientRequestId, environmentId, providerInstanceId, this.now().toISOString());
    // A launch the startup reconcile settled is not sent again: T3 may scope its request id to
    // an earlier session, so a second launch could start a second thread.
    const launch = this.events.launch(clientRequestId);
    let threadId: string;
    if (launch?.status === "launched" && launch.threadId !== null) {
      threadId = launch.threadId;
    } else if (launch?.status === "failed") {
      this.end(clientRequestId, false);
      return { refused: "T3 started no thread for it" };
    } else {
      try {
        threadId = await this.threads.launch(
          {
            environmentId,
            title: turn.title,
            providerInstanceId,
            model: turn.model,
            ...(turn.options === undefined ? {} : { options: turn.options }),
            runtimeMode: "full-access",
            message: turn.message,
            clientRequestId,
          },
          {
            configVersion: turn.configVersion,
            taskId: null,
            kind: "setup",
            ...(turn.held === undefined ? {} : { held: turn.held }),
          },
        );
      } catch (error) {
        if (error instanceof T3ToolError) {
          this.end(clientRequestId, false);
          return { refused: error.message };
        }
        // Nothing went to T3, so the turn is dropped; a pending launch is replayed once it may run.
        if (error instanceof LaunchHeldError) {
          this.end(clientRequestId, false);
          return { held: true };
        }
        throw error;
      }
    }
    const at = this.now().toISOString();
    this.db
      .prepare("UPDATE setup_turns SET thread_id = ?, sent = 1 WHERE client_request_id = ?")
      .run(threadId, clientRequestId);
    // An adopted thread runs on the instance of the launch's first attempt, which keys it.
    const instance =
      this.events.thread(environmentId, threadId)?.providerInstanceId ?? providerInstanceId;
    this.db
      .prepare(
        `INSERT INTO setup_threads (environment_id, provider_instance_id, thread_id, started_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (environment_id, provider_instance_id) DO UPDATE SET
           thread_id = excluded.thread_id, started_at = excluded.started_at`,
      )
      .run(environmentId, instance, threadId, at);
    return { threadId };
  }

  private async send(turn: SetupTurn, thread: StoredThread): Promise<TurnOutcome> {
    const { environmentId, clientRequestId } = turn;
    const { threadId } = thread;
    // Recorded before any call to T3, so a job started meanwhile finds the thread busy.
    this.db
      .prepare(
        `INSERT INTO setup_turns (client_request_id, environment_id, provider_instance_id, thread_id,
           after_position, run_before, sent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        clientRequestId,
        environmentId,
        turn.providerInstanceId,
        threadId,
        this.events.resumePosition(environmentId, threadId),
        thread.latestRunId,
        this.now().toISOString(),
      );
    const effort = effortOf(turn.options);
    if (thread.model !== turn.model || (thread.effort ?? null) !== effort) {
      try {
        await this.t3.configure(environmentId, threadId, {
          providerInstanceId: turn.providerInstanceId,
          model: turn.model,
          ...(turn.options === undefined ? {} : { options: turn.options }),
        });
      } catch (error) {
        console.error(`Moving setup thread ${threadId} to ${turn.model} failed`, error);
        return this.replace(turn);
      }
      this.events.setModel(environmentId, threadId, {
        providerInstanceId: turn.providerInstanceId,
        model: turn.model,
        effort,
      });
    }
    // Nothing was sent, so the turn is dropped and the thread is free; the job runs it again later.
    if (turn.held?.() === true) {
      this.end(clientRequestId, false);
      return { held: true };
    }
    return this.deliver(turn, threadId);
  }

  /**
   * Sends a turn whose earlier send got no reply, unless T3 has run a new run on the thread
   * since, which is that send's: T3 may scope the request id to an earlier session, so sending
   * it again would run the job twice.
   */
  private async resend(turn: SetupTurn, row: TurnRow): Promise<TurnOutcome> {
    const threadId = row.thread_id ?? "";
    if (row.sent === 1) return { threadId };
    let state;
    try {
      state = await this.t3.threadState(row.environment_id, threadId);
    } catch (error) {
      if (error instanceof T3ToolError && error.code === "thread_not_found") {
        return this.replace(turn);
      }
      throw error;
    }
    if (state.latestRunId !== row.run_before || !ENDED_STATUSES.has(state.status)) {
      this.confirm(turn.clientRequestId);
      return { threadId };
    }
    // No run of it started, so a held job drops the turn and is sent anew once it may run. The
    // thread is on the run T3 just reported ended, not on the lost send's, so it takes turns again.
    if (turn.held?.() === true) {
      this.end(turn.clientRequestId, false);
      this.events.setStatusIf(row.environment_id, threadId, "starting", state.status);
      return { held: true };
    }
    return this.deliver(turn, threadId);
  }

  private async deliver(turn: SetupTurn, threadId: string): Promise<TurnOutcome> {
    try {
      await this.threads.send(turn.environmentId, threadId, turn.message, turn.clientRequestId);
    } catch (error) {
      // T3 refused the message, so nothing runs; the thread is taken as unusable.
      if (error instanceof T3ToolError) return this.replace(turn);
      throw error;
    }
    this.confirm(turn.clientRequestId);
    return { threadId };
  }

  /**
   * Retires the thread a turn was meant for and starts a new thread with the turn, unless the
   * job is held now, as by a pause that landed during the T3 call that failed.
   */
  private async replace(turn: SetupTurn): Promise<TurnOutcome> {
    this.end(turn.clientRequestId, true);
    if (turn.held?.() === true) return { held: true };
    return this.launch(turn);
  }

  private confirm(clientRequestId: string): void {
    this.db
      .prepare("UPDATE setup_turns SET sent = 1 WHERE client_request_id = ?")
      .run(clientRequestId);
  }
}
