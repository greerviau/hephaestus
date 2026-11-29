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

/** One cron field as croniter expands it: its values, or every value, and L for the last day. */
export interface CronField {
  values: readonly number[];
  all: boolean;
  last: boolean;
}

/** A cron schedule as croniter reads it. */
export interface Cron {
  /** Minute, hour, day of month, month, and weekday. */
  fields: readonly [CronField, CronField, CronField, CronField, CronField];
  /** The nth weekdays the weekday field picks, such as the second Monday; empty for none. */
  nth: ReadonlyMap<number, ReadonlySet<number | "l">>;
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

const MACROS: ReadonlyMap<string, string> = new Map([
  ["@yearly", "0 0 1 1 *"],
  ["@annually", "0 0 1 1 *"],
  ["@monthly", "0 0 1 * *"],
  ["@weekly", "0 0 * * 0"],
  ["@daily", "0 0 * * *"],
  ["@midnight", "0 0 * * *"],
  ["@hourly", "0 * * * *"],
]);

/** Each field's lowest and highest value, and its names, in croniter's order. */
const FIELDS: readonly { low: number; high: number; names: readonly string[] }[] = [
  { low: 0, high: 59, names: [] },
  { low: 0, high: 23, names: [] },
  { low: 1, high: 31, names: [] },
  { low: 1, high: 12, names: MONTH_NAMES },
  { low: 0, high: 6, names: WEEKDAY_NAMES },
];
const DAY_FIELD = 2;
const WEEKDAY_FIELD = 4;

/** A field value as croniter reads it: a number or a name, with weekday 7 read as Sunday. */
function fieldValue(index: number, text: string): number | undefined {
  const spec = FIELDS[index];
  if (spec === undefined) return undefined;
  let value: number;
  if (/^\d+$/.test(text)) value = Number(text);
  else {
    const named = spec.names.indexOf(text);
    if (named === -1) return undefined;
    value = named + spec.low;
  }
  return index === WEEKDAY_FIELD && value === 7 ? 0 : value;
}

/** The values a step range covers, wrapping past the field's end when it starts above where it ends. */
function stepRange(index: number, low: number, high: number, step: number): number[] {
  const spec = FIELDS[index] ?? { low: 0, high: 0 };
  const span = (from: number, to: number): number[] => {
    const values: number[] = [];
    for (let value = from; value <= to; value += step) values.push(value);
    return values;
  };
  // croniter reads a range that starts where it ends, such as 5-5, as the whole field.
  if (low === high) return span(spec.low, spec.high);
  if (low < high) return span(low, high);
  const values = span(low, spec.high);
  const last = values[values.length - 1];
  let skip = 0;
  if (last !== undefined) {
    const fromEnd = spec.high - last;
    if (last - spec.low + step > spec.high - spec.low + 1 && fromEnd < step) skip = step - fromEnd;
  }
  return [...values, ...span(spec.low + skip, high)];
}

const WEEKDAY_ALT = WEEKDAY_NAMES.join("|");
const MONTH_ALT = MONTH_NAMES.join("|");
/** croniter's pattern for an nth weekday, such as mon#2 or 5#1, or a last weekday, such as l5. */
const NTH_WEEKDAY = new RegExp(
  `^(?:((?:(?:${WEEKDAY_ALT})(?:-(?:${WEEKDAY_ALT}))?)|(?:(?:${MONTH_ALT})(?:-(?:${MONTH_ALT}))?)|\\w+)#|l)(\\d+)$`,
);

/** Which occurrences in the month of each weekday a weekday field picks: 1 to 5, or l for the last. */
type NthWeekdays = Map<number, Set<number | "l">>;

/**
 * One field's values as croniter 6.0.0 expands it, with "*" for every value and "l" for the
 * last day of the month, or undefined for a field croniter refuses. A weekday field records
 * its nth weekdays in `nth`.
 */
function expandField(
  index: number,
  text: string,
  nth: NthWeekdays,
): (number | "*" | "l")[] | undefined {
  const spec = FIELDS[index];
  if (spec === undefined) return undefined;
  if (text.includes("?")) {
    if (text !== "?" || (index !== DAY_FIELD && index !== WEEKDAY_FIELD)) return undefined;
    text = "*";
  }
  const pending: string[] = text.split(",");
  const values = new Set<number | "*" | "l">();
  const range = /^([^-]+)-([^-/]+)(\/(\d+))?$/;
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    let which: number | "l" | undefined;
    const special = index === WEEKDAY_FIELD ? NTH_WEEKDAY.exec(item) : null;
    if (special !== null) {
      if (special[1] !== undefined) {
        item = special[1];
        which = Number(special[2]);
        if (which < 1 || which > 5) return undefined;
      } else {
        item = special[2] ?? "";
        which = "l";
      }
    }
    let match = range.exec(
      item.replace(/^\*(\/.+)$/, `${String(spec.low)}-${String(spec.high)}$1`),
    );
    match ??= range.exec(item.replace(/^(.+)\/(.+)$/, `$1-${String(spec.high)}/$2`));
    if (match !== null) {
      const low = fieldValue(index, match[1] ?? "");
      const high =
        index === DAY_FIELD && match[2] === "l" ? spec.high : fieldValue(index, match[2] ?? "");
      const step = Number(match[4] ?? 1);
      if (low === undefined || high === undefined || step === 0) return undefined;
      if (Math.max(low, high) > spec.high) return undefined;
      for (const value of stepRange(index, low, high, step)) {
        const next =
          typeof which === "number" ? `${String(value)}#${String(which)}` : String(value);
        if (!pending.includes(next)) pending.push(next);
      }
      continue;
    }
    if (item === "*" || (index === DAY_FIELD && item === "l")) {
      values.add(item);
      continue;
    }
    if (item.startsWith("-")) return undefined;
    const value = fieldValue(index, item);
    if (value === undefined || value < spec.low || value > spec.high) return undefined;
    values.add(value);
    if (which !== undefined) {
      const picks = nth.get(value) ?? new Set<number | "l">();
      picks.add(which);
      nth.set(value, picks);
    }
  }
  return [...values];
}

/** Five cron fields or a macro such as `@daily`, read as croniter reads them; else undefined. */
export function parseCron(schedule: string): Cron | undefined {
  const text = schedule.trim().toLowerCase();
  const parts = (MACROS.get(text) ?? text).split(/\s+/);
  if (parts.length !== 5) return undefined;
  const expanded: (number | "*" | "l")[][] = [];
  const nth: NthWeekdays = new Map();
  for (const [index, part] of parts.entries()) {
    const values = expandField(index, part, nth);
    if (values === undefined) return undefined;
    expanded.push(values);
  }
  const every = (index: number): boolean => {
    const values = expanded[index] ?? [];
    const spec = FIELDS[index] ?? { low: 0, high: 0 };
    if (values.includes("*")) return true;
    if (values.length !== spec.high - spec.low + 1) return false;
    // A full day list stays a list, so it ORs with the other day field, unless that one has a *.
    if (index === DAY_FIELD) return parts[WEEKDAY_FIELD]?.includes("*") ?? false;
    if (index === WEEKDAY_FIELD) return parts[DAY_FIELD]?.includes("*") ?? false;
    return true;
  };
  const field = (index: number): CronField => {
    const values = expanded[index] ?? [];
    return {
      values: values.filter((value) => typeof value === "number").sort((a, b) => a - b),
      all: every(index),
      last: values.includes("l"),
    };
  };
  const weekdays = field(WEEKDAY_FIELD);
  if (nth.size > 0) {
    // croniter refuses a weekday field that mixes plain weekdays with nth ones, unless it
    // collapsed the field to * because it lists all seven days.
    const listed = expanded[WEEKDAY_FIELD] ?? [];
    const collapsed = weekdays.all && !listed.includes("*");
    const plain = listed.filter((value) => typeof value === "number" && !nth.has(value));
    if (!collapsed && plain.length > 0 && new Set(listed).size !== 7) return undefined;
  }
  return {
    fields: [field(0), field(1), field(DAY_FIELD), field(3), weekdays],
    nth,
  };
}

/** croniter's distance from `x` to the next value of `field`, wrapping at `range`. */
function nearestDiff(x: number, field: CronField, range: number): number {
  const values = field.last ? [...field.values, range] : field.values;
  for (const value of values) if (value >= x) return value - x;
  return (values[0] ?? range) - x + range;
}

const ALL: CronField = { values: [], all: true, last: false };
// croniter gives up on a schedule with no run within this many years.
const MAX_YEARS = 50;

/**
 * The first wall time at or after `from`, to the minute, that croniter's _calc finds for `cron`.
 * It steps field by field as croniter does, so a day the month lacks spills into the next month.
 */
function nextWall(cron: Cron, from: number): number | undefined {
  const [minute, hour, day, month, weekday] = cron.fields;
  let d = new Date(from);
  const startYear = d.getUTCFullYear();
  const at = (...parts: [number, number, number, number?, number?]): Date =>
    new Date(Date.UTC(parts[0], parts[1], parts[2], parts[3] ?? 0, parts[4] ?? 0));
  const steps: ((d: Date) => Date | undefined)[] = [
    (d) => {
      if (month.all) return undefined;
      const diff = nearestDiff(d.getUTCMonth() + 1, month, 12);
      return diff === 0 ? undefined : at(d.getUTCFullYear(), d.getUTCMonth() + diff, 1);
    },
    (d) => {
      if (day.all) return undefined;
      const days = at(d.getUTCFullYear(), d.getUTCMonth() + 1, 0).getUTCDate();
      if (day.last && d.getUTCDate() === days) return undefined;
      const diff = nearestDiff(d.getUTCDate(), day, days);
      return diff === 0
        ? undefined
        : at(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diff);
    },
    cron.nth.size > 0
      ? (d) => {
          const days = at(d.getUTCFullYear(), d.getUTCMonth() + 1, 0).getUTCDate();
          const candidates: number[] = [];
          for (const [wday, picks] of cron.nth) {
            const first =
              ((wday - at(d.getUTCFullYear(), d.getUTCMonth(), 1).getUTCDay() + 7) % 7) + 1;
            const dates: number[] = [];
            for (let date = first; date <= days; date += 7) dates.push(date);
            for (const pick of picks) {
              const candidate = pick === "l" ? dates[dates.length - 1] : dates[pick - 1];
              if (candidate !== undefined && d.getUTCDate() <= candidate)
                candidates.push(candidate);
            }
          }
          if (candidates.length === 0) return at(d.getUTCFullYear(), d.getUTCMonth(), days + 1);
          const diff = Math.min(...candidates) - d.getUTCDate();
          return diff === 0
            ? undefined
            : at(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diff);
        }
      : (d) => {
          if (weekday.all) return undefined;
          const diff = nearestDiff(d.getUTCDay(), weekday, 7);
          return diff === 0
            ? undefined
            : at(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diff);
        },
    (d) => {
      if (hour.all) return undefined;
      const diff = nearestDiff(d.getUTCHours(), hour, 24);
      return diff === 0
        ? undefined
        : at(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + diff);
    },
    (d) => {
      if (minute.all) return undefined;
      const diff = nearestDiff(d.getUTCMinutes(), minute, 60);
      return diff === 0 ? undefined : new Date(d.getTime() + diff * MINUTE);
    },
  ];
  while (Math.abs(d.getUTCFullYear() - startYear) <= MAX_YEARS) {
    let changed: Date | undefined;
    for (const step of steps) {
      changed = step(d);
      if (changed !== undefined) break;
    }
    if (changed === undefined) return d.getTime();
    d = changed;
  }
  return undefined;
}

/** The UTC offset of `timeZone` at instant `ms`, in ms. */
function offsetAt(ms: number, timeZone: string): number {
  return wallClock(ms, timeZone) - Math.floor(ms / SECOND) * SECOND;
}

/**
 * The run Hermes computes after `now` for `cron` on the clock of `timeZone`, as croniter's
 * get_next does, including where croniter departs from the clock around a change of offset.
 */
export function nextRun(cron: Cron, timeZone: string, now: number): number | undefined {
  const base = Math.floor(now / SECOND) * SECOND;
  const from = Math.floor(wallClock(base + MINUTE, timeZone) / MINUTE) * MINUTE;
  const [minute, hour, day, month, weekday] = cron.fields;
  // croniter runs on either day field when both are set: the earlier of two searches.
  const searches: Cron[] =
    day.all || weekday.all
      ? [cron]
      : [
          { ...cron, fields: [minute, hour, day, month, ALL] },
          { ...cron, fields: [minute, hour, ALL, month, weekday] },
        ];
  let run: number | undefined;
  for (const search of searches) {
    const wall = nextWall(search, from);
    if (wall === undefined) return undefined;
    const at = runAt(wall, timeZone);
    if (run === undefined || at < run) run = at;
  }
  if (run === undefined) return undefined;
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
