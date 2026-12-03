import { describe, expect, it } from "vitest";
import {
  LimitRecovery,
  limitKey,
  replyLimit,
  runLimit,
  type Selection,
} from "../../src/factory/limits.js";
import { TaskStore, type Task } from "../../src/factory/tasks.js";
import { openStore } from "../../src/store.js";
import type { T3Adapter, ThreadItem } from "../../src/t3/adapter.js";
import { ThreadEvents } from "../../src/t3/events.js";
import { FactoryThreads } from "../../src/t3/threads.js";
import { FakeT3 } from "./harness.js";

const OWN: Selection = { providerInstanceId: "factory-claude", model: "opus" };
const BACKUP: Selection = { providerInstanceId: "factory-codex", model: "gpt" };

/** A limit-recovery module over a task whose implement thread t1 runs on OWN on worker w1. */
function recovery(models: Selection[] = [OWN]) {
  let clock = Date.parse("2026-11-25T12:00:00Z");
  const now = (): Date => new Date(clock);
  const db = openStore(":memory:");
  const tasks = new TaskStore(db, now);
  const events = new ThreadEvents(db, now);
  const t3 = new FakeT3();
  const id = tasks.create({ repo: "octo/app", issueNumber: 5, title: "Add a flag" }).id;
  tasks.update(id, { workerEnv: "w1", implementThread: "t1" });
  events.recordThread({
    environmentId: "w1",
    threadId: "t1",
    title: "Task",
    ...OWN,
    configVersion: 1,
    taskId: String(id),
    kind: "implement",
  });
  const host = {
    blocked: undefined as string | undefined,
    escalations: [] as string[],
    waits: [] as string[],
  };
  let launches: Promise<unknown> = Promise.resolve();
  const limits = new LimitRecovery({
    tasks,
    events,
    t3: t3,
    threads: new FactoryThreads(t3 as unknown as T3Adapter, events),
    now,
    serialLaunch: <T>(work: () => Promise<T>): Promise<T> => {
      const next = launches.then(work, work);
      launches = next.catch(() => undefined);
      return next;
    },
    escalate: (task, reason) => {
      host.escalations.push(reason);
      return Promise.resolve();
    },
    wait: (task, reason) => {
      host.waits.push(reason);
      tasks.update(task.id, { waiting: reason });
    },
    continueBlocked: () => host.blocked,
    models: () => models,
    canMoveTo: () => true,
    resultBlock: () => "RESULT BLOCK",
  });
  /** Ends t1's latest run on the provider's usage limit, as T3 reports it. */
  const limit = (text = "You've hit your usage limit. Try again at 4:27 PM."): void => {
    events.upsertItems("w1", "t1", [
      { itemId: "e1", position: 1, type: "error", status: "failed", text, runId: "r1" },
    ]);
    events.setStatus("w1", "t1", "failed");
  };
  const task = (): Task => tasks.get(id);
  const onResult = (text?: string): Promise<boolean> => {
    limit(text);
    return limits.onResult(
      task(),
      "t1",
      "claude",
      { status: "failed", text: "" },
      {
        handled: { t1: "e1" },
      },
    );
  };
  return {
    limits,
    tasks,
    events,
    t3,
    host,
    task,
    onResult,
    setClock: (ms: number) => {
      clock = ms;
    },
  };
}

describe("usage-limit wording", () => {
  const error = (text: string): ThreadItem[] => [
    { itemId: "e", position: 1, type: "error", status: "failed", text },
  ];

  it("takes Codex's retry error and a bare 429 as a usage limit, and not GitHub's rate limit", () => {
    expect(
      runLimit(error("exceeded retry limit, last status: 429 Too Many Requests")),
    ).toBeDefined();
    expect(runLimit(error("429 Too Many Requests"))).toBeDefined();
    expect(runLimit(error("GitHub API rate limit reached"))).toBeUndefined();
    expect(replyLimit("GitHub API rate limit reached")).toBeUndefined();
  });

  it("does not take another service's rate limit that resets, as a thread error or a reply", () => {
    const text = "Blocked: GitHub API rate limit resets at 3 PM.";
    expect(runLimit(error(text))).toBeUndefined();
    expect(replyLimit(text)).toBeUndefined();
  });

  it("takes a short reply about a usage limit, and not a long report that mentions one", () => {
    expect(replyLimit("5-hour limit reached - resets 3pm")).toBe(
      "5-hour limit reached - resets 3pm",
    );
    expect(replyLimit(`I hit a usage limit earlier. ${"Details. ".repeat(50)}`)).toBeUndefined();
  });

  it("does not take a limit error a later message moved past", () => {
    const items: ThreadItem[] = [
      ...error("You've hit your usage limit."),
      { itemId: "u", position: 2, type: "user_message", status: "completed", text: "go on" },
    ];
    expect(runLimit(items)).toBeUndefined();
  });
});

describe("LimitRecovery", () => {
  it("waits until T3's snooze ends plus the grace, and counts the model as limited until then", async () => {
    const r = recovery();
    r.t3.states.set("t1", {
      status: "failed",
      latestRunId: "r1",
      snoozedUntil: "2026-11-25T14:00:00.000Z",
    });
    expect(await r.onResult()).toBe(true);
    expect(r.task()).toMatchObject({
      limitUntil: "2026-11-25T14:05:00.000Z",
      limitRun: "r1",
      limitedModels: { [limitKey(OWN)]: "2026-11-25T14:05:00.000Z" },
      handled: { t1: "e1" },
    });
    expect(r.limits.waiting(r.task())).toBe(true);
    expect(r.limits.limitedOn(r.task(), OWN)).toBe(true);
    expect(r.limits.limitedOn(r.task(), BACKUP)).toBe(false);
    expect(r.host.waits[0]).toMatch(/^Claude reached its usage limit, which resets at/);
  });

  it("leaves a result that is not a usage limit to the pipeline", async () => {
    const r = recovery();
    expect(await r.onResult("GitHub API rate limit reached")).toBe(false);
    expect(r.limits.waiting(r.task())).toBe(false);
  });

  it("reads T3 again a minute after a failed read, and hands a thread T3 lost to the lead", async () => {
    const r = recovery();
    await r.onResult();
    r.setClock(Date.parse("2026-11-25T12:31:00Z"));
    r.t3.stateFailures = 1;
    await r.limits.onPass(r.task(), "t1");
    expect(r.task().limitUntil).toBe("2026-11-25T12:32:00.000Z");
    expect(r.t3.sends).toHaveLength(0);

    r.setClock(Date.parse("2026-11-25T12:33:00Z"));
    r.t3.gone.add("t1");
    await r.limits.onPass(r.task(), "t1");
    expect(r.host.escalations).toEqual(["T3 no longer has the thread that hit the usage limit"]);
  });

  it("holds the continue a pause blocks, reading T3 again a minute later", async () => {
    const r = recovery();
    await r.onResult();
    r.host.blocked = "The factory is paused.";
    r.setClock(Date.parse("2026-11-25T12:31:00Z"));
    await r.limits.onPass(r.task(), "t1");
    expect(r.t3.sends).toHaveLength(0);
    expect(r.task()).toMatchObject({
      limitUntil: "2026-11-25T12:32:00.000Z",
      waiting: "The factory is paused.",
    });
  });

  it("sees a pause that lands while T3 is read, before the send that continues the thread", async () => {
    const r = recovery();
    await r.onResult();
    r.setClock(Date.parse("2026-11-25T12:31:00Z"));
    const read = r.t3.threadState.bind(r.t3);
    let reads = 0;
    r.t3.threadState = (env, threadId) => {
      reads += 1;
      // The second read is the recheck inside the launch queue.
      if (reads === 2) r.host.blocked = "The factory is paused.";
      return read(env, threadId);
    };
    await r.limits.onPass(r.task(), "t1");
    expect(reads).toBe(2);
    expect(r.t3.sends).toHaveLength(0);
    expect(r.task().waiting).toBe("The factory is paused.");
  });

  it("continues a due thread once with its result block, and ends the wait", async () => {
    const r = recovery();
    await r.onResult();
    r.setClock(Date.parse("2026-11-25T12:31:00Z"));
    await r.limits.onPass(r.task(), "t1");
    expect(r.t3.sends.map((send) => send.threadId)).toEqual(["t1"]);
    expect(r.t3.sends[0]?.message).toMatch(/usage limit[\s\S]*RESULT BLOCK$/);
    expect(r.task()).toMatchObject({ limitUntil: null, limitRun: null, waiting: null });
    expect(r.tasks.events(r.task().id).map((event) => event.kind)).toContain("limit:continued");
  });

  it("follows a thread T3 resumed before the reset time, instead of continuing it", async () => {
    const r = recovery();
    await r.onResult();
    r.t3.states.set("t1", { status: "running", latestRunId: "r2", snoozedUntil: null });
    await r.limits.onPass(r.task(), "t1");
    expect(r.t3.sends).toHaveLength(0);
    expect(r.task().limitUntil).toBeNull();
    expect(r.events.thread("w1", "t1")?.status).toBe("running");
  });

  it("moves a limited thread to its job's backup and continues it there", async () => {
    const r = recovery([OWN, BACKUP]);
    await r.onResult();
    expect(r.t3.configures).toEqual([{ threadId: "t1", ...BACKUP }]);
    expect(r.events.thread("w1", "t1")).toMatchObject(BACKUP);
    expect(r.t3.sends.map((send) => send.threadId)).toEqual(["t1"]);
    expect(r.task()).toMatchObject({ limitUntil: null, waiting: null });
    expect(r.limits.limitedOn(r.task(), OWN)).toBe(true);
  });
});
