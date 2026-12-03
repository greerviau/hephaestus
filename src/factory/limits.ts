import { createHash } from "node:crypto";
import { effortOf, providerOfInstance } from "../config/effort.js";
import type { LaunchOptions, T3Adapter, ThreadItem, ThreadState } from "../t3/adapter.js";
import { T3ToolError } from "../t3/connection.js";
import { ENDED_STATUSES, type ThreadEvents } from "../t3/events.js";
import type { FactoryThreads } from "../t3/threads.js";
import { utcMinute } from "../time.js";
import type { Provider, Task, TaskStore } from "./tasks.js";
import type { UsageMonitor } from "./usage.js";

/** A thread stopped on a usage limit whose reset time T3 does not report is tried again after this. */
const LIMIT_RECHECK_MS = 30 * 60_000;
/** How long a thread stopped on a usage limit waits after T3 could not be read, or a pause or cap held it. */
const LIMIT_READ_RETRY_MS = 60_000;
/** How long after a usage limit resets T3 gets to resume the thread itself, before Hephaestus does. */
const LIMIT_GRACE_MS = 5 * 60_000;
/** How often T3 is read, before the reset time, for a thread stopped on a usage limit. */
const LIMIT_RESUME_CHECK_MS = 60_000;
/** How long a thread waits to be moved to another model after T3 refused the move or the read before it. */
const MOVE_RETRY_MS = 60_000;
/** A completed reply this short that reports a usage limit is the provider's, not the agent's. */
const LIMIT_REPLY_CHARS = 300;
const LIMIT_CONTINUE =
  "The provider's usage limit stopped this run before it finished. Continue the work where it stopped.";

/** The task event of the message that continues a thread after its usage limit. */
export const LIMIT_CONTINUED = "limit:continued";

/**
 * The task fields that end a usage-limit wait, for a stage change that leaves the limited
 * thread behind.
 */
export const NO_LIMIT = { limitUntil: null, limitRun: null } as const satisfies Partial<Task>;

/** The SQL condition on a tasks row, under `alias`, of a task waiting on a usage limit. */
export function limitedSql(alias: string): string {
  return `${alias}.limit_until IS NOT NULL`;
}

/** The factory instance and model a thread runs on, with its T3 options. */
export type Selection = Pick<LaunchOptions, "providerInstanceId" | "model" | "options">;

/** The key `Task.limitedModels` keeps a model under. */
export function limitKey(selection: Pick<Selection, "providerInstanceId" | "model">): string {
  return `${selection.providerInstanceId} ${selection.model}`;
}

/** What limit recovery needs from the pipeline. */
export interface LimitHost {
  tasks: TaskStore;
  events: Pick<ThreadEvents, "thread" | "items" | "setModel" | "setStatus">;
  t3: Pick<T3Adapter, "threadState" | "configure" | "selection">;
  threads: Pick<FactoryThreads, "send">;
  usage?: Pick<UsageMonitor, "refresh">;
  now: () => Date;
  /** Runs `work` after every earlier launch and send, so the caps it checks stay true until it sends. */
  serialLaunch<T>(work: () => Promise<T>): Promise<T>;
  /** Hands the task to the lead for `reason`. */
  escalate(task: Task, reason: string): Promise<void>;
  /** Records why the task waits. */
  wait(task: Task, reason: string): void;
  /** Why a message to the task's own thread cannot go now, or undefined when it can. */
  continueBlocked(task: Task, env: string, threadId: string): string | undefined;
  /** The models the thread's job may run on, best first. */
  models(task: Task, env: string, threadId: string): Selection[];
  /** Whether a thread on the worker may move to a model on another account than its own. */
  canMoveTo(env: string, selection: Selection): boolean;
  /** The result block a message to the thread ends with. */
  resultBlock(task: Task, threadId: string): string;
}

/**
 * Recovers task threads that stop on a provider's usage limit. It alone reads and writes a
 * task's limit fields, and keeps per-thread timers that space out its reads of T3: it waits
 * for the limit to reset, follows a run T3 resumes on its own, moves the thread to its job's
 * backup model, and continues the thread when nothing else does.
 */
export class LimitRecovery {
  /** When T3 was last read for each thread that waits for its usage limit to reset. */
  private readonly limitCheckedAt = new Map<string, number>();
  /** When T3 last refused to move each thread to another model, or the read before the move failed. */
  private readonly moveFailedAt = new Map<string, number>();
  /** Threads T3 may have moved to another model, though its reply was lost and no read told. */
  private readonly unconfirmedMoves = new Set<string>();

  constructor(private readonly host: LimitHost) {}

  private get tasks(): TaskStore {
    return this.host.tasks;
  }

  /** Whether the task's thread stopped on a usage limit and the task waits on it. */
  waiting(task: Task): boolean {
    return task.limitUntil !== null;
  }

  /** Whether the task's threads stopped on a usage limit on this model that has not reset yet. */
  limitedOn(task: Task, selection: Pick<Selection, "providerInstanceId" | "model">): boolean {
    const until = task.limitedModels[limitKey(selection)];
    return until !== undefined && Date.parse(until) > this.host.now().getTime();
  }

  /**
   * When the thread's result is the provider's usage limit, the task keeps its stage and waits
   * for the limit to reset instead of escalating, and this returns true. T3 can snooze such a
   * thread until the reset and resume it then, so the reset time comes from T3 when it has one.
   * `done` is written with the wait, so the result is handled once.
   */
  async onResult(
    task: Task,
    threadId: string,
    provider: Provider,
    result: { status: string; text: string },
    done: { handled: Record<string, string> },
  ): Promise<boolean> {
    const env = task.workerEnv;
    if (env === null) return false;
    const items = latestRun(
      this.host.events.items(env, threadId),
      this.host.events.thread(env, threadId)?.latestRunId,
    );
    const limit = result.status === "completed" ? replyLimit(result.text) : runLimit(items);
    if (limit === undefined) return false;
    this.host.usage?.refresh();
    let state: ThreadState | undefined;
    try {
      state = await this.host.t3.threadState(env, threadId);
    } catch (error) {
      console.error(`Reading thread ${threadId} after its usage limit failed`, error);
    }
    const now = this.host.now().getTime();
    const reset = state?.snoozedUntil == null ? Number.NaN : Date.parse(state.snoozedUntil);
    const known = Number.isFinite(reset) && reset > now;
    // A thread moved to its backup reports the backup's provider, not the one it started on.
    const record = this.host.events.thread(env, threadId);
    const ran = providerOfInstance(record?.providerInstanceId ?? "") ?? provider;
    const name = ran === "claude" ? "Claude" : "Codex";
    const why = known
      ? `${name} reached its usage limit, which resets at ${utcMinute(reset)}; the thread goes on after that.`
      : `${name} reached its usage limit; Hephaestus tries the thread again every ${String(LIMIT_RECHECK_MS / 60_000)} minutes until the limit resets.`;
    const until = new Date(known ? reset + LIMIT_GRACE_MS : now + LIMIT_RECHECK_MS).toISOString();
    const limited = Object.entries(this.tasks.get(task.id).limitedModels).filter(
      ([, at]) => Date.parse(at) > now,
    );
    const updated = this.tasks.update(task.id, {
      ...done,
      limitUntil: until,
      // The run comes from the items that reported the limit, so a read that failed, or one
      // made after T3 resumed the thread, cannot take a later run for the limited one.
      limitRun: items.at(-1)?.runId ?? state?.latestRunId ?? null,
      limitedModels: Object.fromEntries(
        record === undefined ? limited : [...limited, [limitKey(record), until]],
      ),
    });
    this.host.wait(updated, `${why} ${limit}`);
    await this.moveToBackup(updated, threadId);
    return true;
  }

  /**
   * One pass over a task waiting on its thread's usage limit. Follows the thread again once T3
   * runs it, even before the reset time, since the owner can restore the limit early. Once the
   * thread is due and T3 has not resumed it, continues it, under the same checks as any resume.
   */
  async onPass(task: Task, threadId: string): Promise<void> {
    if (await this.moveToBackup(task, threadId)) return;
    const env = task.workerEnv;
    const due = task.limitUntil;
    if (env === null || due === null) return;
    const now = this.host.now().getTime();
    if (Date.parse(due) > now) {
      await this.checkResumed(task, env, threadId, now);
      return;
    }
    this.limitCheckedAt.delete(threadKey(env, threadId));
    let state: ThreadState;
    try {
      state = await this.host.t3.threadState(env, threadId);
    } catch (error) {
      if (await this.escalateIfLost(task, error)) return;
      console.error(`Reading thread ${threadId} after its usage limit failed`, error);
      this.retryLater(task.id, now);
      return;
    }
    if (!stoppedOnLimit(state, task.limitRun)) {
      this.followResumed(task.id, env, threadId);
      return;
    }
    if (this.waitOnSnooze(task.id, env, threadId, state, now)) return;
    await this.host.serialLaunch(async () => {
      if (this.tasks.get(task.id).limitUntil !== due) return;
      // A move whose reply was lost may have put the thread on another model.
      if (!(await this.syncModel(env, threadId))) {
        this.retryLater(task.id, now);
        return;
      }
      // T3 may have resumed or snoozed the thread while the send waited in the queue.
      let latest: ThreadState;
      try {
        latest = await this.host.t3.threadState(env, threadId);
      } catch (error) {
        console.error(`Reading thread ${threadId} after its usage limit failed`, error);
        this.retryLater(task.id, now);
        return;
      }
      // Everything below runs without awaiting until the send, so a pause or a cap that lands
      // during the read above is seen.
      const current = this.tasks.get(task.id);
      if (current.limitUntil !== due) return;
      if (!stoppedOnLimit(latest, current.limitRun)) {
        this.followResumed(task.id, env, threadId);
        return;
      }
      if (this.waitOnSnooze(task.id, env, threadId, latest, now)) return;
      const blocked = this.host.continueBlocked(current, env, threadId);
      if (blocked !== undefined) {
        // Read T3 again a minute later, not on every pass, while a pause or cap holds the send.
        this.host.wait(this.retryLater(task.id, now), blocked);
        return;
      }
      await this.sendContinue(current, env, threadId, due);
    });
  }

  /**
   * The model a thread stopped on a usage limit moves to: the first its job may run on whose
   * limit has reset as far as the task knows, and whose account, when it is not the one the
   * thread runs on, the host lets it move to. A thread already on that model was moved and
   * waits only for its continue, unless its own wait is due, which the plain continue handles.
   * Undefined when the job has no backup or no model qualifies.
   */
  private moveTarget(task: Task, env: string, threadId: string): Selection | undefined {
    const record = this.host.events.thread(env, threadId);
    if (record === undefined) return undefined;
    const choices = this.host.models(task, env, threadId);
    if (choices.length < 2) return undefined;
    const target = choices.find((choice) => {
      if (this.limitedOn(task, choice)) return false;
      if (choice.providerInstanceId === record.providerInstanceId) return true;
      return this.host.canMoveTo(env, choice);
    });
    if (target === undefined) return undefined;
    const moved = limitKey(target) === limitKey(record);
    return !moved || Date.parse(task.limitUntil ?? "") > this.host.now().getTime()
      ? target
      : undefined;
  }

  /**
   * Counts the thread's model as limited until T3's snooze ends plus the grace, when T3 reports
   * a later reset for it than the task has, so the thread does not move back to it early.
   */
  private noteSnooze(taskId: number, env: string, threadId: string, state: ThreadState): Task {
    const task = this.tasks.get(taskId);
    const record = this.host.events.thread(env, threadId);
    const snooze = state.snoozedUntil === null ? Number.NaN : Date.parse(state.snoozedUntil);
    if (record === undefined || !Number.isFinite(snooze)) return task;
    const key = limitKey(record);
    const known = task.limitedModels[key];
    const until = snooze + LIMIT_GRACE_MS;
    if (known === undefined || Date.parse(known) >= until) return task;
    return this.tasks.update(taskId, {
      limitedModels: { ...task.limitedModels, [key]: new Date(until).toISOString() },
    });
  }

  /**
   * When T3 snoozed the thread until a time whose grace has not passed, the task waits until
   * then, and this returns true.
   */
  private waitOnSnooze(
    taskId: number,
    env: string,
    threadId: string,
    state: ThreadState,
    now: number,
  ): boolean {
    const snooze = state.snoozedUntil === null ? Number.NaN : Date.parse(state.snoozedUntil);
    if (!Number.isFinite(snooze) || snooze + LIMIT_GRACE_MS <= now) return false;
    this.noteSnooze(taskId, env, threadId, state);
    this.tasks.update(taskId, { limitUntil: new Date(snooze + LIMIT_GRACE_MS).toISOString() });
    return true;
  }

  /** Looks at the limited thread again a minute from `now`. */
  private retryLater(taskId: number, now: number): Task {
    return this.tasks.update(taskId, {
      limitUntil: new Date(now + LIMIT_READ_RETRY_MS).toISOString(),
    });
  }

  /** Hands the task to the lead when `error` says T3 no longer has the thread, and returns true then. */
  private async escalateIfLost(task: Task, error: unknown): Promise<boolean> {
    if (!(error instanceof T3ToolError && error.code === "thread_not_found")) return false;
    await this.host.escalate(task, "T3 no longer has the thread that hit the usage limit");
    return true;
  }

  /**
   * Reads the model of a thread whose move T3 may have made with its reply lost, and records
   * it. False when T3 could not be read, so nothing should be sent to the thread yet.
   */
  private async syncModel(env: string, threadId: string): Promise<boolean> {
    const key = threadKey(env, threadId);
    if (!this.unconfirmedMoves.has(key)) return true;
    let selection: Selection;
    try {
      selection = await this.host.t3.selection(env, threadId);
    } catch (error) {
      console.error(`Reading the model of thread ${threadId} failed`, error);
      return false;
    }
    this.unconfirmedMoves.delete(key);
    const record = this.host.events.thread(env, threadId);
    if (record !== undefined && limitKey(record) !== limitKey(selection)) {
      this.host.events.setModel(env, threadId, {
        providerInstanceId: selection.providerInstanceId,
        model: selection.model,
        effort: effortOf(selection.options),
      });
    }
    return true;
  }

  /**
   * Moves a thread stopped on a usage limit to the model `moveTarget` picks and continues it
   * there, under the same checks as any message to the thread. Returns true when it took the
   * pass: it moved or continued the thread, followed a run T3 started, or found the thread gone.
   */
  private async moveToBackup(task: Task, threadId: string): Promise<boolean> {
    const env = task.workerEnv;
    const due = task.limitUntil;
    if (env === null || due === null || this.moveTarget(task, env, threadId) === undefined) {
      return false;
    }
    const key = threadKey(env, threadId);
    const now = this.host.now().getTime();
    if (now - (this.moveFailedAt.get(key) ?? Number.NEGATIVE_INFINITY) < MOVE_RETRY_MS) {
      return false;
    }
    // Checked before T3 is read too, so a pause or a cap does not read T3 on every pass.
    if (this.host.continueBlocked(task, env, threadId) !== undefined) return false;
    return this.host.serialLaunch(async () => {
      let state: ThreadState;
      try {
        if (!(await this.syncModel(env, threadId))) {
          this.moveFailedAt.set(key, now);
          return false;
        }
        state = await this.host.t3.threadState(env, threadId);
      } catch (error) {
        if (await this.escalateIfLost(task, error)) return true;
        console.error(`Reading thread ${threadId} before moving it to its backup failed`, error);
        this.moveFailedAt.set(key, now);
        return false;
      }
      // Everything below runs without awaiting until the move, so a pause or a cap that lands
      // during the read above is seen.
      if (this.tasks.get(task.id).limitUntil !== due) return true;
      if (!stoppedOnLimit(state, this.tasks.get(task.id).limitRun)) {
        this.followResumed(task.id, env, threadId);
        return true;
      }
      const current = this.noteSnooze(task.id, env, threadId, state);
      const target = this.moveTarget(current, env, threadId);
      const record = this.host.events.thread(env, threadId);
      if (
        target === undefined ||
        record === undefined ||
        this.host.continueBlocked(current, env, threadId) !== undefined
      ) {
        return false;
      }
      if (limitKey(record) !== limitKey(target)) {
        try {
          await this.host.t3.configure(env, threadId, target);
        } catch (error) {
          if (await this.escalateIfLost(current, error)) return true;
          console.error(`Moving thread ${threadId} to ${target.model} failed`, error);
          // Only a lost reply may hide a move T3 made; a refusal changed nothing.
          if (!(error instanceof T3ToolError)) this.unconfirmedMoves.add(key);
          const moved =
            (await this.syncModel(env, threadId)) &&
            limitKey(this.host.events.thread(env, threadId) ?? record) === limitKey(target);
          if (!moved) {
            this.moveFailedAt.set(key, now);
            return false;
          }
        }
        this.host.events.setModel(env, threadId, {
          providerInstanceId: target.providerInstanceId,
          model: target.model,
          effort: effortOf(target.options),
        });
        this.tasks.event(
          task.id,
          "limit:switched",
          `${threadId}: from ${record.model} on ${record.providerInstanceId} to ${target.model} on ${target.providerInstanceId}`,
        );
        // T3 may have run the thread while it moved, such as when the old limit reset.
        let moved: ThreadState | undefined;
        try {
          moved = await this.host.t3.threadState(env, threadId);
        } catch (error) {
          console.error(`Reading thread ${threadId} after moving it failed`, error);
        }
        if (moved !== undefined && !stoppedOnLimit(moved, current.limitRun)) {
          this.followResumed(task.id, env, threadId);
          return true;
        }
        // A pause or a cap that landed during the move holds the continue for a later pass.
        const after = this.tasks.get(task.id);
        const held = this.host.continueBlocked(after, env, threadId);
        if (held !== undefined) {
          this.host.wait(
            after,
            `The thread moved to ${target.model} after the usage limit. ${held}`,
          );
          return true;
        }
      }
      try {
        await this.sendContinue(current, env, threadId, due);
      } catch (error) {
        // The send goes again with the same request id, which T3 applies once, after a wait.
        this.moveFailedAt.set(key, now);
        throw error;
      }
      this.moveFailedAt.delete(key);
      return true;
    });
  }

  /**
   * Sends the message that continues a thread stopped on a usage limit, and ends the task's
   * wait. Its first await is the send, so checks a caller makes just before still hold.
   */
  private async sendContinue(
    task: Task,
    env: string,
    threadId: string,
    due: string,
  ): Promise<void> {
    // The same id for the move's continue and the plain one, so T3 applies one when a reply is lost.
    const digest = createHash("sha256")
      .update(`${threadId}\n${String(task.limitRun)}\n${due}`)
      .digest("hex")
      .slice(0, 16);
    // A long thread may have compacted its first message away, so the block comes again.
    await this.host.threads.send(
      env,
      threadId,
      `${LIMIT_CONTINUE}\n\n${this.host.resultBlock(task, threadId)}`,
      `hephaestus-limit-${String(task.id)}-${digest}`,
    );
    this.tasks.update(task.id, { ...NO_LIMIT, waiting: null });
    this.tasks.event(task.id, LIMIT_CONTINUED, threadId);
  }

  /** Reads T3, at most once a minute, for a run of a limited thread before its reset time. */
  private async checkResumed(
    task: Task,
    env: string,
    threadId: string,
    now: number,
  ): Promise<void> {
    const key = threadKey(env, threadId);
    if (now - (this.limitCheckedAt.get(key) ?? Number.NEGATIVE_INFINITY) < LIMIT_RESUME_CHECK_MS) {
      return;
    }
    this.limitCheckedAt.set(key, now);
    let state: ThreadState;
    try {
      state = await this.host.t3.threadState(env, threadId);
    } catch (error) {
      // The wait goes on; a lost thread is escalated once the thread is due.
      console.error(`Reading thread ${threadId} during its usage limit failed`, error);
      return;
    }
    const current = this.tasks.get(task.id);
    if (current.limitUntil !== task.limitUntil || stoppedOnLimit(state, current.limitRun)) return;
    this.followResumed(task.id, env, threadId);
  }

  /** Follows a thread T3 resumed after its usage limit, instead of continuing it. */
  private followResumed(taskId: number, env: string, threadId: string): void {
    this.limitCheckedAt.delete(threadKey(env, threadId));
    // The follower stops at a failed run, so the thread goes back on its list to pick up T3's.
    // Running, not starting, since the run is one T3 has and no message waits for a new one.
    this.host.events.setStatus(env, threadId, "running");
    this.tasks.update(taskId, { ...NO_LIMIT, waiting: null });
    this.tasks.event(taskId, "limit:resumed", threadId);
  }
}

function threadKey(env: string, threadId: string): string {
  return `${env}\n${threadId}`;
}

/** Whether T3 still has the thread stopped in the run that hit the usage limit. */
function stoppedOnLimit(state: ThreadState, limitRun: string | null): boolean {
  return ENDED_STATUSES.has(state.status) && (limitRun === null || state.latestRunId === limitRun);
}

/** The items of the thread's latest run, or every item when T3 reported no runs. */
export function latestRun(items: ThreadItem[], latestRunId?: string | null): ThreadItem[] {
  const run = latestRunId ?? items.at(-1)?.runId;
  return run === undefined || run === null ? items : items.filter((item) => item.runId === run);
}

/**
 * The providers' own usage-limit wording: Claude Code's "You've hit your limit", "5-hour limit
 * reached", and "Claude API rate limit reached", and Codex's "You've hit your usage limit" and
 * "exceeded retry limit, last status: 429". Another service's limit, such as "GitHub API rate
 * limit reached", is the agent's report and goes to the lead.
 */
const PROVIDER_LIMIT =
  /usage limit|hit your (\w+ )?limit|\b(\d+-hour|weekly|daily|session|opus)( \w+)? limit reached|\b(claude|anthropic|codex|openai)\b[^\n]{0,40}\brate limit|exceeded retry limit, last status: 429/i;

/** A bare 429, which names no service; as a thread's error it comes from the provider. */
const BARE_429 = /^429 too many requests\.?$/i;

/**
 * The provider's message when the thread's latest run stopped on a usage limit: its last
 * message or error is an error reporting one. A message after the error starts a new run.
 */
export function runLimit(items: ThreadItem[]): string | undefined {
  const last = items
    .filter((item) => ["user_message", "assistant_message", "error"].includes(item.type))
    .at(-1);
  const text = last?.text.trim() ?? "";
  return last?.type === "error" && (PROVIDER_LIMIT.test(text) || BARE_429.test(text))
    ? text.slice(0, 300)
    : undefined;
}

/** The reply when it is the provider's own short usage-limit notice. */
export function replyLimit(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed.length <= LIMIT_REPLY_CHARS && PROVIDER_LIMIT.test(trimmed) ? trimmed : undefined;
}
