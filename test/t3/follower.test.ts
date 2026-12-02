import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore } from "../../src/store.js";
import { T3Adapter } from "../../src/t3/adapter.js";
import { T3Connection } from "../../src/t3/connection.js";
import { ThreadEvents } from "../../src/t3/events.js";
import { ThreadFollower } from "../../src/t3/follower.js";
import { FakeFailure, FakeT3, delay } from "./fake-t3.js";
import { followUntil } from "./follow.js";

function calls(name: string): number {
  return fake.calls.filter((call) => call.name === name).length;
}

let fake: FakeT3;
let connection: T3Connection;

beforeEach(async () => {
  fake = new FakeT3();
  await fake.start();
  connection = new T3Connection(fake.url, {
    token: () => Promise.resolve("good-token"),
    renew: () => Promise.resolve(),
  });
});

afterEach(async () => {
  await connection.close();
  await fake.stop();
});

/** A thread whose run moves forward one step on each wait. */
function scriptRun(): void {
  const steps = [
    [{ itemId: "a", position: 0, type: "user_message", status: "completed", text: "Brief" }],
    [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "Brief" },
      {
        itemId: "b",
        position: 1,
        type: "command_execution",
        status: "running",
        text: "$ npm test",
      },
    ],
    [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "Brief" },
      {
        itemId: "b",
        position: 1,
        type: "command_execution",
        status: "completed",
        text: "$ npm test",
      },
      { itemId: "c", position: 2, type: "assistant_message", status: "completed", text: "Done" },
    ],
  ];
  let step = 0;
  fake.tools.set("t3_thread_wait", () => {
    step = Math.min(step + 1, steps.length - 1);
    const done = step === steps.length - 1;
    return { threadId: "t1", runId: "r1", status: done ? "completed" : "running", timedOut: !done };
  });
  fake.tools.set("t3_thread_read", (args) => {
    const after = Number(args.afterPosition);
    const items = (steps[step] ?? []).filter((item) => item.position > after);
    return {
      thread: {
        threadId: "t1",
        status: step === steps.length - 1 ? "completed" : "running",
        latestRunId: "r1",
      },
      items,
      nextPosition: items.at(-1)?.position ?? after,
      hasMore: false,
    };
  });
}

describe("ThreadFollower", () => {
  it("follows a thread to the end and stores each item once with its final status", async () => {
    scriptRun();
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({
      environmentId: "w1",
      threadId: "t1",
      title: "Implement #42",
      providerInstanceId: "factory-claude",
      model: "claude-sonnet-5-5",
      configVersion: 1,
      taskId: null,
    });
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      minIntervalMs: 10,
    });

    await followUntil(follower, () => events.following().length === 0);

    expect(events.thread("w1", "t1")).toMatchObject({ status: "completed", latestRunId: "r1" });
    expect(events.items("w1", "t1").map((item) => [item.itemId, item.status])).toEqual([
      ["a", "completed"],
      ["b", "completed"],
      ["c", "completed"],
    ]);
    const reads = fake.calls.filter((call) => call.name === "t3_thread_read");
    expect(reads.map((call) => call.args.afterPosition)).toEqual([-1, 0]);
  });

  it("keeps following other threads when one environment fails", async () => {
    scriptRun();
    const events = new ThreadEvents(openStore(":memory:"));
    const base = {
      title: "t",
      providerInstanceId: "i",
      model: "m",
      configVersion: 1,
      taskId: null,
    };
    events.recordThread({ ...base, environmentId: "gone", threadId: "x" });
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    const reads = fake.tools.get("t3_thread_read");
    fake.tools.set("t3_thread_read", (args) => {
      if (args.environmentId === "gone") throw new Error("unreachable");
      return reads?.(args);
    });
    const errors: unknown[] = [];
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      onError: (error) => errors.push(error),
    });

    await followUntil(follower, () => errors.length > 0 && events.items("w1", "t1").length > 0);

    expect(errors).toHaveLength(1);
    expect(events.items("w1", "t1").length).toBeGreaterThan(0);
  });
});

describe("ThreadFollower edge cases", () => {
  const base = { title: "t", providerInstanceId: "i", model: "m", configVersion: 1, taskId: null };

  it("reads once more after the thread ends, so an item from an earlier page gets its final status", async () => {
    let reads = 0;
    fake.tools.set("t3_thread_wait", () => ({ status: "completed", timedOut: false }));
    fake.tools.set("t3_thread_read", (args) => {
      reads += 1;
      const after = Number(args.afterPosition);
      const final = reads > 2;
      const all = [
        {
          itemId: "a",
          position: 0,
          type: "command_execution",
          status: final ? "completed" : "running",
          text: "",
        },
        { itemId: "b", position: 1, type: "assistant_message", status: "completed", text: "Done" },
      ].filter((item) => item.position > after);
      return {
        thread: { status: reads === 1 ? "running" : "completed" },
        items: reads === 1 ? all.slice(0, 1) : all,
        nextPosition: reads === 1 ? 0 : 1,
        hasMore: reads === 1,
      };
    });
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    const follower = new ThreadFollower(new T3Adapter(connection), events, { waitMs: 10 });

    await followUntil(follower, () => events.following().length === 0);

    expect(reads).toBe(3);
    expect(events.items("w1", "t1").map((item) => item.status)).toEqual(["completed", "completed"]);
    expect(events.thread("w1", "t1")?.status).toBe("completed");
  });

  it("stops following a thread that T3 no longer has, and keeps its history", async () => {
    fake.tools.set("t3_thread_wait", () => {
      throw new FakeFailure("thread_not_found", "The thread was not found.");
    });
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "gone" });
    events.upsertItems("w1", "gone", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "x" },
    ]);
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      onError: () => undefined,
    });

    await followUntil(follower, () => events.following().length === 0);

    expect(events.thread("w1", "gone")?.status).toBe("unavailable");
    expect(events.following()).toEqual([]);
    expect(events.items("w1", "gone")).toHaveLength(1);
  });

  it("backs off a thread whose environment keeps failing", async () => {
    fake.tools.set("t3_thread_wait", () => {
      throw new Error("unreachable");
    });
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    let now = 0;
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      onError: () => undefined,
      now: () => now,
    });

    const stop = new AbortController();
    const running = follower.run(stop.signal, 10);
    await delay(300);
    stop.abort();
    await running;
    const waitsWhileBackingOff = calls("t3_thread_wait");
    now += 60_000;
    await followUntil(follower, () => calls("t3_thread_wait") === 2);

    expect(waitsWhileBackingOff).toBe(1);
    expect(calls("t3_thread_wait")).toBe(2);
  });

  it("keeps polling a healthy thread while another one stalls", async () => {
    fake.tools.set("t3_thread_wait", async (args) => {
      if (args.threadId === "slow") await delay(1_500);
      return { status: "running", timedOut: true };
    });
    fake.tools.set("t3_thread_read", () => ({
      thread: { status: "running" },
      items: [],
      nextPosition: -1,
      hasMore: false,
    }));
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "slow" });
    events.recordThread({ ...base, environmentId: "w1", threadId: "fast" });
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      minIntervalMs: 10,
    });
    const stop = new AbortController();

    const running = follower.run(stop.signal, 10);
    await delay(700);
    const fastReads = fake.calls.filter(
      (call) => call.name === "t3_thread_read" && call.args.threadId === "fast",
    ).length;
    stop.abort();
    await running;

    expect(fastReads).toBeGreaterThan(3);
  });
});

describe("ThreadFollower with a waiting thread", () => {
  const base = { title: "t", providerInstanceId: "i", model: "m", configVersion: 1, taskId: null };
  const backgroundTask = { taskId: "bhy0nsme5", kind: "background_task", awaited: true };

  async function storedStatus(thread: Record<string, unknown>): Promise<string | undefined> {
    fake.tools.set("t3_thread_wait", () => ({ status: "waiting", timedOut: false }));
    fake.tools.set("t3_thread_read", () => ({
      thread: { threadId: "t1", latestRunId: "r1", ...thread },
      items: [],
      nextPosition: -1,
      hasMore: false,
    }));
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    const follower = new ThreadFollower(new T3Adapter(connection), events, { waitMs: 10 });
    await followUntil(follower, () => calls("t3_thread_read") > 0);
    return events.thread("w1", "t1")?.status;
  }

  it("stores a thread whose turn ended on its own background work as running", async () => {
    // T3 reports a thread waiting on t3_background_wait as waiting, and resumes it when the work ends.
    expect(
      await storedStatus({
        status: "waiting",
        activeRunId: null,
        pendingRequestCount: 0,
        pendingBackgroundTasks: [backgroundTask],
      }),
    ).toBe("running");
  });

  it("keeps waiting for a run that waits on a question, even with background work", async () => {
    expect(
      await storedStatus({
        status: "waiting",
        activeRunId: "r1",
        pendingRequestCount: 1,
        pendingBackgroundTasks: [backgroundTask],
      }),
    ).toBe("waiting");
  });

  it("keeps waiting when T3 does not say what the thread waits on", async () => {
    expect(await storedStatus({ status: "waiting" })).toBe("waiting");
  });
});

describe("ThreadFollower pacing", () => {
  const base = { title: "t", providerInstanceId: "i", model: "m", configVersion: 1, taskId: null };

  it("waits between polls when T3 answers at once but the thread has not ended", async () => {
    fake.tools.set("t3_thread_wait", () => ({ status: "completed", timedOut: false }));
    fake.tools.set("t3_thread_read", () => ({
      thread: { status: "waiting" },
      items: [],
      nextPosition: -1,
      hasMore: false,
    }));
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    const follower = new ThreadFollower(new T3Adapter(connection), events, {
      waitMs: 10,
      minIntervalMs: 200,
    });
    const stop = new AbortController();

    const running = follower.run(stop.signal, 10);
    await delay(500);
    stop.abort();
    await running;

    expect(fake.calls.filter((call) => call.name === "t3_thread_read").length).toBeLessThanOrEqual(
      4,
    );
  });

  it("does not overwrite a status that changed while it was reading", async () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    events.setStatus("w1", "t1", "running");
    fake.tools.set("t3_thread_wait", () => ({ status: "completed", timedOut: false }));
    fake.tools.set("t3_thread_read", () => {
      events.setStatus("w1", "t1", "starting");
      return { thread: { status: "completed" }, items: [], nextPosition: -1, hasMore: false };
    });

    const follower = new ThreadFollower(new T3Adapter(connection), events, { waitMs: 10 });
    await followUntil(follower, () => calls("t3_thread_read") > 0);

    expect(calls("t3_thread_read")).toBe(1);
    expect(events.thread("w1", "t1")?.status).toBe("starting");
  });
});

describe("ThreadFollower after a message is sent", () => {
  const base = { title: "t", providerInstanceId: "i", model: "m", configVersion: 1, taskId: null };

  it("keeps following a thread sent a message until T3 reports the run the message starts", async () => {
    let run = "r3";
    fake.tools.set("t3_thread_wait", () => ({ status: "completed", timedOut: false }));
    fake.tools.set("t3_thread_read", (args) => {
      const after = Number(args.afterPosition);
      const items =
        run === "r4"
          ? [
              {
                itemId: "d",
                position: 3,
                type: "assistant_message",
                status: "completed",
                text: "Fixed",
                runId: "r4",
              },
            ].filter((item) => item.position > after)
          : [];
      return {
        thread: { status: "completed", latestRunId: run },
        items,
        nextPosition: items.at(-1)?.position ?? after,
        hasMore: false,
      };
    });
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    events.setStatusIf("w1", "t1", "starting", "completed", "r3");
    // A send puts the thread back on the list; T3 still reports the earlier run until it starts.
    events.setStatus("w1", "t1", "starting");
    const follower = new ThreadFollower(new T3Adapter(connection), events, { waitMs: 10 });

    await followUntil(follower, () => calls("t3_thread_read") > 0);
    expect(events.thread("w1", "t1")).toMatchObject({ status: "starting", latestRunId: "r3" });

    run = "r4";
    await followUntil(follower, () => events.following().length === 0);
    expect(events.thread("w1", "t1")).toMatchObject({ status: "completed", latestRunId: "r4" });
    expect(events.items("w1", "t1").map((item) => item.itemId)).toEqual(["d"]);
  });

  it("takes an ended status for a new thread T3 reports no earlier run for", async () => {
    fake.tools.set("t3_thread_wait", () => ({ status: "completed", timedOut: false }));
    fake.tools.set("t3_thread_read", () => ({
      thread: { status: "completed", latestRunId: "r1" },
      items: [],
      nextPosition: -1,
      hasMore: false,
    }));
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread({ ...base, environmentId: "w1", threadId: "t1" });
    const follower = new ThreadFollower(new T3Adapter(connection), events, { waitMs: 10 });
    await followUntil(follower, () => events.following().length === 0);
    expect(events.thread("w1", "t1")).toMatchObject({ status: "completed", latestRunId: "r1" });
  });
});
