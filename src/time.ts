/** A time as "2026-11-27 16:28 UTC". */
export function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 24 12:00" in `zone`, or "Nov 24" with `dayOnly`, for text a script cannot rewrite, such as a chart's. */
export function zoneLabel(ms: number, zone: string, dayOnly = false): string {
  const { month = 1, day = 1, hour = 0, minute = 0 } = clockParts(ms, zone);
  const date = `${MONTHS[month - 1] ?? ""} ${String(day)}`;
  return dayOnly
    ? date
    : `${date} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** How far the clock in `zone` is ahead of UTC at `ms`. */
export function zoneOffsetMs(ms: number, zone: string): number {
  const {
    year = 1970,
    month = 1,
    day = 1,
    hour = 0,
    minute = 0,
    second = 0,
  } = clockParts(ms, zone);
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(ms / 1000) * 1000;
}
