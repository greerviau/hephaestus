import { hostTimeZone } from "../factory/reports.js";
import { escapeHtml, sentenceList, when } from "./html.js";
import { HTML, send, type Route } from "./http.js";
import { nextRun, parseCron, type Cron, type CronField } from "./schedule-time.js";

/** A cron schedule in words, or, for a shape with no words, the schedule and its next run. */
type CronDescription = { words: string } | { custom: string; next: number | undefined };

/** "HH:MM" for an hour and minute. */
export function hhmm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const DAY_NAMES = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];
const WEEKDAYS = [1, 2, 3, 4, 5];

function ordinal(day: number): string {
  const teen = day % 100 >= 11 && day % 100 <= 13;
  const suffix = teen ? "th" : (["th", "st", "nd", "rd"][day % 10] ?? "th");
  return `${String(day)}${suffix}`;
}

/** One value of a cron field, or undefined when it holds more or every value. */
function single(field: CronField): number | undefined {
  return !field.all && !field.last && field.values.length === 1 ? field.values[0] : undefined;
}

/** The step of an hour field that runs every N hours from midnight, N dividing the day. */
function hourStep(field: CronField): number | undefined {
  if (field.all) return 1;
  const [first, step] = [field.values[0], (field.values[1] ?? 0) - (field.values[0] ?? 0)];
  if (first !== 0 || step < 1 || 24 % step !== 0 || field.values.length !== 24 / step)
    return undefined;
  return field.values.every((hour, index) => hour === index * step) ? step : undefined;
}

function cronWords(cron: Cron): string | undefined {
  const [minuteField, hourField, dom, month, weekday] = cron.fields;
  const minute = single(minuteField);
  if (minute === undefined || !month.all || cron.nth.size > 0) return undefined;
  const hour = single(hourField);
  if (hour === undefined) {
    const step = hourStep(hourField);
    if (step === undefined || !dom.all || !weekday.all) return undefined;
    return `Every ${step === 1 ? "hour" : `${String(step)} hours`}, at minute ${String(minute)}`;
  }
  const at = `at ${hhmm(hour, minute)}`;
  if (dom.all && weekday.all) return `Every day ${at}`;
  if (dom.all) {
    const days = weekday.values;
    if (days.length === WEEKDAYS.length && WEEKDAYS.every((day) => days.includes(day)))
      return `Weekdays ${at}`;
    // Monday first, so a weekend reads as Saturdays and Sundays.
    const ordered = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    return `${sentenceList(ordered.map((day) => DAY_NAMES[day] ?? ""))} ${at}`;
  }
  if (weekday.all && !dom.last)
    return `${sentenceList(dom.values.map(ordinal))} of each month ${at}`;
  return undefined;
}

/**
 * A cron schedule in words, such as "Mondays at 03:00", read on the clock of timeZone. A
 * schedule of a shape the words do not cover gives its text and its next run after now.
 * Undefined for a schedule that is not cron.
 */
export function describeCron(
  schedule: string,
  timeZone: string,
  now: number,
): CronDescription | undefined {
  const cron = parseCron(schedule);
  if (cron === undefined) return undefined;
  const words = cronWords(cron);
  return words === undefined
    ? { custom: schedule.trim(), next: nextRun(cron, timeZone, now) }
    : { words };
}

const NOT_CRON =
  "Not a cron schedule: give five fields, minute, hour, day of month, month, and weekday.";

/**
 * A schedule in words as safe HTML, for under its field: the words, a custom schedule with its
 * cron and next run, or an error when it is not cron.
 */
function wordsHtml(schedule: string, timeZone: string, now: number): string {
  const described = describeCron(schedule, timeZone, now);
  if (described === undefined) return `<span class="err">${NOT_CRON}</span>`;
  if ("words" in described) return escapeHtml(described.words);
  const cron = `Custom schedule <code>${escapeHtml(described.custom)}</code>`;
  return described.next === undefined
    ? `${cron}, with no next run`
    : `${cron}, next run ${when(new Date(described.next).toISOString(), now)}`;
}

/**
 * A schedule in a few words for a list or a heading, as text: its words, or "Custom schedule" for
 * a shape the words do not cover, since only the schedule's field shows the cron. Undefined when
 * it is not cron.
 */
export function scheduleSummary(
  schedule: string,
  timeZone: string,
  now: number,
): string | undefined {
  const described = describeCron(schedule, timeZone, now);
  if (described === undefined) return undefined;
  return "words" in described ? described.words : "Custom schedule";
}

export const SCHEDULE_WORDS_SCRIPT_PATH = "/assets/schedule-words.js";

/** The tag of a page with a schedule field, once per page. */
export const SCHEDULE_WORDS_SCRIPT_TAG = `<script src="${SCHEDULE_WORDS_SCRIPT_PATH}" defer></script>`;
const WORDS_PATH = "/schedule-words";

/**
 * A text field for a cron schedule with the schedule in words under it, read on the clock of
 * timeZone. The page's script tag rewrites the words as the owner types; without it they show
 * the value.
 */
export function scheduleField(
  field: { id: string; name: string; value: string; placeholder: string },
  timeZone: string,
  now: number,
): string {
  const words = `${field.id}-words`;
  return `<div class="schedule-field"><input type="text" id="${escapeHtml(field.id)}" name="${escapeHtml(field.name)}" class="w-240" value="${escapeHtml(field.value)}" placeholder="${escapeHtml(field.placeholder)}" maxlength="100" autocomplete="off" required aria-describedby="${escapeHtml(words)}" data-schedule-words="${escapeHtml(words)}"><span class="hint" id="${escapeHtml(words)}" aria-live="polite">${wordsHtml(field.value, timeZone, now)}</span></div>`;
}

/** The route the script asks for a typed schedule's words, read in the host's zone. */
export function scheduleWordsRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: /^\/schedule-words$/,
      handle: (context) => {
        const cron = context.url.searchParams.get("cron") ?? "";
        send(context.response, 200, HTML, wordsHtml(cron, hostTimeZone(), Date.now()));
      },
    },
  ];
}

/**
 * Rewrites the words under each field marked data-schedule-words as the owner types, from
 * the server, which owns the cron reader. It waits for a pause in typing, and drops an answer
 * that arrives after a later keystroke. Discard, which resets the form, asks again for the
 * restored value and drops any answer still on its way. A failed request leaves the words.
 */
export const SCHEDULE_WORDS_SCRIPT = `(function () {
  var MARK = "data-schedule-words";
  var WAIT_MS = 250;
  var state = {};

  function refresh(input, wait) {
    var id = input.getAttribute(MARK);
    if (!id) return;
    var field = state[id] || (state[id] = { timer: null, asked: 0 });
    if (field.timer !== null) clearTimeout(field.timer);
    // Each change makes every answer still on its way stale, even before its own request goes.
    field.asked += 1;
    var asked = field.asked;
    field.timer = setTimeout(function () {
      field.timer = null;
      fetch("${WORDS_PATH}?cron=" + encodeURIComponent(input.value), { credentials: "same-origin" })
        .then(function (response) {
          return response.ok ? response.text() : null;
        })
        .then(function (html) {
          var words = document.getElementById(id);
          if (html === null || asked !== field.asked || !words) return;
          words.innerHTML = html;
        })
        .catch(function () {});
    }, wait);
  }

  document.addEventListener("input", function (event) {
    var input = event.target;
    if (input && input.getAttribute) refresh(input, WAIT_MS);
  });

  // A reset event comes before the fields go back, so the request, which reads the value when
  // its timer fires, waits a turn.
  document.addEventListener("reset", function (event) {
    var form = event.target;
    if (!form || !form.querySelectorAll) return;
    var inputs = form.querySelectorAll("[" + MARK + "]");
    for (var i = 0; i < inputs.length; i += 1) refresh(inputs[i], 0);
  });
})();
`;
