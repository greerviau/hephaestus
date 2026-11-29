import { describe, expect, it } from "vitest";
import { instantsAt, keepsUtc, nextRun, parseCron } from "../../src/web/schedule-time.js";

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
    "5-1 * * * *",
    "*/0 * * * *",
    "0 9 * *",
  ])("cannot read %s", (schedule) => {
    expect(parseCron(schedule)).toBeUndefined();
  });

  it("reads lists, ranges, and steps", () => {
    const cron = parseCron("*/20 9-11,14 * * 1-5");
    expect(cron?.minutes).toEqual([0, 20, 40]);
    expect(cron?.hours).toEqual([9, 10, 11, 14]);
    expect([...(cron?.weekdays ?? [])]).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads month and weekday names in any case, alone and in ranges", () => {
    const cron = parseCron("0 9 * jan,Mar-may mon-FRI");
    expect([...(cron?.months ?? [])]).toEqual([1, 3, 4, 5]);
    expect([...(cron?.weekdays ?? [])]).toEqual([1, 2, 3, 4, 5]);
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

  it("counts Sunday as 0 and as 7", () => {
    expect([...(parseCron("0 0 * * 7")?.weekdays ?? [])]).toEqual([0]);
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

  it("takes the earliest of a repeated hour, then the later one once it passed", () => {
    expect(next("30 2 * * *", "Europe/Berlin", "2026-10-24T22:00:00Z")).toBe(
      "2026-10-25T00:30:00.000Z",
    );
    expect(next("30 2 * * *", "Europe/Berlin", "2026-10-25T00:31:00Z")).toBe(
      "2026-10-25T01:30:00.000Z",
    );
  });

  it("finds an every-minute run within a minute", () => {
    expect(next("* * * * *", "Asia/Kolkata", "2026-11-29T12:00:30Z")).toBe(
      "2026-11-29T12:01:00.000Z",
    );
  });
});

describe("instantsAt", () => {
  it("gives none in a gap and two in a repeated hour", () => {
    expect(instantsAt(Date.UTC(2026, 2, 8, 2, 30), "America/New_York")).toEqual([]);
    expect(instantsAt(Date.UTC(2026, 9, 25, 2, 30), "Europe/Berlin")).toEqual([
      Date.parse("2026-10-25T00:30:00Z"),
      Date.parse("2026-10-25T01:30:00Z"),
    ]);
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
