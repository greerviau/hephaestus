import { describe, expect, it } from "vitest";
import { keepsUtc, nextRun, parseCron, runAt } from "../../src/web/schedule-time.js";

/** The next run of `schedule` after `now`, as an ISO string. */
function next(schedule: string, timeZone: string, now: string): string | undefined {
  const cron = parseCron(schedule);
  if (cron === undefined) throw new Error(`unreadable: ${schedule}`);
  const at = nextRun(cron, timeZone, Date.parse(now));
  return at === undefined ? undefined : new Date(at).toISOString();
}

describe("parseCron", () => {
  it.each([
    "every 2h",
    "0 9 * * FUN",
    "@often",
    "60 * * * *",
    "* 24 * * *",
    "*/0 * * * *",
    "0 9 * *",
    "0 0 0 * *",
    "1-70 * * * *",
    "0 0 * * 6#6",
    "0 0 * * mon#2,fri",
    "constructor",
    "__proto__",
    "toString",
  ])("cannot read %s, as croniter cannot", (schedule) => {
    expect(parseCron(schedule)).toBeUndefined();
  });
});

// Each run below is what croniter 6.0.0, which Hermes uses, gives for the same schedule and time.
describe("cron fields as croniter reads them", () => {
  it.each([
    [
      "lists, ranges, and steps",
      "*/20 9-11,14 * * 1-5",
      "2026-11-28T12:00:00Z",
      "2026-11-30T09:00:00.000Z",
    ],
    [
      "names in any case",
      "0 9 * jan,Mar-may mon-FRI",
      "2026-11-28T12:00:00Z",
      "2027-01-01T09:00:00.000Z",
    ],
    ["Sunday as 7", "0 0 * * 7", "2026-11-24T12:00:00Z", "2026-11-29T00:00:00.000Z"],
    [
      "a list with * as every day, so the weekday alone decides",
      "0 0 *,1 * 1",
      "2026-11-24T12:00:00Z",
      "2026-11-30T00:00:00.000Z",
    ],
    [
      "a weekday step from 7 as from Sunday",
      "0 0 * * 7/2",
      "2026-11-24T12:00:00Z",
      "2026-11-26T00:00:00.000Z",
    ],
    [
      "a range that wraps past the field's end",
      "50 22-2 * * *",
      "2026-11-24T23:55:00Z",
      "2026-11-25T00:50:00.000Z",
    ],
    [
      "a weekday range that wraps past Saturday",
      "0 0 * * fri-mon",
      "2026-11-24T12:00:00Z",
      "2026-11-27T00:00:00.000Z",
    ],
    [
      "a range that starts where it ends as the whole field",
      "0 0 5-5 * *",
      "2026-11-24T12:00:00Z",
      "2026-11-25T00:00:00.000Z",
    ],
    [
      "L as the last day of the month",
      "0 0 L * *",
      "2026-02-10T12:00:00Z",
      "2026-02-28T00:00:00.000Z",
    ],
    ["a range up to L", "0 0 25-L/2 * *", "2026-02-26T12:00:00Z", "2026-02-27T00:00:00.000Z"],
    ["an nth weekday", "0 0 * * mon#2", "2026-11-24T12:00:00Z", "2026-12-14T00:00:00.000Z"],
    [
      "the last of a weekday in the month",
      "0 0 * * L5",
      "2026-11-24T12:00:00Z",
      "2026-11-27T00:00:00.000Z",
    ],
    [
      "a day the month lacks spilling past the next first",
      "0 0 1,30 * *",
      "2026-02-26T12:00:00Z",
      "2026-03-30T00:00:00.000Z",
    ],
  ])("reads %s: %s", (_what, schedule, now, run) => {
    expect(next(schedule, "UTC", now)).toBe(run);
  });

  it.each([
    ["@yearly", "2027-01-01T00:00:00.000Z"],
    ["@annually", "2027-01-01T00:00:00.000Z"],
    ["@monthly", "2026-12-01T00:00:00.000Z"],
    ["@weekly", "2026-12-06T00:00:00.000Z"],
    ["@daily", "2026-11-30T00:00:00.000Z"],
    ["@midnight", "2026-11-30T00:00:00.000Z"],
    ["@hourly", "2026-11-29T13:00:00.000Z"],
  ])("reads %s", (schedule, run) => {
    expect(next(schedule, "UTC", "2026-11-29T12:00:00Z")).toBe(run);
  });

  it("finds no run for a date that never comes", () => {
    const cron = parseCron("0 0 31 2 *");
    expect(
      cron === undefined ? "unread" : nextRun(cron, "UTC", Date.parse("2026-11-24T12:00:00Z")),
    ).toBeUndefined();
  });
});

describe("nextRun", () => {
  it("runs later the same day when the time is still ahead", () => {
    expect(next("0 18 * * *", "UTC", "2026-11-29T12:00:00Z")).toBe("2026-11-29T18:00:00.000Z");
  });

  it("finds a weekday run in a zone behind UTC", () => {
    expect(next("*/20 9-11 * * 1-5", "America/New_York", "2026-11-28T12:00:00Z")).toBe(
      "2026-11-30T14:00:00.000Z",
    );
  });

  it("runs on either day field when both are restricted", () => {
    // Sunday Nov 29: the next Monday is Nov 30, before the 1st of December.
    expect(next("0 0 1 * 1", "UTC", "2026-11-29T12:00:00Z")).toBe("2026-11-30T00:00:00.000Z");
  });

  it("finds a run years ahead", () => {
    expect(next("0 0 29 2 *", "UTC", "2026-11-29T12:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
  });

  // Each expectation below is what croniter 6.0.0, which Hermes uses, returns for the same input.
  it("runs a time the clocks skip at the offset from before the skip", () => {
    expect(next("30 2 * * *", "America/New_York", "2026-03-08T05:00:00Z")).toBe(
      "2026-03-08T07:30:00.000Z",
    );
  });

  it("runs a repeated time only the first time the clock reads it", () => {
    // After the first 01:30 EDT, croniter skips the second and moves the next day's 01:30 EST an hour on.
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:00:00Z")).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:31:00Z")).toBe(
      "2026-11-02T07:30:00.000Z",
    );
    expect(next("30 2 * * *", "America/New_York", "2026-11-01T05:31:00Z")).toBe(
      "2026-11-01T07:30:00.000Z",
    );
  });

  it("gives a time already past while the clock repeats an hour, as croniter does", () => {
    // 01:31 on the second pass: croniter reads the next 01:45 as the first pass.
    expect(next("45 1 * * *", "America/New_York", "2026-11-01T06:31:00Z")).toBe(
      "2026-11-01T05:45:00.000Z",
    );
  });

  it("moves a run on a later day by the change of offset since now, as croniter does", () => {
    // Saturday 22:00 EST: the clocks gain an hour before Monday, so croniter moves 09:00 back to 08:00 EDT.
    expect(next("0 9 * * MON", "America/New_York", "2026-03-08T03:00:00Z")).toBe(
      "2026-03-09T12:00:00.000Z",
    );
    // 02:31 CEST on the first pass: the next 02:30 CET moves to 03:30 CET.
    expect(next("30 2 * * *", "Europe/Berlin", "2026-10-25T00:31:00Z")).toBe(
      "2026-10-26T02:30:00.000Z",
    );
  });

  it("runs on either day field when one is a range or step that covers every day", () => {
    // Tuesday Nov 24: 1-31 is set, not *, so it ORs with Monday and runs the next day.
    expect(next("0 0 1-31 * 1", "UTC", "2026-11-24T12:00:00Z")).toBe("2026-11-25T00:00:00.000Z");
  });

  it("finds an every-minute run within a minute", () => {
    expect(next("* * * * *", "Asia/Kolkata", "2026-11-29T12:00:30Z")).toBe(
      "2026-11-29T12:01:00.000Z",
    );
  });
});

describe("runAt", () => {
  it("reads a skipped time with the offset from before the skip, and a repeated one at its first pass", () => {
    expect(runAt(Date.UTC(2026, 2, 8, 2, 30), "America/New_York")).toBe(
      Date.parse("2026-03-08T07:30:00Z"),
    );
    expect(runAt(Date.UTC(2026, 9, 25, 2, 30), "Europe/Berlin")).toBe(
      Date.parse("2026-10-25T00:30:00Z"),
    );
  });
});

describe("keepsUtc", () => {
  it.each([
    ["UTC", true],
    ["Etc/UTC", true],
    ["Europe/London", false],
    ["Asia/Kolkata", false],
  ])("%s: %s", (zone, keeps) => {
    expect(keepsUtc(zone, Date.parse("2026-11-29T12:00:00Z"))).toBe(keeps);
  });
});
