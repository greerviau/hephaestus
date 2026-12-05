import { describe, expect, it } from "vitest";
import { analytics } from "../../src/factory/analytics.js";
import { TaskStore } from "../../src/factory/tasks.js";
import { openStore } from "../../src/store.js";
import { ThreadEvents } from "../../src/t3/events.js";

/** Records an engineer or reviewer thread of a task, started at `at`, with the usage given. */
function thread(
  events: (at: string) => ThreadEvents,
  at: string,
  id: string,
  options: {
    taskId: number;
    kind?: "implement" | "review";
    model?: string;
    usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  },
): void {
  const recorder = events(at);
  recorder.recordThread({
    environmentId: "w1",
    threadId: id,
    title: id,
    providerInstanceId: "i",
    model: options.model ?? "m1",
    configVersion: 1,
    taskId: String(options.taskId),
    kind: options.kind ?? "implement",
  });
  if (options.usage !== undefined) recorder.setUsage("w1", id, options.usage);
}

describe("analytics", () => {
  it("counts PRs, merges, reverts, escalations, and cycle time per day and project", () => {
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const a = tasks.create({ repo: "octo/app", issueNumber: 1, title: "a" }).id;
    tasks.update(a, { startedAt: new Date(clock).toISOString() });
    tasks.transition(a, "Queued", "the lead queued the work");
    tasks.transition(a, "Implementing", "work started");
    tasks.transition(a, "Reviewing", "PR #5 at x");
    tasks.transition(a, "Merging", "approved at x");
    tasks.recordMerge("octo/app", 5, "m", a, false);
    tasks.transition(a, "Validating", "merged");
    clock += 4 * 3_600_000;
    tasks.transition(a, "Done", "checks passed");

    clock = Date.parse("2026-11-22T10:00:00Z");
    const b = tasks.create({ repo: "octo/lib", issueNumber: 2, title: "b" }).id;
    tasks.transition(b, "Escalated", "to the owner");

    const now = new Date("2026-11-25T12:00:00Z");
    const all = analytics(db, { days: 7, now });
    expect(all.days).toHaveLength(7);
    expect(all.days[0]?.day).toBe("2026-11-19");
    expect(all.days.find((day) => day.day === "2026-11-20")).toMatchObject({
      prs: 1,
      merges: 1,
      cycleHours: 4,
    });
    expect(all.days.find((day) => day.day === "2026-11-21")?.cycleHours).toBeNull();
    expect(all.totals).toMatchObject({ prs: 1, merges: 1, reverts: 0, escalations: 1 });
    expect(all.cycleHours).toEqual({ median: 4, p90: 4, count: 1 });

    // Entering Reverting is not a revert; a merged revert PR is, once.
    tasks.transition(b, "Implementing", "restarted");
    tasks.recordMerge("octo/lib", 9, "r", b, true);
    expect(analytics(db, { days: 7, now }).totals.reverts).toBe(1);

    const lib = analytics(db, { repo: "octo/lib", days: 7, now });
    expect(lib.totals).toMatchObject({ prs: 0, merges: 0, escalations: 1 });
    expect(lib.cycleHours.count).toBe(0);
  });

  it("counts each PR once on the day it first reached the merge gate, and every review", () => {
    let clock = Date.parse("2026-09-10T10:00:00Z");
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const enter = (id: number, stage: "Reviewing" | "Merging", detail: string): void => {
      tasks.transition(id, stage, detail);
      tasks.transition(id, "Implementing", "changes asked");
    };

    // PR #7 first reached the gate 80 days back and re-entered review inside every window.
    const old = tasks.create({ repo: "octo/app", issueNumber: 1, title: "old" }).id;
    tasks.transition(old, "Queued", "queued");
    tasks.transition(old, "Implementing", "work started");
    enter(old, "Reviewing", "PR #7 at a1");
    clock = Date.parse("2026-11-20T10:00:00Z");
    enter(old, "Reviewing", "PR #7 at a2");

    // PR #8 enters review three times over two days.
    const thrice = tasks.create({ repo: "octo/app", issueNumber: 2, title: "thrice" }).id;
    tasks.transition(thrice, "Queued", "queued");
    tasks.transition(thrice, "Implementing", "work started");
    clock = Date.parse("2026-11-22T10:00:00Z");
    enter(thrice, "Reviewing", "PR #8 at b1");
    enter(thrice, "Reviewing", "PR #8 at b2");
    clock = Date.parse("2026-11-23T10:00:00Z");
    enter(thrice, "Reviewing", "PR #8 at b3");

    // PR #9 skips review once, then later goes through it, and counts once.
    const skip = tasks.create({ repo: "octo/lib", issueNumber: 3, title: "skip" }).id;
    tasks.transition(skip, "Queued", "queued");
    tasks.transition(skip, "Implementing", "work started");
    enter(skip, "Merging", "PR #9 at c1; the policy needs no review");
    clock = Date.parse("2026-11-24T10:00:00Z");
    enter(skip, "Reviewing", "PR #9 at c2");
    // The same number in another project is another PR.
    const other = tasks.create({ repo: "octo/lib", issueNumber: 4, title: "other" }).id;
    tasks.transition(other, "Queued", "queued");
    tasks.transition(other, "Implementing", "work started");
    enter(other, "Reviewing", "PR #7 at d1");

    const now = new Date("2026-11-25T12:00:00Z");
    const day = (data: ReturnType<typeof analytics>, at: string) =>
      data.days.find((counts) => counts.day === at);
    const sums = (data: ReturnType<typeof analytics>) => ({
      prs: data.days.reduce((total, counts) => total + counts.prs, 0),
      reviews: data.days.reduce((total, counts) => total + counts.reviews, 0),
    });

    const week = analytics(db, { days: 7, now });
    expect(week.totals).toMatchObject({ prs: 4, reviews: 6, merges: 0, escalations: 0 });
    expect(sums(week)).toEqual({ prs: 4, reviews: 6 });
    expect(day(week, "2026-11-20")).toMatchObject({ prs: 1, reviews: 1 });
    expect(day(week, "2026-11-22")).toMatchObject({ prs: 1, reviews: 2 });
    expect(day(week, "2026-11-23")).toMatchObject({ prs: 1, reviews: 1 });
    expect(day(week, "2026-11-24")).toMatchObject({ prs: 1, reviews: 2 });

    const month = analytics(db, { days: 30, now });
    expect(month.totals).toMatchObject({ prs: 4, reviews: 6 });
    expect(sums(month)).toEqual({ prs: 4, reviews: 6 });

    const quarter = analytics(db, { days: 90, now });
    expect(quarter.totals).toMatchObject({ prs: 4, reviews: 7 });
    expect(sums(quarter)).toEqual({ prs: 4, reviews: 7 });
    expect(day(quarter, "2026-09-10")).toMatchObject({ prs: 1, reviews: 1 });
    expect(day(quarter, "2026-11-20")).toMatchObject({ prs: 0, reviews: 1 });

    const app = analytics(db, { repo: "octo/app", days: 30, now });
    expect(app.totals).toMatchObject({ prs: 2, reviews: 4 });
    const lib = analytics(db, { repo: "octo/lib", days: 90, now });
    expect(lib.totals).toMatchObject({ prs: 2, reviews: 2 });
    expect(day(lib, "2026-11-23")).toMatchObject({ prs: 1, reviews: 0 });
  });

  it("groups days in the zone it is given", () => {
    let clock = Date.parse("2026-11-19T03:00:00Z");
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const early = tasks.create({ repo: "octo/app", issueNumber: 1, title: "early" }).id;
    tasks.transition(early, "Escalated", "to the owner");
    clock = Date.parse("2026-11-21T02:00:00Z");
    const late = tasks.create({ repo: "octo/app", issueNumber: 2, title: "late" }).id;
    tasks.transition(late, "Escalated", "to the owner");

    const now = new Date("2026-11-25T12:00:00Z");
    const utc = analytics(db, { days: 7, now });
    const york = analytics(db, { days: 7, now, zone: "America/New_York" });

    expect(utc.days.map((day) => day.day)).toEqual([
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
    ]);
    expect(utc.totals.escalations).toBe(2);
    expect(utc.days.find((day) => day.day === "2026-11-21")?.escalations).toBe(1);
    // 03:00 UTC on the 19th is the evening of the 18th in New York, before the window.
    expect(york.totals.escalations).toBe(1);
    expect(york.days.find((day) => day.day === "2026-11-20")?.escalations).toBe(1);
    expect(york.days.at(-1)?.day).toBe("2026-11-25");

    // A task done in the margin read before the window counts toward no cycle time.
    clock = Date.parse("2026-11-19T01:00:00Z");
    tasks.update(early, { startedAt: "2026-11-18T20:00:00.000Z" });
    tasks.transition(early, "Done", "checks passed");
    expect(analytics(db, { days: 7, now, zone: "America/New_York" }).cycleHours.count).toBe(0);
    expect(analytics(db, { days: 7, now }).cycleHours.count).toBe(1);
  });

  it("totals spend and tokens per day by role and by model, leaving out what was not recorded", () => {
    const db = openStore(":memory:");
    const tasks = new TaskStore(db);
    const events = (at: string): ThreadEvents => new ThreadEvents(db, () => new Date(at));
    const app = tasks.create({ repo: "octo/app", issueNumber: 1, title: "app" }).id;
    const lib = tasks.create({ repo: "octo/lib", issueNumber: 2, title: "lib" }).id;
    thread(events, "2026-11-20T10:00:00Z", "t1", {
      taskId: app,
      usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.5 },
    });
    thread(events, "2026-11-20T11:00:00Z", "t2", {
      taskId: app,
      kind: "review",
      model: "m2",
      usage: { inputTokens: 300, costUsd: 0.25 },
    });
    // Tokens with no cost, then a thread with no usage at all.
    thread(events, "2026-11-22T10:00:00Z", "t3", { taskId: app, usage: { inputTokens: 500 } });
    thread(events, "2026-11-22T11:00:00Z", "t4", { taskId: app, kind: "review", model: "m2" });
    thread(events, "2026-11-22T12:00:00Z", "t5", {
      taskId: lib,
      usage: { inputTokens: 9000, outputTokens: 1000, costUsd: 2 },
    });
    // Started before the window.
    thread(events, "2026-11-10T10:00:00Z", "t6", {
      taskId: lib,
      usage: { inputTokens: 1, costUsd: 99 },
    });

    const now = new Date("2026-11-25T12:00:00Z");
    const all = analytics(db, { days: 7, now });
    expect(all.usage).toEqual({
      threads: 5,
      unpriced: 2,
      uncounted: 1,
      spend: 2.75,
      tokens: 12_000,
      byModel: [
        { model: "m1", threads: 3, unpriced: 1, uncounted: 0, spend: 2.5, tokens: 11_700 },
        { model: "m2", threads: 2, unpriced: 1, uncounted: 1, spend: 0.25, tokens: 300 },
      ],
    });
    expect(all.days.find((day) => day.day === "2026-11-20")).toMatchObject({
      spend: { engineer: 0.5, reviewer: 0.25 },
      tokens: { engineer: 1200, reviewer: 300 },
    });
    expect(all.days.find((day) => day.day === "2026-11-22")).toMatchObject({
      spend: { engineer: 2, reviewer: 0 },
      tokens: { engineer: 10_500, reviewer: 0 },
    });
    expect(all.days.find((day) => day.day === "2026-11-21")).toMatchObject({
      spend: { engineer: 0, reviewer: 0 },
      tokens: { engineer: 0, reviewer: 0 },
    });

    const appOnly = analytics(db, { repo: "octo/app", days: 7, now });
    expect(appOnly.usage).toMatchObject({ threads: 4, unpriced: 2, spend: 0.75, tokens: 2000 });

    // Threads that recorded nothing leave the totals unknown, not zero.
    const bare = openStore(":memory:");
    const bareTask = new TaskStore(bare).create({ repo: "octo/app", issueNumber: 1, title: "a" });
    thread((at) => new ThreadEvents(bare, () => new Date(at)), "2026-11-24T10:00:00Z", "t1", {
      taskId: bareTask.id,
    });
    expect(analytics(bare, { days: 7, now }).usage).toMatchObject({
      threads: 1,
      unpriced: 1,
      uncounted: 1,
      spend: null,
      tokens: null,
    });
  });

  it("costs, sizes, and counts the review rounds of the PRs merged in the window", () => {
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const events = (at: string): ThreadEvents => new ThreadEvents(db, () => new Date(at));
    // A task that entered review the given number of times, with a change asked between them.
    const task = (issue: number, reviews: number): number => {
      const id = tasks.create({ repo: "octo/app", issueNumber: issue, title: "t" }).id;
      tasks.transition(id, "Queued", "queued");
      tasks.transition(id, "Implementing", "work started");
      for (let round = 1; round <= reviews; round++) {
        if (round > 1) tasks.transition(id, "Implementing", "changes asked");
        tasks.transition(id, "Reviewing", `PR #${String(issue)} at h${String(round)}`);
      }
      tasks.transition(id, "Merging", reviews === 0 ? "the policy needs no review" : "approved");
      return id;
    };

    // Every thread priced, one round, a recorded size.
    const a = task(1, 1);
    thread(events, "2026-11-19T10:00:00Z", "a1", { taskId: a, usage: { costUsd: 1 } });
    thread(events, "2026-11-19T11:00:00Z", "a2", {
      taskId: a,
      kind: "review",
      usage: { costUsd: 3 },
    });
    tasks.recordMerge("octo/app", 5, "m5", a, false, false, {
      size: { additions: 40, deletions: 10, files: 3 },
    });
    // One thread with no cost leaves the task out of the cost per task; two rounds over its life.
    clock = Date.parse("2026-11-21T10:00:00Z");
    const b = task(2, 2);
    thread(events, "2026-11-20T10:00:00Z", "b1", { taskId: b, usage: { costUsd: 2 } });
    thread(events, "2026-11-20T11:00:00Z", "b2", { taskId: b, kind: "review" });
    tasks.recordMerge("octo/app", 6, "m6", b, false, false, {
      size: { additions: 100, deletions: 0, files: 1 },
    });
    // Its thread started long before the window, and its merge recorded no size.
    clock = Date.parse("2026-11-22T10:00:00Z");
    const c = task(3, 1);
    thread(events, "2026-10-01T10:00:00Z", "c1", { taskId: c, usage: { costUsd: 5 } });
    tasks.recordMerge("octo/app", 7, "m7", c, false);
    // No threads at all, and no review.
    const d = task(4, 0);
    tasks.recordMerge("octo/app", 8, "m8", d, false, false, {
      size: { additions: 1, deletions: 1, files: 1 },
    });
    // A revert is no merged PR.
    clock = Date.parse("2026-11-23T10:00:00Z");
    tasks.recordMerge("octo/app", 9, "m9", a, true);
    // Merged before the window.
    clock = Date.parse("2026-11-01T10:00:00Z");
    const old = task(5, 3);
    tasks.recordMerge("octo/app", 10, "m10", old, false, false, {
      size: { additions: 999, deletions: 999, files: 9 },
    });

    const now = new Date("2026-11-25T12:00:00Z");
    const week = analytics(db, { days: 7, now });
    expect(week.totals).toMatchObject({ merges: 4, reverts: 1 });
    expect(week.taskCost).toEqual({ average: 4.5, median: 4.5, count: 2, unpriced: 2 });
    expect(week.prSize).toEqual({
      merged: 4,
      unrecorded: 1,
      added: 141,
      deleted: 11,
      average: 152 / 3,
      median: 50,
    });
    expect(week.reviews).toEqual({ merged: 4, firstPass: 50, averageRounds: 1 });
    expect(week.days.find((day) => day.day === "2026-11-20")).toMatchObject({
      added: 40,
      deleted: 10,
      unsized: 0,
    });
    expect(week.days.find((day) => day.day === "2026-11-22")).toMatchObject({
      added: 1,
      deleted: 1,
      unsized: 1,
    });
    expect(week.days.find((day) => day.day === "2026-11-23")).toMatchObject({
      added: 0,
      deleted: 0,
    });

    const lib = analytics(db, { repo: "octo/lib", days: 7, now });
    expect(lib.prSize).toMatchObject({ merged: 0, average: null });
  });

  it("takes the mean of the two middle values as the median of an even number of merged PRs", () => {
    const clock = Date.parse("2026-11-22T10:00:00Z");
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const events = (at: string): ThreadEvents => new ThreadEvents(db, () => new Date(at));
    for (const [issue, cost, additions] of [
      [1, 4, 10],
      [2, 6, 30],
    ] as const) {
      const id = tasks.create({ repo: "octo/app", issueNumber: issue, title: "t" }).id;
      thread(events, "2026-11-21T10:00:00Z", `t${String(issue)}`, {
        taskId: id,
        usage: { costUsd: cost },
      });
      tasks.recordMerge("octo/app", issue, "m", id, false, false, {
        size: { additions, deletions: 0, files: 1 },
      });
    }

    const data = analytics(db, { days: 7, now: new Date("2026-11-25T12:00:00Z") });

    expect(data.taskCost.median).toBe(5);
    expect(data.prSize.median).toBe(20);
  });

  it("gives no reading for spend, cost per task, PR size, or review rounds in an empty period", () => {
    const data = analytics(openStore(":memory:"), {
      days: 7,
      now: new Date("2026-11-25T12:00:00Z"),
    });

    expect(data.usage).toEqual({
      threads: 0,
      unpriced: 0,
      uncounted: 0,
      spend: null,
      tokens: null,
      byModel: [],
    });
    expect(data.taskCost).toEqual({ average: null, median: null, count: 0, unpriced: 0 });
    expect(data.prSize).toEqual({
      merged: 0,
      unrecorded: 0,
      added: 0,
      deleted: 0,
      average: null,
      median: null,
    });
    expect(data.reviews).toEqual({ merged: 0, firstPass: null, averageRounds: null });
    expect(data.days.every((day) => day.added === 0 && day.spend.engineer === 0)).toBe(true);
  });
});
