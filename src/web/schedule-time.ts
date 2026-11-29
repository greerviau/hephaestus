const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();

function format(timeZone: string): Intl.DateTimeFormat {
  let found = formats.get(timeZone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(timeZone, found);
  }
  return found;
}

/** The wall clock in `timeZone` at instant `ms`, to the second, read as if it were UTC, in ms. */
export function wallClock(ms: number, timeZone: string): number {
  const parts = format(timeZone).formatToParts(ms);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/**
 * The instant Hermes runs a job set for wall time `wall`, as croniter places it: the first
 * of a repeated time, and a time the clocks skip read with the offset from before the skip.
 */
export function runAt(wall: number, timeZone: string): number {
  const before = wall - (wallClock(wall - DAY, timeZone) - (wall - DAY));
  if (wallClock(before, timeZone) === wall) return before;
  const after = wall - (wallClock(wall + DAY, timeZone) - (wall + DAY));
  return wallClock(after, timeZone) === wall ? after : before;
}

/** Whether `timeZone` keeps UTC's clock all year, checked in the year of `now`. */
export function keepsUtc(timeZone: string, now: number): boolean {
  const year = new Date(now).getUTCFullYear();
  return [Date.UTC(year, 0, 1), Date.UTC(year, 6, 1)].every((ms) => wallClock(ms, timeZone) === ms);
}

export interface Cron {
  minutes: readonly number[];
  hours: readonly number[];
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  anyDay: boolean;
  anyWeekday: boolean;
}

const MONTH_NAMES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const MACROS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

/**
 * The values one cron field allows, or undefined when Hephaestus cannot read it.
 * `names` lists the field's three-letter names, the first standing for `low`.
 */
function field(
  text: string,
  low: number,
  high: number,
  names: readonly string[] = [],
): number[] | undefined {
  const used = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (used.some((name) => !names.includes(name))) return undefined;
  const numeric = text.replace(/[a-z]+/gi, (name) =>
    String(names.indexOf(name.toLowerCase()) + low),
  );
  const values = new Set<number>();
  for (const item of numeric.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (match === null) return undefined;
    const from = match[1] === "*" ? low : Number(match[2]);
    const to =
      match[1] === "*" || (match[3] === undefined && match[4] !== undefined)
        ? high
        : Number(match[3] ?? match[2]);
    const step = Number(match[4] ?? 1);
    if (from < low || to > high || from > to || step < 1) return undefined;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/** Five cron fields or a macro such as `@daily`, or undefined for any other form, such as `every 2h`. */
export function parseCron(schedule: string): Cron | undefined {
  const text = schedule.trim();
  const parts = (MACROS[text.toLowerCase()] ?? text).split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [minute = "", hour = "", day = "", month = "", weekday = ""] = parts;
  const minutes = field(minute, 0, 59);
  const hours = field(hour, 0, 23);
  const days = field(day, 1, 31);
  const months = field(month, 1, 12, MONTH_NAMES);
  const weekdays = field(weekday, 0, 7, WEEKDAY_NAMES);
  if ([minutes, hours, days, months, weekdays].includes(undefined)) return undefined;
  return {
    minutes: minutes ?? [],
    hours: hours ?? [],
    days: new Set(days),
    months: new Set(months),
    // Cron counts Sunday as both 0 and 7.
    weekdays: new Set(weekdays?.map((value) => value % 7)),
    // croniter treats a day field as open only when it is exactly *, so 1-31 or */2 counts as set.
    anyDay: day === "*",
    anyWeekday: weekday === "*",
  };
}

function dayMatches(cron: Cron, date: Date): boolean {
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const day = cron.days.has(date.getUTCDate());
  const weekday = cron.weekdays.has(date.getUTCDay());
  // Cron runs on either day field when both are restricted, and on both otherwise.
  return cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday;
}

/** The UTC offset of `timeZone` at instant `ms`, in ms. */
function offsetAt(ms: number, timeZone: string): number {
  return wallClock(ms, timeZone) - Math.floor(ms / SECOND) * SECOND;
}

/** The first wall time at or after `from`, to the minute, that `cron` matches. */
function nextWall(cron: Cron, from: number): number | undefined {
  const start = new Date(from);
  for (let day = 0; day <= 5 * 366; day++) {
    const date = new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + day),
    );
    if (!dayMatches(cron, date)) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const wall = date.getTime() + hour * HOUR + minute * MINUTE;
        if (wall >= from) return wall;
      }
    }
  }
  return undefined;
}

/**
 * The run Hermes computes after `now` for `cron` on the clock of `timeZone`, as croniter's
 * get_next does, including where croniter departs from the clock around a change of offset.
 */
export function nextRun(cron: Cron, timeZone: string, now: number): number | undefined {
  const base = Math.floor(now / SECOND) * SECOND;
  const from = Math.floor(wallClock(base + MINUTE, timeZone) / MINUTE) * MINUTE;
  const wall = nextWall(cron, from);
  if (wall === undefined) return undefined;
  let run = runAt(wall, timeZone);
  // croniter moves the wall time of a run on a later day by the change of offset since `now`.
  const lag = (offsetAt(run, timeZone) - offsetAt(now, timeZone)) / SECOND;
  if (lag !== 0) {
    const nowWall = wallClock(now, timeZone) + (now % SECOND);
    const lagHours = Math.abs(wallClock(run, timeZone) - nowWall) / HOUR;
    const hoursBeforeMidnight = 24 - new Date(nowWall).getUTCHours();
    if (
      (lag > 0 && lagHours >= hoursBeforeMidnight) ||
      (lag < 0 && 3600 * lagHours + Math.abs(lag) >= hoursBeforeMidnight * 3600)
    )
      run = runAt(wallClock(run, timeZone) - lag * SECOND, timeZone);
  }
  return run;
}
