import { describe, expect, it } from "vitest";
import { analytics } from "../../src/factory/analytics.js";
import { TaskStore } from "../../src/factory/tasks.js";
import { openStore } from "../../src/store.js";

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
});
