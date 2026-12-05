import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadEvents } from "../../src/t3/events.js";
import { openStore } from "../../src/store.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-events-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const thread = {
  environmentId: "worker-1",
  threadId: "thread-1",
  title: "Implement #42",
  providerInstanceId: "factory-claude",
  model: "claude-sonnet-5-5",
  configVersion: 3,
  taskId: "task-7",
};

describe("ThreadEvents", () => {
  it("records a thread with its worker, provider instance, config version and task", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);

    expect(events.thread("worker-1", "thread-1")).toMatchObject({ ...thread, status: "starting" });
  });

  it("updates an item in place when its status changes, without duplicating it", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);

    events.upsertItems("worker-1", "thread-1", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "Do it" },
      {
        itemId: "b",
        position: 1,
        type: "command_execution",
        status: "running",
        text: "$ npm test",
      },
    ]);
    events.upsertItems("worker-1", "thread-1", [
      {
        itemId: "b",
        position: 1,
        type: "command_execution",
        status: "completed",
        text: "$ npm test",
      },
      { itemId: "c", position: 2, type: "assistant_message", status: "completed", text: "Done" },
    ]);

    expect(events.items("worker-1", "thread-1").map((item) => [item.itemId, item.status])).toEqual([
      ["a", "completed"],
      ["b", "completed"],
      ["c", "completed"],
    ]);
  });

  it("resumes reading from just before the oldest item that is not final", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);
    expect(events.resumePosition("worker-1", "thread-1")).toBe(-1);

    events.upsertItems("worker-1", "thread-1", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "" },
      { itemId: "b", position: 1, type: "command_execution", status: "running", text: "" },
      { itemId: "c", position: 2, type: "command_execution", status: "completed", text: "" },
    ]);
    expect(events.resumePosition("worker-1", "thread-1")).toBe(0);

    events.upsertItems("worker-1", "thread-1", [
      { itemId: "b", position: 1, type: "command_execution", status: "completed", text: "" },
    ]);
    expect(events.resumePosition("worker-1", "thread-1")).toBe(2);
  });

  it("reports whether a thread has an item that is not final", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);
    expect(events.hasOpenItems("worker-1", "thread-1")).toBe(false);

    events.upsertItems("worker-1", "thread-1", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "" },
      { itemId: "b", position: 1, type: "command_execution", status: "running", text: "" },
    ]);
    expect(events.hasOpenItems("worker-1", "thread-1")).toBe(true);

    events.upsertItems("worker-1", "thread-1", [
      { itemId: "b", position: 1, type: "command_execution", status: "declined", text: "" },
    ]);
    expect(events.hasOpenItems("worker-1", "thread-1")).toBe(false);
  });

  it("finds where to resume reading without reading item text", () => {
    const db = openStore(":memory:");
    const events = new ThreadEvents(db);
    events.recordThread(thread);
    events.upsertItems("worker-1", "thread-1", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "Brief" },
      { itemId: "b", position: 1, type: "command_execution", status: "running", text: "$ ls" },
    ]);
    const prepare = vi.spyOn(db, "prepare");

    events.resumePosition("worker-1", "thread-1");
    events.hasOpenItems("worker-1", "thread-1");

    const statements = prepare.mock.calls.map(([sql]) => sql);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((sql) => /\btext\b/i.test(sql))).toEqual([]);
  });

  it("keeps threads and items across a restart", () => {
    const path = join(dir, "state.db");
    const first = new ThreadEvents(openStore(path));
    first.recordThread(thread);
    first.upsertItems("worker-1", "thread-1", [
      { itemId: "a", position: 0, type: "user_message", status: "completed", text: "Do it" },
    ]);
    first.setStatus("worker-1", "thread-1", "running");

    const second = new ThreadEvents(openStore(path));

    expect(second.thread("worker-1", "thread-1")?.status).toBe("running");
    expect(second.items("worker-1", "thread-1")).toHaveLength(1);
    expect(second.following().map((t) => t.threadId)).toEqual(["thread-1"]);
  });

  it("stops following a thread once it has ended", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);
    events.setStatus("worker-1", "thread-1", "completed");

    expect(events.following()).toEqual([]);
  });
});

describe("ThreadEvents.setStatusIf", () => {
  it("changes the status only when it still has the expected value", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    events.recordThread(thread);
    events.setStatus("worker-1", "thread-1", "starting");

    expect(events.setStatusIf("worker-1", "thread-1", "running", "completed")).toBe(false);
    expect(events.thread("worker-1", "thread-1")?.status).toBe("starting");
    expect(events.setStatusIf("worker-1", "thread-1", "starting", "running")).toBe(true);
    expect(events.thread("worker-1", "thread-1")?.status).toBe("running");
  });

  it("adds the time a thread worked between the statuses T3 reports, not the time it waited or sat ended", () => {
    let clock = Date.parse("2026-11-24T00:00:00Z");
    const db = openStore(":memory:");
    const events = new ThreadEvents(db, () => new Date(clock));
    const at = (minute: number): void => {
      clock = Date.parse("2026-11-24T00:00:00Z") + minute * 60_000;
    };
    const window = { since: "2026-11-24T00:00:00.000Z", until: "2026-11-25T00:00:00.000Z" };
    const workMs = (threadId: string): number | null | undefined =>
      events.threadUse(window, null).find((row) => row.threadId === threadId)?.workMs;
    events.recordThread({ ...thread, kind: "implement" });
    events.recordThread({ ...thread, threadId: "unmeasured", kind: "implement" });
    db.prepare("UPDATE factory_threads SET work_ms = NULL WHERE thread_id = 'unmeasured'").run();

    const steps: [number, string, string][] = [
      [1, "starting", "running"],
      [11, "running", "waiting"],
      [20, "waiting", "running"],
      [25, "running", "completed"],
      [60, "completed", "running"],
      [62, "running", "failed"],
    ];
    for (const [minute, from, to] of steps) {
      at(minute);
      expect(events.setStatusIf("worker-1", "thread-1", from, to)).toBe(true);
      expect(events.setStatusIf("worker-1", "unmeasured", from, to)).toBe(true);
    }
    at(90);

    expect(workMs("thread-1")).toBe(18 * 60_000);
    expect(workMs("unmeasured")).toBeNull();
    at(95);
    expect(events.setStatusIf("worker-1", "thread-1", "failed", "running")).toBe(true);
    at(100);
    expect(workMs("thread-1")).toBe(23 * 60_000);
  });

  it("moves a refused launch to the worker of its retry, and keeps an unanswered one where it was", () => {
    const events = new ThreadEvents(openStore(":memory:"));
    const launch = (environmentId: string) => ({
      environmentId,
      title: "t",
      providerInstanceId: "p",
      model: "m",
      configVersion: 1,
      taskId: "1",
      kind: "implement",
    });
    const envOf = (): string =>
      (events as unknown as { db: { prepare(sql: string): { get(): { e: string } } } }).db
        .prepare("SELECT environment_id AS e FROM factory_launches")
        .get().e;
    events.recordLaunch("r", launch("w1"));
    events.finishLaunch("r", { error: "refused" });
    events.recordLaunch("r", launch("w2"));
    expect(envOf()).toBe("w2");
    events.recordLaunch("r", launch("w3"));
    expect(envOf()).toBe("w2");
  });
});

describe("thread and launch tables", () => {
  it("are queried only by ThreadEvents, besides the schema", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          path.endsWith(".ts") &&
          /\bfactory_(threads|launches)\b/.test(readFileSync(path, "utf8"))
        )
          readers.push(path);
      }
    };
    walk("src");
    expect(readers.sort()).toEqual([join("src", "store.ts"), join("src", "t3", "events.ts")]);
  });
});
