import { describe, expect, it } from "vitest";
import { describeCron } from "../../src/web/schedule-words.js";

describe("describeCron", () => {
  const NOW = Date.parse("2026-12-04T12:00:00Z");

  it.each([
    ["0 3 * * *", "Every day at 03:00"],
    ["@daily", "Every day at 00:00"],
    ["0 3 * * 1", "Mondays at 03:00"],
    ["0 3 * * 7", "Sundays at 03:00"],
    ["0 3 * * 0", "Sundays at 03:00"],
    ["0 3 * * 1,4", "Mondays and Thursdays at 03:00"],
    ["0 3 * * sun,mon,sat", "Mondays, Saturdays, and Sundays at 03:00"],
    ["30 9 * * 1-5", "Weekdays at 09:30"],
    ["30 9 * * mon-fri", "Weekdays at 09:30"],
    ["0 4 1 * *", "1st of each month at 04:00"],
    ["0 4 2 * *", "2nd of each month at 04:00"],
    ["0 4 3 * *", "3rd of each month at 04:00"],
    ["0 4 11 * *", "11th of each month at 04:00"],
    ["0 4 12 * *", "12th of each month at 04:00"],
    ["0 4 13 * *", "13th of each month at 04:00"],
    ["0 4 21 * *", "21st of each month at 04:00"],
    ["0 4 22 * *", "22nd of each month at 04:00"],
    ["0 4 1,15 * *", "1st and 15th of each month at 04:00"],
    ["0 */6 * * *", "Every 6 hours, at minute 0"],
    ["15 */2 * * *", "Every 2 hours, at minute 15"],
    ["0 * * * *", "Every hour, at minute 0"],
  ])("puts %s into words", (schedule, words) => {
    expect(describeCron(schedule, "UTC", NOW)).toEqual({ words });
  });

  it.each([
    ["0 4 1-7 * 1", "2026-12-05T04:00:00.000Z"],
    ["0 */5 * * *", "2026-12-04T15:00:00.000Z"],
    ["0 3 * 1 *", "2027-01-01T03:00:00.000Z"],
    ["0 3 L * *", "2026-12-31T03:00:00.000Z"],
    ["0 3 * * mon#2", "2026-12-14T03:00:00.000Z"],
    ["*/15 * * * *", "2026-12-04T12:15:00.000Z"],
    ["0 9,17 * * *", "2026-12-04T17:00:00.000Z"],
  ])(
    "gives %s, a shape it has no words for, as a custom schedule with its next run",
    (schedule, next) => {
      expect(describeCron(schedule, "UTC", NOW)).toEqual({
        custom: schedule,
        next: Date.parse(next),
      });
    },
  );

  it("reads the next run of a custom schedule in the given zone", () => {
    expect(describeCron("0 4 1-7 * 1", "America/New_York", NOW)).toEqual({
      custom: "0 4 1-7 * 1",
      next: Date.parse("2026-12-05T09:00:00.000Z"),
    });
  });

  it.each(["", "every 2h", "0 9 * * FUN", "60 * * * *", "0 9 * *"])(
    "gives no words for %j, which is not a cron schedule",
    (schedule) => {
      expect(describeCron(schedule, "UTC", NOW)).toBeUndefined();
    },
  );
});
