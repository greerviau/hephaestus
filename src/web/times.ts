import type { IncomingMessage } from "node:http";
import { cookie } from "./http.js";

export const TIMES_SCRIPT_PATH = "/assets/times.js";

/** The tag every dashboard page carries, so its times show in the viewer's zone. */
export const TIMES_SCRIPT_TAG = `<script src="${TIMES_SCRIPT_PATH}" defer></script>`;

/** The cookie the times script keeps the browser's zone in, so the server can group by the viewer's day. */
export const ZONE_COOKIE = "hephaestus_tz";

/**
 * Rewrites each `time[data-local]` the server wrote in UTC into the
 * browser's zone, with no zone suffix, and puts the full date, time, and
 * zone name in its title. `data-local="day"` shows the date alone and
 * `data-local="hm"` the time alone; otherwise a time from today shows alone
 * and any other shows with its date, as "Nov 28 12:00". It keeps the
 * browser's zone in a cookie for the server, and watches the page, so times
 * a live refresh or a swapped pane brings in are rewritten too.
 */
export const TIMES_SCRIPT = `(function () {
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var zone = "";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch (e) {}
  if (zone) {
    var want = "${ZONE_COOKIE}=" + encodeURIComponent(zone);
    if (document.cookie.split("; ").indexOf(want) < 0) {
      document.cookie = want + "; Path=/; SameSite=Strict; Max-Age=31536000";
    }
  }

  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function full(at) {
    try {
      return at.toLocaleString("en-US", {
        year: "numeric", month: "short", day: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23", timeZoneName: "long"
      });
    } catch (e) {
      return at.toString();
    }
  }

  function show(el, now) {
    var at = new Date(el.getAttribute("datetime"));
    if (isNaN(at.getTime())) return;
    var mode = el.getAttribute("data-local");
    var hm = pad(at.getHours()) + ":" + pad(at.getMinutes());
    var day = MONTHS[at.getMonth()] + " " + at.getDate();
    var today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
    el.textContent = mode === "day" ? day : mode === "hm" ? hm : today ? hm : day + " " + hm;
    el.title = full(at);
    el.setAttribute("data-shown", "");
  }

  function all() {
    var now = new Date();
    var els = document.querySelectorAll("time[data-local]:not([data-shown])");
    for (var i = 0; i < els.length; i++) show(els[i], now);
  }

  all();
  if (window.MutationObserver) {
    new MutationObserver(all).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
`;

const formats = new Map<string, Intl.DateTimeFormat>();

function dayFormat(zone: string): Intl.DateTimeFormat {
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

/** Whether `zone` is an IANA zone this runtime knows. */
function knownZone(zone: string): boolean {
  try {
    dayFormat(zone);
    return true;
  } catch {
    return false;
  }
}

/** The viewer's zone from the times script's cookie, or UTC before the script has run. */
export function zoneOf(request: Pick<IncomingMessage, "headers">): string {
  const raw = cookie(request, ZONE_COOKIE);
  if (raw === undefined || raw === "") return "UTC";
  let zone: string;
  try {
    zone = decodeURIComponent(raw);
  } catch {
    return "UTC";
  }
  return zone.length <= 64 && knownZone(zone) ? zone : "UTC";
}

/** The day, as YYYY-MM-DD, that `at` falls on in `zone`. */
export function dayIn(at: string | number, zone: string): string {
  const time = typeof at === "number" ? at : Date.parse(at);
  return dayFormat(zone).format(new Date(time));
}
