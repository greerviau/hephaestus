import type { IncomingMessage } from "node:http";
import { MONTHS, dayFormat } from "../time.js";
import { cookie } from "./http.js";

export const TIMES_SCRIPT_PATH = "/assets/times.js";

/** The tag every dashboard page carries, so its times show in the viewer's zone. */
export const TIMES_SCRIPT_TAG = `<script src="${TIMES_SCRIPT_PATH}" defer></script>`;

/** The cookie the times script keeps the browser's zone in, so the server can group by the viewer's day. */
export const ZONE_COOKIE = "hephaestus_tz";

/** The localStorage key under which the times script notes the zone it last stored and its offsets. */
export const ZONE_CHECK_KEY = "hephaestus-tz-check";

/**
 * Rewrites each `time[data-local]` the server wrote in UTC into the
 * browser's zone, with no zone suffix. `data-local="day"` shows the date
 * alone and `data-local="hm"` the time alone, and `data-local="title"` keeps
 * the text, such as a time left; otherwise a time from today shows alone and
 * any other shows with its date, as "Nov 28 12:00". A time the clock shows
 * twice, in the hour repeated when daylight saving ends, adds the zone's
 * short name, as "Nov 1 01:00 EDT" and "Nov 1 01:00 EST". The full date,
 * time, and zone name go in a time's title when the pointer or focus first
 * reaches it. It keeps the browser's zone in a cookie for the server, and
 * watches the page, so times a live refresh or a swapped pane brings in are
 * rewritten too.
 *
 * The first Intl call on a page costs tens of milliseconds on a slow machine,
 * so the zone is read through Intl only when the stored cookie and the
 * offsets noted with it in localStorage no longer match the clock.
 */
export const TIMES_SCRIPT = `(function () {
  var MONTHS = ${JSON.stringify(MONTHS)};
  var CHECK = "${ZONE_CHECK_KEY}";

  function storage() {
    try {
      return window.localStorage || null;
    } catch (e) {
      return null;
    }
  }

  // Two offsets a month over this year, which change when the zone does.
  function offsets() {
    var year = new Date().getFullYear();
    var seen = [];
    for (var month = 0; month < 12; month++) {
      seen.push(new Date(year, month, 1).getTimezoneOffset(), new Date(year, month, 15).getTimezoneOffset());
    }
    return seen.join(",");
  }

  var stored = "";
  var cookies = document.cookie.split("; ");
  for (var c = 0; c < cookies.length; c++) {
    if (cookies[c].indexOf("${ZONE_COOKIE}=") === 0) stored = cookies[c].slice(${String(ZONE_COOKIE.length + 1)});
  }
  var clock = offsets();
  var store = storage();
  var noted = null;
  try {
    noted = store ? store.getItem(CHECK) : null;
  } catch (e) {}
  if (!stored || noted !== stored + "|" + clock) {
    var zone = "";
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (e) {}
    if (zone) {
      var value = encodeURIComponent(zone);
      if (value !== stored) {
        document.cookie = "${ZONE_COOKIE}=" + value + "; Path=/; SameSite=Strict; Max-Age=31536000";
      }
      try {
        if (store) store.setItem(CHECK, value + "|" + clock);
      } catch (e) {}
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

  function offset(ms) {
    return -new Date(ms).getTimezoneOffset() * 60000;
  }

  // The clock goes back by the offset's drop, so the moment that drop later or earlier reads the same.
  function repeated(ms) {
    var here = offset(ms);
    var later = here - offset(ms + 3 * 3600000);
    if (later > 0 && offset(ms + later) === here - later) return true;
    var earlier = offset(ms - 3 * 3600000) - here;
    return earlier > 0 && offset(ms - earlier) === here + earlier;
  }

  function zoneName(at) {
    try {
      var parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(at);
      for (var i = 0; i < parts.length; i++) if (parts[i].type === "timeZoneName") return parts[i].value;
    } catch (e) {}
    return "";
  }

  function show(el, now) {
    var at = new Date(el.getAttribute("datetime"));
    if (isNaN(at.getTime())) return;
    var mode = el.getAttribute("data-local");
    el.setAttribute("data-shown", "");
    if (mode === "title") return;
    var hm = pad(at.getHours()) + ":" + pad(at.getMinutes());
    var day = MONTHS[at.getMonth()] + " " + at.getDate();
    var today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
    var text = mode === "day" ? day : mode === "hm" ? hm : today ? hm : day + " " + hm;
    if (mode !== "day" && repeated(at.getTime())) {
      var name = zoneName(at);
      if (name) text += " " + name;
    }
    el.textContent = text;
  }

  // The browser reads a title when its tooltip opens, after the pointer has rested, so setting it on arrival is in time.
  function titled(event) {
    var target = event.target;
    var el = target && target.closest ? target.closest("time[data-local]") : null;
    if (!el || el.hasAttribute("data-titled")) return;
    var at = new Date(el.getAttribute("datetime"));
    if (isNaN(at.getTime())) return;
    el.title = full(at);
    el.setAttribute("data-titled", "");
  }

  function all() {
    var now = new Date();
    var els = document.querySelectorAll("time[data-local]:not([data-shown])");
    for (var i = 0; i < els.length; i++) show(els[i], now);
  }

  all();
  document.addEventListener("pointerover", titled);
  document.addEventListener("focusin", titled);
  if (window.MutationObserver) {
    new MutationObserver(all).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
`;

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
