import { describe, expect, it, vi } from "vitest";
import { makeSchedule, nextRun as reportNextRun } from "../src/factory/reports.js";
import {
  canonicalZone,
  countdown,
  fromWall,
  wallClock,
  zoneDayStarts,
  zoneLabel,
  zoneOffsetMs,
} from "../src/time.js";
import { nextRun as cronNextRun, parseCron } from "../src/web/schedule-time.js";

describe("chart labels in a zone", () => {
  it("writes a time as the zone's clock shows it, with or without the time of day", () => {
    const at = Date.parse("2026-11-25T03:05:00Z");

    expect(zoneLabel(at, "UTC")).toBe("Nov 25 03:05");
    expect(zoneLabel(at, "America/New_York")).toBe("Nov 24 22:05");
    expect(zoneLabel(at, "America/New_York", true)).toBe("Nov 24");
  });

  it("names the zone on a time in the hour repeated when daylight saving ends, and only there", () => {
    const at = (iso: string): string => zoneLabel(Date.parse(iso), "America/New_York");

    expect(at("2026-11-01T05:00:00Z")).toBe("Nov 1 01:00 EDT");
    expect(at("2026-11-01T05:30:00Z")).toBe("Nov 1 01:30 EDT");
    expect(at("2026-11-01T06:00:00Z")).toBe("Nov 1 01:00 EST");
    expect(at("2026-11-01T06:59:00Z")).toBe("Nov 1 01:59 EST");
    expect(at("2026-11-01T04:59:00Z")).toBe("Nov 1 00:59");
    expect(at("2026-11-01T07:00:00Z")).toBe("Nov 1 02:00");
    expect(at("2026-03-08T07:00:00Z")).toBe("Mar 8 03:00");
    expect(zoneLabel(Date.parse("2026-11-01T05:00:00Z"), "America/New_York", true)).toBe("Nov 1");
  });

  it("measures a zone's offset from UTC, through a DST change", () => {
    expect(zoneOffsetMs(Date.parse("2026-07-01T12:00:00Z"), "America/New_York")).toBe(
      -4 * 3_600_000,
    );
    expect(zoneOffsetMs(Date.parse("2026-12-01T12:00:00Z"), "America/New_York")).toBe(
      -5 * 3_600_000,
    );
    expect(zoneOffsetMs(Date.parse("2026-12-01T12:00:00Z"), "Asia/Kolkata")).toBe(5.5 * 3_600_000);
  });

  it("starts each day at midnight in the zone, through 23- and 25-hour days", () => {
    const iso = (starts: number[]): string[] => starts.map((ms) => new Date(ms).toISOString());

    expect(
      iso(
        zoneDayStarts(
          Date.parse("2026-03-07T12:00:00Z"),
          Date.parse("2026-03-09T12:00:00Z"),
          "America/New_York",
        ),
      ),
    ).toEqual([
      "2026-03-07T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
      "2026-03-10T04:00:00.000Z",
    ]);
    expect(
      iso(
        zoneDayStarts(
          Date.parse("2026-11-01T12:00:00Z"),
          Date.parse("2026-11-02T12:00:00Z"),
          "America/New_York",
        ),
      ),
    ).toEqual(["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-11-03T05:00:00.000Z"]);
  });
});

describe("countdown", () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it("shows minutes under an hour", () => {
    expect(countdown(42 * MINUTE)).toBe("42m");
    expect(countdown(59 * MINUTE + 59_999)).toBe("59m");
  });

  it("shows hours and minutes under a day", () => {
    expect(countdown(2 * HOUR + 14 * MINUTE + 30_000)).toBe("2h 14m");
    expect(countdown(23 * HOUR + 59 * MINUTE)).toBe("23h 59m");
  });

  it("shows days and hours from a day on", () => {
    expect(countdown(DAY + 7 * HOUR + 59 * MINUTE)).toBe("1d 7h");
    expect(countdown(6 * DAY + 23 * HOUR)).toBe("6d 23h");
  });

  it("leaves out a zero last part on a boundary", () => {
    expect(countdown(MINUTE)).toBe("1m");
    expect(countdown(HOUR)).toBe("1h");
    expect(countdown(DAY)).toBe("1d");
    expect(countdown(2 * DAY + 30 * MINUTE)).toBe("2d");
  });

  it("shows less than a minute, never a negative time, for a time under a minute away or passed", () => {
    expect(countdown(59_999)).toBe("<1m");
    expect(countdown(0)).toBe("<1m");
    expect(countdown(-3 * HOUR)).toBe("<1m");
  });
});

describe("fromWall", () => {
  it("reads a skipped time with the offset from before the skip, and a repeated one at its first pass", () => {
    expect(fromWall(Date.UTC(2026, 2, 8, 2, 30), "America/New_York")).toBe(
      Date.parse("2026-03-08T07:30:00Z"),
    );
    expect(fromWall(Date.UTC(2026, 9, 25, 2, 30), "Europe/Berlin")).toBe(
      Date.parse("2026-10-25T00:30:00Z"),
    );
    expect(fromWall(Date.UTC(2026, 10, 1, 1, 30), "America/New_York")).toBe(
      Date.parse("2026-11-01T05:30:00Z"),
    );
  });

  it("runs a report and a cron job set for the same wall time at the same instant", () => {
    const zone = "America/New_York";
    const cases = [
      ["02:30", "30 2 * * *", "2026-03-08T05:00:00Z", "2026-03-08T07:30:00.000Z"],
      ["01:30", "30 1 * * *", "2026-11-01T04:00:00Z", "2026-11-01T05:30:00.000Z"],
    ] as const;
    for (const [time, schedule, now, expected] of cases) {
      const report = reportNextRun(makeSchedule({ time, timeZone: zone }), Date.parse(now));
      const cron = parseCron(schedule);
      if (cron === undefined) throw new Error(`unreadable: ${schedule}`);
      const job = cronNextRun(cron, zone, Date.parse(now));
      expect(new Date(report).toISOString()).toBe(expected);
      expect(job).toBe(report);
    }
  });
});

describe("day starts where the clock skips midnight", () => {
  it("starts the day when its clock first reads it, not an hour before midnight", () => {
    expect(
      zoneDayStarts(
        Date.parse("2026-09-05T12:00:00Z"),
        Date.parse("2026-09-06T12:00:00Z"),
        "America/Santiago",
      ).map((ms) => new Date(ms).toISOString()),
    ).toEqual(["2026-09-05T04:00:00.000Z", "2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"]);
  });
});

describe("wallClock", () => {
  it("reads the zone's clock to the second as if it were UTC", () => {
    expect(wallClock(Date.parse("2026-11-29T12:00:30.500Z"), "Asia/Kolkata")).toBe(
      Date.parse("2026-11-29T17:30:30Z"),
    );
  });
});

describe("canonicalZone", () => {
  it("gives a zone as Intl names it, and refuses one it does not know", () => {
    expect(canonicalZone("utc")).toBe("UTC");
    expect(() => canonicalZone("Mars/Olympus")).toThrow(RangeError);
  });
});

describe("zone formatters", () => {
  it("builds one formatter per zone however many runs a report schedule computes", () => {
    const built = vi.spyOn(Intl, "DateTimeFormat");
    const schedule = makeSchedule({ time: "02:30", timeZone: "Pacific/Chatham" });
    built.mockClear();
    for (let day = 1; day <= 5; day += 1) {
      reportNextRun(schedule, Date.UTC(2026, 8, day));
    }
    expect(built.mock.calls.length).toBeLessThanOrEqual(1);
    built.mockRestore();
  });
});
