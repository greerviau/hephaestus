import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { SCHEDULE_WORDS_SCRIPT, describeCron } from "../../src/web/schedule-words.js";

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

describe("the schedule words script", () => {
  interface Answer {
    ok: boolean;
    text: () => Promise<string>;
  }

  /** The script on a page with one schedule field, with timers and requests the test drives. */
  function page() {
    const words = { innerHTML: "Mondays at 03:00" };
    const input = {
      value: "0 3 * * 1",
      getAttribute: (name: string) => (name === "data-schedule-words" ? "schedule-words" : null),
    };
    const form = {
      querySelectorAll: (selector: string) => (selector === "[data-schedule-words]" ? [input] : []),
    };
    const handlers = new Map<string, (event: { target: unknown }) => void>();
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const asked: { url: string; answer: (answer: Answer | Error) => void }[] = [];
    runInNewContext(SCHEDULE_WORDS_SCRIPT, {
      document: {
        addEventListener: (type: string, handler: (event: { target: unknown }) => void) => {
          handlers.set(type, handler);
        },
        getElementById: (id: string) => (id === "schedule-words" ? words : null),
      },
      setTimeout: (run: () => void) => {
        nextTimer += 1;
        timers.set(nextTimer, run);
        return nextTimer;
      },
      clearTimeout: (id: number) => timers.delete(id),
      encodeURIComponent,
      fetch: (url: string) =>
        new Promise<Answer>((resolve, reject) => {
          asked.push({
            url,
            answer: (answer) => {
              if (answer instanceof Error) reject(answer);
              else resolve(answer);
            },
          });
        }),
    });
    return {
      words,
      asked,
      type(value: string) {
        input.value = value;
        handlers.get("input")?.({ target: input });
      },
      /** Discard: the reset event comes first, then the browser puts the saved value back. */
      reset(saved: string) {
        handlers.get("reset")?.({ target: form });
        input.value = saved;
      },
      pause() {
        const pending = [...timers.values()];
        timers.clear();
        for (const run of pending) run();
      },
    };
  }

  const reply = (html: string, ok = true): Answer => ({ ok, text: () => Promise.resolve(html) });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("asks for the words once the owner pauses, and shows them", async () => {
    const p = page();
    p.type("0 4 1");
    p.type("0 4 1 * *");
    expect(p.asked).toHaveLength(0);
    p.pause();
    expect(p.asked.map((each) => each.url)).toEqual(["/schedule-words?cron=0%204%201%20*%20*"]);
    p.asked[0]?.answer(reply("1st of each month at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe("1st of each month at 04:00");
  });

  it("drops an answer that arrives after a later keystroke, before that keystroke's request goes", async () => {
    const p = page();
    p.type("0 4 1 * *");
    p.pause();
    p.type("0 9 * * FUN");
    p.asked[0]?.answer(reply("1st of each month at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("shows the restored schedule's words when the form is reset after an answer came", async () => {
    const p = page();
    p.type("30 9 * * 1-5");
    p.pause();
    p.asked[0]?.answer(reply("Weekdays at 09:30"));
    await settle();
    expect(p.words.innerHTML).toBe("Weekdays at 09:30");

    p.reset("0 3 * * 1");
    p.pause();
    expect(p.asked.map((each) => each.url)).toEqual([
      "/schedule-words?cron=30%209%20*%20*%201-5",
      "/schedule-words?cron=0%203%20*%20*%201",
    ]);
    p.asked[1]?.answer(reply("Mondays at 03:00"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("drops an answer still on its way when the form is reset", async () => {
    const p = page();
    p.type("30 9 * * 1-5");
    p.pause();
    p.reset("0 3 * * 1");
    p.asked[0]?.answer(reply("Weekdays at 09:30"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");

    p.pause();
    expect(p.asked[1]?.url).toBe("/schedule-words?cron=0%203%20*%20*%201");
    p.asked[1]?.answer(reply("Mondays at 03:00"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("drops an answer a later keystroke overtook, and keeps the words when a request fails", async () => {
    const p = page();
    p.type("0 4 1 * *");
    p.pause();
    p.type("0 9 * * FUN");
    p.pause();
    p.asked[1]?.answer(reply('<span class="err">Not a cron schedule</span>'));
    await settle();
    p.asked[0]?.answer(reply("1st of each month at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe('<span class="err">Not a cron schedule</span>');

    p.type("0 5 * * *");
    p.pause();
    p.asked[2]?.answer(reply("", false));
    p.type("0 6 * * *");
    p.pause();
    p.asked[3]?.answer(new Error("offline"));
    await settle();
    expect(p.words.innerHTML).toBe('<span class="err">Not a cron schedule</span>');
  });
});
