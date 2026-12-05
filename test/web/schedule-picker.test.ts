import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { nextRun, parseCron } from "../../src/web/schedule-time.js";
import {
  SCHEDULE_PICKER_SCRIPT,
  cronFields,
  cronPicker,
  fieldsCron,
  schedulePicker,
} from "../../src/web/schedule-picker.js";

const NOW = Date.parse("2026-12-04T12:00:00Z");

describe("cronFields", () => {
  it.each([
    ["0 3 * * 1", { days: ["mon"], time: "03:00", cron: "" }],
    ["30 9 * * 1,4", { days: ["mon", "thu"], time: "09:30", cron: "" }],
    ["5 17 * * 0,6", { days: ["sun", "sat"], time: "17:05", cron: "" }],
    [
      "0 3 * * *",
      { days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], time: "03:00", cron: "" },
    ],
  ])("shows %s, which the picker can express, as its days and time", (schedule, fields) => {
    expect(cronFields(schedule)).toEqual(fields);
    expect(fieldsCron(cronFields(schedule))).toBe(schedule);
  });

  it.each([
    "*/15 * * * *",
    "0 0 1 * *",
    "0 9,17 * * *",
    "0 3 * 1 *",
    "0 3 * * mon#2",
    "0 3 * * MON",
    "0 3 * * 4,1",
    "0 3 * * 1-5",
    "00 03 * * 1",
    "0 3 * * 0,1,2,3,4,5,6",
    "0 3 * * 7",
    "0 3 1 * 1",
    "0 3 * 2 1",
    "0 * * * 1",
    "* 3 * * 1",
    "0 3 * * 5L",
    "@daily",
  ])("keeps %s, which the picker would write another way, in the Advanced cron", (schedule) => {
    expect(cronFields(schedule)).toEqual({ days: [], time: "", cron: schedule });
    expect(fieldsCron(cronFields(schedule))).toBe(schedule);
  });
});

describe("fieldsCron", () => {
  it.each([
    [["mon"], "03:00", "0 3 * * 1"],
    [["thu", "mon"], "9:05", "5 9 * * 1,4"],
    [["sun", "mon", "tue", "wed", "thu", "fri", "sat"], "23:59", "59 23 * * *"],
    [[], "06:30", "30 6 * * *"],
  ])("writes days %j at %s as %s, a cron that runs on them", (days, time, schedule) => {
    const cron = fieldsCron({ days, time, cron: "" });
    expect(cron).toBe(schedule);
    const parsed = parseCron(cron ?? "");
    expect(parsed).toBeDefined();
    if (parsed === undefined) return;
    const next = new Date(nextRun(parsed, "UTC", NOW) ?? 0);
    const [hour, minute] = time.split(":").map(Number);
    expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([hour, minute]);
    const picked = days.length === 0 ? ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] : days;
    expect(picked).toContain(["sun", "mon", "tue", "wed", "thu", "fri", "sat"][next.getUTCDay()]);
  });

  it("takes the Advanced cron over the days and time when it is filled", () => {
    expect(fieldsCron({ days: ["mon"], time: "03:00", cron: " */15 * * * * " })).toBe(
      "*/15 * * * *",
    );
  });

  it.each(["", "25:00", "noon"])("gives no cron for the time %j", (time) => {
    expect(fieldsCron({ days: ["mon"], time, cron: "" })).toBeUndefined();
  });
});

describe("the picker's HTML", () => {
  it("ticks the picked days and fills the time", () => {
    const html = schedulePicker(
      { days: ["mon", "fri"], time: "09:00" },
      { placeholder: "09:00", timeHint: "HH:MM." },
    );
    expect(html).toContain('<input type="checkbox" name="days" value="mon" checked>Mon</label>');
    expect(html).toContain('<input type="checkbox" name="days" value="tue">Tue</label>');
    expect(html).toContain('<span class="hint">None ticked runs it every day.</span>');
    expect(html).toContain(
      '<input type="text" id="time" name="time" value="09:00" placeholder="09:00" required aria-describedby="time-hint">',
    );
  });

  it("opens Advanced with the cron and its words for a schedule the picker cannot show", () => {
    const html = cronPicker(cronFields("0 0 1 * *"), {
      placeholder: "0 3 * * 1",
      timeZone: "UTC",
      now: NOW,
    });
    expect(html).toContain('<details class="fold" open><summary>Advanced: cron</summary>');
    expect(html).toContain(
      '<input type="text" id="cron" name="cron" value="0 0 1 * *" placeholder="0 3 * * 1" maxlength="100" autocomplete="off" aria-describedby="cron-hint">',
    );
    // The time stays optional, or the browser would refuse a save that uses only the cron.
    expect(html).toContain(
      '<input type="text" id="time" name="time" value="" placeholder="03:00" aria-describedby="time-hint">',
    );
    expect(html).toContain('id="schedule-words" aria-live="polite">1st of each month at 00:00');
  });

  it("keeps Advanced shut and empty for a schedule the picker shows, and words an unreadable time", () => {
    const shown = cronPicker(cronFields("0 3 * * 1"), {
      placeholder: "0 3 * * 1",
      timeZone: "UTC",
      now: NOW,
    });
    expect(shown).toContain('<details class="fold"><summary>Advanced: cron</summary>');
    expect(shown).toContain('name="cron" value=""');
    expect(shown).toContain('aria-live="polite">Mondays at 03:00</span>');
    const bad = cronPicker(
      { days: [], time: "25:00", cron: "" },
      { placeholder: "0 3 * * 1", timeZone: "UTC", now: NOW },
    );
    expect(bad).toContain(
      '<span class="err">Give the time of day as HH:MM on a 24-hour clock, such as 03:00.</span>',
    );
  });
});

describe("the schedule picker script", () => {
  interface Answer {
    ok: boolean;
    text: () => Promise<string>;
  }

  interface Control {
    name: string;
    type: string;
    value: string;
    checked: boolean;
    closest: (selector: string) => unknown;
  }

  /** The script on a page with one picker, with timers and requests the test drives. */
  function page() {
    const words = { innerHTML: "Mondays at 03:00" };
    const picker = {
      getAttribute: (name: string) => (name === "data-schedule-words" ? "schedule-words" : null),
      querySelectorAll: (selector: string) => (selector === "input[name]" ? controls : []),
    };
    const control = (name: string, type: string, value: string, checked = false): Control => ({
      name,
      type,
      value,
      checked,
      closest: (selector: string) => (selector === "[data-schedule-words]" ? picker : null),
    });
    const controls = [
      control("days", "checkbox", "mon", true),
      control("days", "checkbox", "tue"),
      control("time", "text", "03:00"),
      control("cron", "text", ""),
    ];
    const [mon, tue, time, cron] = controls as [Control, Control, Control, Control];
    const form = {
      querySelectorAll: (selector: string) =>
        selector === "[data-schedule-words]" ? [picker] : [],
    };
    const handlers = new Map<string, (event: { target: unknown }) => void>();
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const asked: { url: string; answer: (answer: Answer | Error) => void }[] = [];
    runInNewContext(SCHEDULE_PICKER_SCRIPT, {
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
    const change = (target: Control) => handlers.get("input")?.({ target });
    return {
      words,
      asked,
      time(value: string) {
        time.value = value;
        change(time);
      },
      cron(value: string) {
        cron.value = value;
        change(cron);
      },
      tick(day: "mon" | "tue", checked: boolean) {
        const box = day === "mon" ? mon : tue;
        box.checked = checked;
        change(box);
      },
      /** Discard: the reset event comes first, then the browser puts the saved controls back. */
      reset() {
        handlers.get("reset")?.({ target: form });
        mon.checked = true;
        tue.checked = false;
        time.value = "03:00";
        cron.value = "";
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

  it("asks for the words of the ticked days and time once the owner pauses, and shows them", async () => {
    const p = page();
    p.tick("tue", true);
    p.time("04:3");
    p.time("04:30");
    expect(p.asked).toHaveLength(0);
    p.pause();
    expect(p.asked.map((each) => each.url)).toEqual([
      "/schedule-words?days=mon&days=tue&time=04%3A30&cron=",
    ]);
    p.asked[0]?.answer(reply("Mondays and Tuesdays at 04:30"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays and Tuesdays at 04:30");
  });

  it("sends the Advanced cron, and leaves out an unticked day", async () => {
    const p = page();
    p.tick("mon", false);
    p.cron("0 4 1 * *");
    p.pause();
    expect(p.asked.map((each) => each.url)).toEqual([
      "/schedule-words?time=03%3A00&cron=0%204%201%20*%20*",
    ]);
    p.asked[0]?.answer(reply("1st of each month at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe("1st of each month at 04:00");
  });

  it("drops an answer that arrives after a later change, before that change's request goes", async () => {
    const p = page();
    p.time("04:00");
    p.pause();
    p.tick("tue", true);
    p.asked[0]?.answer(reply("Mondays at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("shows the restored schedule's words when the form is reset after an answer came", async () => {
    const p = page();
    p.time("09:30");
    p.pause();
    p.asked[0]?.answer(reply("Mondays at 09:30"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 09:30");

    p.reset();
    p.pause();
    expect(p.asked[1]?.url).toBe("/schedule-words?days=mon&time=03%3A00&cron=");
    p.asked[1]?.answer(reply("Mondays at 03:00"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("drops an answer still on its way when the form is reset", async () => {
    const p = page();
    p.time("09:30");
    p.pause();
    p.reset();
    p.asked[0]?.answer(reply("Mondays at 09:30"));
    await settle();
    expect(p.words.innerHTML).toBe("Mondays at 03:00");
  });

  it("drops an answer a later change overtook, and keeps the words when a request fails", async () => {
    const p = page();
    p.time("04:00");
    p.pause();
    p.time("25:00");
    p.pause();
    p.asked[1]?.answer(reply('<span class="err">Give the time of day</span>'));
    await settle();
    p.asked[0]?.answer(reply("Mondays at 04:00"));
    await settle();
    expect(p.words.innerHTML).toBe('<span class="err">Give the time of day</span>');

    p.time("05:00");
    p.pause();
    p.asked[2]?.answer(reply("", false));
    p.time("06:00");
    p.pause();
    p.asked[3]?.answer(new Error("offline"));
    await settle();
    expect(p.words.innerHTML).toBe('<span class="err">Give the time of day</span>');
  });
});
