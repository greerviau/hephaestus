import { WEEKDAYS, hostTimeZone, makeSchedule } from "../factory/reports.js";
import { input } from "./html.js";
import { HTML, send, type Route } from "./http.js";
import { hhmm, wordsHtml } from "./schedule-words.js";
import { parseCron } from "./schedule-time.js";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Days and a time of day, as the picker's controls hold them. */
interface PickedTime {
  days: readonly string[];
  time: string;
}

/** A cron schedule's picker controls: days and time, or the Advanced cron when it is filled. */
export interface CronFields extends PickedTime {
  cron: string;
}

/**
 * The day checkboxes and the time of day field, named days and time. timeHint says how the
 * time is read.
 */
export function schedulePicker(
  picked: PickedTime,
  options: { placeholder: string; timeHint: string; required?: boolean },
): string {
  const days = `<fieldset class="days"><legend>Days</legend><div class="day-checks">${WEEKDAYS.map(
    (day, index) =>
      `<label class="check"><input type="checkbox" name="days" value="${day}"${picked.days.includes(day) ? " checked" : ""}>${DAY_LABELS[index] ?? day}</label>`,
  ).join("")}</div><span class="hint">None ticked runs it every day.</span></fieldset>`;
  return `${days}
${input("time", "Time of day", {
  value: picked.time,
  placeholder: options.placeholder,
  hint: options.timeHint,
  ...(options.required === false ? { required: false } : {}),
})}`;
}

/** The cron of a picked time on its days, every day when none or all are; throws for a time it cannot read. */
function pickedCron(picked: PickedTime): string {
  const schedule = makeSchedule({
    days: WEEKDAYS.filter((day) => picked.days.includes(day)),
    time: picked.time,
    timeZone: "UTC",
  });
  const [hour = "0", minute = "0"] = schedule.time.split(":");
  const days =
    schedule.days.length === WEEKDAYS.length
      ? "*"
      : schedule.days.map((day) => String(WEEKDAYS.indexOf(day))).join(",");
  return `${String(Number(minute))} ${String(Number(hour))} * * ${days}`;
}

/**
 * The picker's days and time for a cron schedule, or undefined when the picker cannot show it.
 * Only a cron the picker writes back the same counts, so a save never rewrites one.
 */
function cronPicked(schedule: string): PickedTime | undefined {
  const cron = parseCron(schedule);
  if (cron === undefined) return undefined;
  const [minute, hour, , , weekday] = cron.fields;
  const picked = {
    days: weekday.all ? [...WEEKDAYS] : weekday.values.map((day) => WEEKDAYS[day] ?? ""),
    time: hhmm(hour.values[0] ?? 0, minute.values[0] ?? 0),
  };
  return pickedCron(picked) === schedule.trim() ? picked : undefined;
}

/** The controls for a saved cron schedule: its days and time, or the cron under Advanced. */
export function cronFields(schedule: string): CronFields {
  const picked = cronPicked(schedule);
  return picked === undefined ? { days: [], time: "", cron: schedule } : { ...picked, cron: "" };
}

/** The controls as a form sent them. */
export function cronFieldsFrom(form: URLSearchParams): CronFields {
  return { days: form.getAll("days"), time: form.get("time") ?? "", cron: form.get("cron") ?? "" };
}

/**
 * The cron schedule the controls give: the Advanced cron when filled, else the picked days and
 * time. Undefined when the time cannot be read.
 */
export function fieldsCron(fields: CronFields): string | undefined {
  if (fields.cron.trim() !== "") return fields.cron.trim();
  try {
    return pickedCron(fields);
  } catch {
    return undefined;
  }
}

const NO_TIME = "Give the time of day as HH:MM on a 24-hour clock, such as 03:00.";

/** The schedule in words as safe HTML, or why the controls give no schedule. */
function fieldsWords(fields: CronFields, timeZone: string, now: number): string {
  const cron = fieldsCron(fields);
  return cron === undefined
    ? `<span class="err">${NO_TIME}</span>`
    : wordsHtml(cron, timeZone, now);
}

export const SCHEDULE_PICKER_SCRIPT_PATH = "/assets/schedule-picker.js";

/** The tag of a page with a cron picker, once per page. */
export const SCHEDULE_PICKER_SCRIPT_TAG = `<script src="${SCHEDULE_PICKER_SCRIPT_PATH}" defer></script>`;
const WORDS_PATH = "/schedule-words";

/**
 * A cron schedule as the schedule picker, with an Advanced cron field for a schedule the
 * picker cannot show and the schedule in words under them, read on the clock of timeZone.
 * The page's script tag rewrites the words as the owner changes the controls. One per page.
 */
export function cronPicker(
  fields: CronFields,
  options: { placeholder: string; timeZone: string; now: number },
): string {
  const words = "schedule-words";
  const advanced = `<details class="fold"${fields.cron.trim() === "" ? "" : " open"}><summary>Advanced: cron</summary><div class="fold-body">${input(
    "cron",
    "Cron",
    {
      value: fields.cron,
      placeholder: options.placeholder,
      maxlength: 100,
      autocomplete: "off",
      required: false,
      hint: "Five cron fields: minute, hour, day of month, month, and weekday. When filled, it replaces the days and time.",
    },
  )}</div></details>`;
  return `<div class="schedule-field" ${MARK}="${words}">${schedulePicker(fields, {
    placeholder: "03:00",
    timeHint: "HH:MM on a 24-hour clock.",
    required: false,
  })}${advanced}<span class="hint" id="${words}" aria-live="polite">${fieldsWords(fields, options.timeZone, options.now)}</span></div>`;
}

const MARK = "data-schedule-words";

/** The route the script asks for the controls' schedule in words, read in the host's zone. */
export function schedulePickerRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: /^\/schedule-words$/,
      handle: (context) => {
        send(
          context.response,
          200,
          HTML,
          fieldsWords(cronFieldsFrom(context.url.searchParams), hostTimeZone(), Date.now()),
        );
      },
    },
  ];
}

/**
 * Rewrites the words under each picker marked data-schedule-words as the owner changes its
 * controls, from the server, which owns the cron reader. It waits for a pause, and drops an
 * answer that arrives after a later change. Discard, which resets the form, asks again for the
 * restored controls and drops any answer still on its way. A failed request leaves the words.
 */
export const SCHEDULE_PICKER_SCRIPT = `(function () {
  var MARK = "${MARK}";
  var WAIT_MS = 250;
  var state = {};

  function query(picker) {
    var parts = [];
    var inputs = picker.querySelectorAll("input[name]");
    for (var i = 0; i < inputs.length; i += 1) {
      var input = inputs[i];
      if (input.type === "checkbox" && !input.checked) continue;
      parts.push(encodeURIComponent(input.name) + "=" + encodeURIComponent(input.value));
    }
    return parts.join("&");
  }

  function refresh(picker, wait) {
    var id = picker.getAttribute(MARK);
    if (!id) return;
    var field = state[id] || (state[id] = { timer: null, asked: 0 });
    if (field.timer !== null) clearTimeout(field.timer);
    // Each change makes every answer still on its way stale, even before its own request goes.
    field.asked += 1;
    var asked = field.asked;
    field.timer = setTimeout(function () {
      field.timer = null;
      fetch("${WORDS_PATH}?" + query(picker), { credentials: "same-origin" })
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
    var target = event.target;
    var picker = target && target.closest ? target.closest("[" + MARK + "]") : null;
    if (picker) refresh(picker, WAIT_MS);
  });

  // A reset event comes before the fields go back, so the request, which reads the controls when
  // its timer fires, waits a turn.
  document.addEventListener("reset", function (event) {
    var form = event.target;
    if (!form || !form.querySelectorAll) return;
    var pickers = form.querySelectorAll("[" + MARK + "]");
    for (var i = 0; i < pickers.length; i += 1) refresh(pickers[i], 0);
  });
})();
`;
