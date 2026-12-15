import type { LaunchOptions, T3Adapter } from "./adapter.js";
import { effortOf } from "../config/effort.js";
import { T3ToolError } from "./connection.js";
import type { FactoryThread, ThreadEvents } from "./events.js";

interface ThreadRecord {
  configVersion: number;
  taskId: string | null;
  kind?: string;
  /**
   * Whether the launch may not go to T3 now, such as a scheduled job while the factory is
   * paused. Asked just before T3 is called, after the replay's lookup.
   */
  held?: () => boolean;
}

/** A launch its record's `held` check stopped before T3 was called; a pending launch stays pending. */
export class LaunchHeldError extends Error {
  constructor(clientRequestId: string) {
    super(`The launch ${clientRequestId} is held.`);
    this.name = "LaunchHeldError";
  }
}

/**
 * The one way to start or continue a factory thread. Each launch is recorded
 * before T3 is called and the thread is registered for the follower after.
 * When T3 may have acted but its reply was lost, the record says so instead
 * of claiming a failure.
 */
export class FactoryThreads {
  constructor(
    private readonly t3: T3Adapter,
    private readonly events: ThreadEvents,
  ) {}

  /**
   * Launches a thread and returns its id. A launch T3 refused is marked
   * failed. A launch whose reply was lost stays pending, since T3 may have
   * started it. T3 keys the request id to the MCP session, and a sign-in
   * change opens a new one, so a replay of a pending launch first looks for
   * the thread it may have started and adopts it. When T3 cannot list
   * threads, the replay throws without launching and stays pending.
   */
  async launch(options: LaunchOptions, record: ThreadRecord): Promise<string> {
    const thread = {
      environmentId: options.environmentId,
      title: options.title,
      providerInstanceId: options.providerInstanceId,
      model: options.model,
      effort: effortOf(options.options),
      configVersion: record.configVersion,
      taskId: record.taskId,
      kind: record.kind ?? "factory",
    };
    const pending = this.events.launch(options.clientRequestId);
    if (pending?.status === "pending") {
      const found = await this.started(thread);
      if (found !== undefined) {
        // The thread T3 started runs on the instance and model of the first attempt, which a
        // sign-in or config change since may have made differ from this one's.
        this.adopt(options.clientRequestId, {
          ...thread,
          providerInstanceId: pending.providerInstanceId,
          model: pending.model,
          effort: pending.effort,
          threadId: found,
        });
        return found;
      }
    }
    if (record.held?.() === true) throw new LaunchHeldError(options.clientRequestId);
    this.events.recordLaunch(options.clientRequestId, thread);
    let threadId: string;
    try {
      ({ threadId } = await this.t3.launchThread(options));
    } catch (error) {
      if (error instanceof T3ToolError) {
        this.events.finishLaunch(options.clientRequestId, { error: error.code });
      }
      throw error;
    }
    this.events.recordThread({ ...thread, threadId });
    this.events.finishLaunch(options.clientRequestId, { threadId });
    return threadId;
  }

  /**
   * Settles every launch left pending by an earlier run of the service: adopted when T3 has
   * its thread, failed when it does not. A launch T3 cannot be asked about stays pending, and
   * its next replay looks again. Run it at startup, before any launch of this run is in flight.
   */
  async reconcile(): Promise<void> {
    for (const pending of this.events.pendingLaunches()) {
      let found: string | undefined;
      try {
        found = await this.started(pending);
      } catch (error) {
        console.error(
          `Could not ask T3 about an unanswered launch on ${pending.environmentId}`,
          error,
        );
        continue;
      }
      if (found === undefined) {
        this.events.failPendingLaunch(pending.clientRequestId, pending.updatedAt, "not_started");
      } else {
        this.adopt(pending.clientRequestId, { ...pending, threadId: found });
      }
    }
  }

  /**
   * The thread T3 started for a launch, if any: the newest one with exactly the launch's
   * title that no other launch has claimed.
   */
  private async started(
    thread: Pick<FactoryThread, "environmentId" | "title">,
  ): Promise<string | undefined> {
    const titled = await this.t3.threadsTitled(thread.environmentId, thread.title);
    return titled.find(
      (threadId) => this.events.thread(thread.environmentId, threadId) === undefined,
    );
  }

  private adopt(clientRequestId: string, thread: FactoryThread): void {
    this.events.recordThread(thread);
    this.events.finishLaunch(clientRequestId, { threadId: thread.threadId });
  }

  /**
   * Settles a finished thread in T3 and records that it did. A thread T3 no
   * longer has is recorded too, so it is not retried forever. Any other
   * failure, such as a worker that is offline for a while, throws, and the
   * thread is tried again later.
   */
  async settle(environmentId: string, threadId: string): Promise<void> {
    const sends = this.events.sends(environmentId, threadId);
    try {
      await this.t3.settle(environmentId, threadId);
    } catch (error) {
      if (!(error instanceof T3ToolError && error.code === "thread_not_found")) throw error;
    }
    this.events.markSettled(environmentId, threadId, sends);
  }

  /**
   * Sends a message. The thread goes back on the follower's list first, so a
   * run the message starts is followed even if T3's reply is lost, and a
   * settled thread counts as active, as T3 makes it for the run, so it is
   * settled again once the run ends. If T3 refuses the message, the thread's
   * earlier status and settlement come back.
   */
  async send(
    environmentId: string,
    threadId: string,
    message: string,
    clientRequestId: string,
  ): Promise<void> {
    const before = this.events.thread(environmentId, threadId)?.status;
    this.events.setStatus(environmentId, threadId, "starting");
    const settled = this.events.markSent(environmentId, threadId);
    try {
      await this.t3.send(environmentId, threadId, message, clientRequestId);
    } catch (error) {
      if (error instanceof T3ToolError && before !== undefined) {
        this.events.setStatusIf(environmentId, threadId, "starting", before);
        if (settled) {
          this.events.markSettled(
            environmentId,
            threadId,
            this.events.sends(environmentId, threadId),
          );
        }
      }
      throw error;
    }
  }
}
