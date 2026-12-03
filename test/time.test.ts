import { describe, expect, it } from "vitest";
import { zoneLabel, zoneOffsetMs } from "../src/time.js";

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
});
