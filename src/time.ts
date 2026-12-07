/** A time as "2026-11-27 16:28 UTC". */
export function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * A span of time as its two largest whole units, "1d 7h", "2h 14m", or "42m",
 * leaving out a last unit of zero. Under a minute, or below zero, it is "<1m".
 */
export function countdown(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const [big, small] =
    days > 0
      ? [`${String(days)}d`, hours === 0 ? "" : `${String(hours)}h`]
      : hours > 0
        ? [`${String(hours)}h`, minutes % 60 === 0 ? "" : `${String(minutes % 60)}m`]
        : [`${String(minutes)}m`, ""];
  return small === "" ? big : `${big} ${small}`;
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** A formatter for the YYYY-MM-DD day in `zone`; throws for a zone the runtime does not know. */
export function dayFormat(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    formats.set(zone, format);
  }
  return format;
}

/** The day, as YYYY-MM-DD, that `at` falls on in `zone`. */
export function dayIn(at: string | number, zone: string): string {
  const time = typeof at === "number" ? at : Date.parse(at);
  return dayFormat(zone).format(new Date(time));
}

const clockFormats = new Map<string, Intl.DateTimeFormat>();

/** The year, month, day, hour, minute, and second `ms` falls on in `zone`, as numbers. */
function clockParts(ms: number, zone: string): Record<string, number> {
  let format = clockFormats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    clockFormats.set(zone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return parts;
}

export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const nameFormats = new Map<string, Intl.DateTimeFormat>();

/** The zone's short name at `ms`, such as "EST", or its offset, such as "GMT+5:30", where it has no name. */
function zoneName(ms: number, zone: string): string {
  let format = nameFormats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
    nameFormats.set(zone, format);
  }
  return (
    format.formatToParts(new Date(ms)).find((part) => part.type === "timeZoneName")?.value ?? ""
  );
}

const AROUND_MS = 3 * 3_600_000;

/**
 * Whether the clock in `zone` shows the same time at another moment too, as
 * in the hour repeated when daylight saving ends. The clock goes back by the
 * offset's drop, so the moment that drop later or earlier reads the same.
 */
function repeatedTime(ms: number, zone: string): boolean {
  const offset = zoneOffsetMs(ms, zone);
  const later = offset - zoneOffsetMs(ms + AROUND_MS, zone);
  if (later > 0 && zoneOffsetMs(ms + later, zone) === offset - later) return true;
  const earlier = zoneOffsetMs(ms - AROUND_MS, zone) - offset;
  return earlier > 0 && zoneOffsetMs(ms - earlier, zone) === offset + earlier;
}

/**
 * "Nov 24 12:00" in `zone`, or "Nov 24" with `dayOnly`, for text a script
 * cannot rewrite, such as a chart's. A time the clock shows twice carries the
 * zone's name, as "Nov 1 01:00 EDT" and "Nov 1 01:00 EST".
 */
export function zoneLabel(ms: number, zone: string, dayOnly = false): string {
  const { month = 1, day = 1, hour = 0, minute = 0 } = clockParts(ms, zone);
  const date = `${MONTHS[month - 1] ?? ""} ${String(day)}`;
  if (dayOnly) return date;
  const time = `${date} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return repeatedTime(ms, zone) ? `${time} ${zoneName(ms, zone)}` : time;
}

const DAY_MS = 86_400_000;

/**
 * The moment the clock in `zone` shows `wall`, a time written as if it were UTC. A time the
 * clock shows twice is its first pass, and a time a clock change skips is read with the
 * offset from before the skip. This is where croniter places a run, so reports and cron
 * jobs agree.
 */
export function fromWall(wall: number, zone: string): number {
  // No zone changes its offset twice within two days, so these are the offsets on either side.
  const before = wall - zoneOffsetMs(wall - DAY_MS, zone);
  if (wallClock(before, zone) === wall) return before;
  const after = wall - zoneOffsetMs(wall + DAY_MS, zone);
  return wallClock(after, zone) === wall ? after : before;
}

/**
 * The starts of the days in `zone` from the one `since` falls on through the
 * one `until` falls on, stepping `days` at a time, then the end of the last.
 * Days follow the zone's calendar, so one can be 23 or 25 hours long.
 */
export function zoneDayStarts(since: number, until: number, zone: string, days = 1): number[] {
  const { year = 1970, month = 1, day = 1 } = clockParts(since, zone);
  const starts: number[] = [];
  for (let index = 0; ; index += days) {
    const start = fromWall(Date.UTC(year, month - 1, day + index), zone);
    starts.push(start);
    if (start > until) break;
  }
  return starts;
}

/** The clock in `zone` at `ms`, to the second, read as if it were UTC, in ms. */
export function wallClock(ms: number, zone: string): number {
  const {
    year = 1970,
    month = 1,
    day = 1,
    hour = 0,
    minute = 0,
    second = 0,
  } = clockParts(ms, zone);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** How far the clock in `zone` is ahead of UTC at `ms`. */
export function zoneOffsetMs(ms: number, zone: string): number {
  return wallClock(ms, zone) - Math.floor(ms / 1000) * 1000;
}

/** `zone` as Intl names it, so "utc" and "UTC" are one zone; throws for a zone the runtime does not know. */
export function canonicalZone(zone: string): string {
  return dayFormat(zone).resolvedOptions().timeZone;
}
