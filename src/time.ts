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
