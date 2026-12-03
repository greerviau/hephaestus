import { describe, expect, it } from "vitest";
import { zoneLabel, zoneOffsetMs } from "../src/time.js";

describe("chart labels in a zone", () => {
  it("writes a time as the zone's clock shows it, with or without the time of day", () => {
    const at = Date.parse("2026-11-25T03:05:00Z");

    expect(zoneLabel(at, "UTC")).toBe("Nov 25 03:05");
    expect(zoneLabel(at, "America/New_York")).toBe("Nov 24 22:05");
    expect(zoneLabel(at, "America/New_York", true)).toBe("Nov 24");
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
