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
    expect(all.buckets).toHaveLength(7);
    expect(all.buckets[0]?.start).toBe("2026-11-19");
    expect(all.buckets.find((day) => day.start === "2026-11-20")).toMatchObject({
      prs: 1,
      merges: 1,
      cycleHours: 4,
    });
    expect(all.buckets.find((day) => day.start === "2026-11-21")?.cycleHours).toBeNull();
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
      data.buckets.find((counts) => counts.start === at);
    const sums = (data: ReturnType<typeof analytics>) => ({
      prs: data.buckets.reduce((total, counts) => total + counts.prs, 0),
      reviews: data.buckets.reduce((total, counts) => total + counts.reviews, 0),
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

    expect(utc.buckets.map((day) => day.start)).toEqual([
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
    ]);
    expect(utc.totals.escalations).toBe(2);
    expect(utc.buckets.find((day) => day.start === "2026-11-21")?.escalations).toBe(1);
    // 03:00 UTC on the 19th is the evening of the 18th in New York, before the window.
    expect(york.totals.escalations).toBe(1);
    expect(york.buckets.find((day) => day.start === "2026-11-20")?.escalations).toBe(1);
    expect(york.buckets.at(-1)?.start).toBe("2026-11-25");

    // A task done in the margin read before the window counts toward no cycle time.
    clock = Date.parse("2026-11-19T01:00:00Z");
    tasks.update(early, { startedAt: "2026-11-18T20:00:00.000Z" });
    tasks.transition(early, "Done", "checks passed");
    expect(analytics(db, { days: 7, now, zone: "America/New_York" }).cycleHours.count).toBe(0);
    expect(analytics(db, { days: 7, now }).cycleHours.count).toBe(1);
  });

  /** A store with one escalated task at each of the given times, and a clock set to the last. */
  function escalatedAt(times: string[]) {
    let clock = 0;
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    times.forEach((at, index) => {
      clock = Date.parse(at);
      const id = tasks.create({ repo: "octo/app", issueNumber: index + 1, title: at }).id;
      tasks.transition(id, "Escalated", "to the owner");
    });
    return db;
  }

  const counts = (data: ReturnType<typeof analytics>) =>
    data.buckets.map(({ start, partial, escalations }) => ({ start, partial, escalations }));

  it("groups by Monday weeks and calendar months across month and year ends", () => {
    const db = escalatedAt([
      // The day before the period, in its first week: read in the margin, but counted in no bucket.
      "2025-10-16T10:00:00Z",
      "2025-11-30T10:00:00Z", // a Sunday, the last day of November
      "2025-12-31T10:00:00Z",
      "2026-01-01T10:00:00Z",
      "2026-01-05T10:00:00Z", // a Monday
    ]);
    // A Wednesday; 90 days back is Friday, Oct 17.
    const now = new Date("2026-01-14T12:00:00Z");

    const months = analytics(db, { days: 90, bucket: "month", now });
    expect(months.bucket).toBe("month");
    expect(counts(months)).toEqual([
      { start: "2025-10-01", partial: true, escalations: 0 },
      { start: "2025-11-01", partial: false, escalations: 1 },
      { start: "2025-12-01", partial: false, escalations: 1 },
      { start: "2026-01-01", partial: true, escalations: 2 },
    ]);

    const weeks = analytics(db, { days: 90, bucket: "week", now });
    expect(weeks.buckets[0]).toMatchObject({
      start: "2025-10-13",
      partial: true,
      escalations: 0,
    });
    expect(weeks.buckets.at(-1)).toMatchObject({ start: "2026-01-12", partial: true });
    expect(weeks.buckets).toHaveLength(14);
    expect(counts(weeks).slice(6)).toEqual([
      { start: "2025-11-24", partial: false, escalations: 1 },
      { start: "2025-12-01", partial: false, escalations: 0 },
      { start: "2025-12-08", partial: false, escalations: 0 },
      { start: "2025-12-15", partial: false, escalations: 0 },
      { start: "2025-12-22", partial: false, escalations: 0 },
      { start: "2025-12-29", partial: false, escalations: 2 },
      { start: "2026-01-05", partial: false, escalations: 1 },
      { start: "2026-01-12", partial: true, escalations: 0 },
    ]);
    // An empty bucket is still there, with no cycle time.
    expect(weeks.buckets.find((week) => week.start === "2025-12-22")?.cycleHours).toBeNull();
    expect(weeks.totals.escalations).toBe(4);
    // A period that starts on a Monday and ends on a Sunday has no partial week.
    const whole = analytics(db, {
      days: 14,
      bucket: "week",
      now: new Date("2026-01-11T12:00:00Z"),
    });
    expect(counts(whole)).toEqual([
      { start: "2025-12-29", partial: false, escalations: 2 },
      { start: "2026-01-05", partial: false, escalations: 1 },
    ]);
    // Days are never partial.
    expect(analytics(db, { days: 7, now }).buckets.some((day) => day.partial)).toBe(false);
  });

  it("groups by the zone's calendar across daylight saving changes", () => {
    const db = escalatedAt([
      "2026-03-09T03:30:00Z", // Sun Mar 8, 23:30 EDT, the end of a 23-hour day
      "2026-03-09T04:30:00Z", // Mon Mar 9, 00:30 EDT
      "2026-11-01T03:30:00Z", // Sat Oct 31, 23:30 EDT
      "2026-11-01T04:30:00Z", // Sun Nov 1, 00:30 EDT, the start of a 25-hour day
      "2026-11-02T04:30:00Z", // Sun Nov 1, 23:30 EST
      "2026-11-02T05:30:00Z", // Mon Nov 2, 00:30 EST
    ]);
    const now = new Date("2026-11-25T12:00:00Z");
    const zone = "America/New_York";
    const of = (data: ReturnType<typeof analytics>, start: string) =>
      data.buckets.find((counts) => counts.start === start)?.escalations;

    const days = analytics(db, { days: 365, now, zone });
    expect(days.buckets).toHaveLength(365);
    expect(days.buckets[0]?.start).toBe("2025-11-26");
    expect(of(days, "2026-03-08")).toBe(1);
    expect(of(days, "2026-03-09")).toBe(1);
    expect(of(days, "2026-10-31")).toBe(1);
    expect(of(days, "2026-11-01")).toBe(2);
    expect(of(days, "2026-11-02")).toBe(1);

    const weeks = analytics(db, { days: 365, bucket: "week", now, zone });
    expect(of(weeks, "2026-03-02")).toBe(1);
    expect(of(weeks, "2026-03-09")).toBe(1);
    expect(of(weeks, "2026-10-26")).toBe(3);
    expect(of(weeks, "2026-11-02")).toBe(1);

    const months = analytics(db, { days: 365, bucket: "month", now, zone });
    expect(months.buckets.map((month) => month.start)).toEqual([
      "2025-11-01",
      "2025-12-01",
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
      "2026-06-01",
      "2026-07-01",
      "2026-08-01",
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
    ]);
    expect(of(months, "2026-03-01")).toBe(2);
    expect(of(months, "2026-10-01")).toBe(1);
    expect(of(months, "2026-11-01")).toBe(3);
    expect(months.buckets[0]?.partial).toBe(true);
    expect(months.buckets.at(-1)?.partial).toBe(true);
  });

  it("takes each bucket's median cycle time from its tasks, not from the daily medians", () => {
    let clock = 0;
    const db = openStore(":memory:");
    const tasks = new TaskStore(db, () => new Date(clock));
    const finish = (doneAt: string, hours: number): void => {
      clock = Date.parse(doneAt) - hours * 3_600_000;
      const id = tasks.create({ repo: "octo/app", issueNumber: clock, title: doneAt }).id;
      tasks.update(id, { startedAt: new Date(clock).toISOString() });
      tasks.transition(id, "Escalated", "to the owner");
      clock = Date.parse(doneAt);
      tasks.transition(id, "Done", "checks passed");
    };
    // Monday: one task of 10 hours. Tuesday: three of 1, 2, and 3 hours.
    finish("2026-11-16T20:00:00Z", 10);
    finish("2026-11-17T20:00:00Z", 1);
    finish("2026-11-17T20:00:00Z", 2);
    finish("2026-11-17T20:00:00Z", 3);
    const now = new Date("2026-11-25T12:00:00Z");

    const days = analytics(db, { days: 30, now });
    expect(days.buckets.find((day) => day.start === "2026-11-16")?.cycleHours).toBe(10);
    expect(days.buckets.find((day) => day.start === "2026-11-17")?.cycleHours).toBe(2);
    // The daily medians average 6; the week's four tasks have a median of 2.
    const weeks = analytics(db, { days: 30, bucket: "week", now });
    expect(weeks.buckets.find((week) => week.start === "2026-11-16")?.cycleHours).toBe(2);
    expect(weeks.cycleHours).toEqual({ median: 2, p90: 10, count: 4 });
  });

  it("covers all time from the first recorded day", () => {
    const now = new Date("2026-11-25T12:00:00Z");
    expect(counts(analytics(openStore(":memory:"), { days: "all", bucket: "month", now }))).toEqual(
      [{ start: "2026-11-01", partial: true, escalations: 0 }],
    );

    const db = escalatedAt(["2024-02-10T10:00:00Z", "2026-11-03T10:00:00Z"]);
    const months = analytics(db, { days: "all", bucket: "month", now });
    expect(months.buckets).toHaveLength(34);
    expect(months.buckets[0]).toMatchObject({ start: "2024-02-01", partial: true, escalations: 1 });
    expect(months.buckets[1]).toMatchObject({ start: "2024-03-01", partial: false });
    expect(months.totals.escalations).toBe(2);
    const days = analytics(db, { days: "all", now });
    expect(days.buckets[0]?.start).toBe("2024-02-10");
    expect(days.buckets.at(-1)?.start).toBe("2026-11-25");
  });
});
