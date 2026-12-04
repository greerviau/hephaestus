import { nextRun, parseCron, wallClock, type Cron, type CronField } from "./schedule-time.js";
import {
  ROLE_NAMES,
  type BackupModelChoice,
  type CronJob,
  type FactoryConfig,
  type JobModelChoice,
  type ModelChoice,
  type UsageProvider,
  type UsageReserves,
  type WorkerReserves,
  USAGE_PROVIDERS,
} from "../config/document.js";
import {
  EFFORT,
  INSTANCES,
  MODELS,
  PROVIDERS,
  defaultEffort,
  PROVIDER_LABELS,
  providerOfInstance,
  type EffortProvider,
} from "../config/effort.js";
import {
  checkbox,
  escapeHtml,
  fold,
  modelSelect,
  placeholderOption,
  section,
  sentenceList,
  setting,
  when,
} from "./html.js";
import { isDeepStrictEqual } from "node:util";
import { jobBackup, jobChoice, jobProvider, modelFor, type FactoryJob } from "../config/jobs.js";
import type { WorkerView } from "../workers/manager.js";

/** Reads a form field: what the owner typed when a refused form comes back, else the saved value. */
type Value = (name: string, saved: string) => string;

function valueFrom(submitted: URLSearchParams | undefined): Value {
  return (name, saved) => submitted?.get(name) ?? saved;
}

const NUMBERS = [
  {
    key: "tasksPerWorker",
    label: "Tasks per worker",
    full: "Tasks in progress per worker",
    hint: "Tasks waiting on you do not count.",
  },
  {
    key: "threadsPerWorker",
    label: "Threads per worker",
    // The refusal names the limit in full, as it did before the row had a short label.
    full: "Running factory threads per worker",
    hint: "",
  },
  {
    key: "threads",
    label: "Threads in total",
    full: "Running factory threads in all",
    hint: "",
  },
  {
    key: "startsPerDay",
    label: "Thread starts per day",
    full: "Factory threads started per day",
    // The hint is the next UTC midnight, written where the row is drawn.
    hint: "",
  },
  {
    key: "reserveFiveHourPercent",
    label: "5-hour reserve (%)",
    full: "Usage reserve of the 5-hour window",
    hint: "No new thread starts on an account with less of its 5-hour window left, unless the account or worker sets its own below.",
  },
  {
    key: "reserveWeeklyPercent",
    label: "Weekly reserve (%)",
    full: "Usage reserve of each weekly window",
    hint: "No new thread starts on an account with less of a weekly window left, per-model windows included, unless the account or worker sets its own below.",
  },
] as const;

function numberSetting(
  id: string,
  name: string,
  label: string,
  hint: string,
  value: string,
): string {
  return setting(
    id,
    label,
    hint,
    `<input type="number" id="${id}" name="${name}" min="0" step="1" value="${escapeHtml(value)}" required>`,
  );
}

const RESERVES = [
  { key: "reserveFiveHourPercent", label: "5-hour reserve (%)", column: "5-hour" },
  { key: "reserveWeeklyPercent", label: "Weekly reserve (%)", column: "Weekly" },
] as const;

/** One pair of reserve fields the Factory tab edits, by its form field prefix. */
interface ReserveLine {
  prefix: string;
  /** The row's name in the table, such as "forge-1 (Claude)". */
  title: string;
  saved: UsageReserves;
  /** What a blank field falls back to, for its placeholder. */
  fallback: (key: keyof UsageReserves) => string;
}

/**
 * How the Factory tab names a worker's entry in `factory.workers`: by the worker's label, with
 * the entry's key when the worker has entries under both its environment id and its label.
 */
function workerEntryTitle(
  workers: readonly Pick<WorkerView, "environmentId" | "label">[],
  saved: readonly string[],
  key: string,
): string {
  const worker = workers.find((each) => each.environmentId === key || each.label === key);
  if (worker === undefined) return key;
  const both =
    worker.environmentId !== worker.label &&
    saved.includes(worker.environmentId) &&
    saved.includes(worker.label);
  return both ? `${worker.label} (${key})` : worker.label;
}

/** The reserves that override the defaults: each shared account, then each worker's three lines. */
function overrideLines(
  config: FactoryConfig,
  workers: readonly Pick<WorkerView, "environmentId" | "label">[],
): ReserveLine[] {
  const { accounts, limits, providerReserves } = config.factory;
  const byDefault = (provider: UsageProvider, key: keyof UsageReserves): number =>
    providerReserves[provider]?.[key] ?? limits[key];
  const shared = Object.entries(accounts).map(([name, account]) => ({
    prefix: `accounts.${name}`,
    title: `${PROVIDER_LABELS[account.provider]} account ${name}`,
    saved: account,
    fallback: (key: keyof UsageReserves) => String(byDefault(account.provider, key)),
  }));
  const saved = Object.keys(config.factory.workers);
  const keys = new Set(saved);
  const known = workers.flatMap((worker) => {
    const own = [...new Set([worker.environmentId, worker.label])].filter((key) => keys.has(key));
    for (const key of own) keys.delete(key);
    // Scheduling reads an entry under each name, so each one gets a row the owner can clear.
    return (own.length === 0 ? [worker.environmentId] : own).map((key) => ({
      key,
      title: workerEntryTitle(workers, saved, key),
      names: [worker.environmentId, worker.label],
    }));
  });
  const unknown = [...keys].map((key) => ({ key, title: key, names: [key] }));
  const own = [...known, ...unknown].flatMap(({ key, title, names }): ReserveLine[] => {
    const entry = config.factory.workers[key] ?? {};
    const account = (provider: UsageProvider) =>
      Object.values(accounts).find(
        (each) => each.provider === provider && each.workers.some((name) => names.includes(name)),
      );
    const next = (provider: UsageProvider, key: keyof UsageReserves): number =>
      account(provider)?.[key] ?? byDefault(provider, key);
    return [
      {
        prefix: `workers.${key}`,
        title: `${title} (Both)`,
        saved: entry,
        fallback: (name: keyof UsageReserves) => {
          const [claude, codex] = USAGE_PROVIDERS.map((provider) => next(provider, name));
          return claude === codex ? String(claude) : `${String(claude)}/${String(codex)}`;
        },
      },
      ...USAGE_PROVIDERS.map((provider) => ({
        prefix: `workers.${key}.${provider}`,
        title: `${title} (${PROVIDER_LABELS[provider]})`,
        saved: entry[provider] ?? {},
        fallback: (name: keyof UsageReserves) => String(entry[name] ?? next(provider, name)),
      })),
    ];
  });
  return [...shared, ...own];
}

function slug(prefix: string): string {
  return prefix.replace(/[^A-Za-z0-9_-]+/g, "-");
}

function reserveInputs(line: ReserveLine, value: Value): string {
  return RESERVES.map(({ key, label, column }) => {
    const name = `${line.prefix}.${key}`;
    return `<td class="r" data-l="${column}"><input type="number" id="${escapeHtml(`f-reserve-${slug(line.prefix)}-${key}`)}" name="${escapeHtml(name)}" min="0" max="100" step="1" value="${escapeHtml(value(name, line.saved[key] === undefined ? "" : String(line.saved[key])))}" placeholder="${escapeHtml(line.fallback(key))}" aria-label="${escapeHtml(`${line.title} ${label}`)}"></td>`;
  }).join("");
}

function reserveHead(first: string): string {
  return `<colgroup><col><col class="n"><col class="n"><col class="n"></colgroup><thead><tr><th>${first}</th>${RESERVES.map(({ column }) => `<th class="r">${column}</th>`).join("")}<th></th></tr></thead>`;
}

/**
 * The Usage reserves section: the default for every account and each provider's in one table,
 * then a fold with the overrides for one account or worker. Only the overrides that are set
 * show once the page's script runs; the rest wait in a select to add one. Without the script,
 * every row shows.
 */
function reserveFields(
  config: FactoryConfig,
  workers: readonly Pick<WorkerView, "environmentId" | "label">[],
  value: Value,
): string {
  const { limits, providerReserves } = config.factory;
  const every = RESERVES.map(({ key, label, column }) => {
    const name = `limits.${key}`;
    return `<td class="r" data-l="${column}"><input type="number" id="f-${key}" name="${name}" min="0" max="100" step="1" value="${escapeHtml(value(name, String(limits[key])))}" aria-label="Every account ${escapeHtml(label)}" required></td>`;
  }).join("");
  const providers = USAGE_PROVIDERS.map((provider) => {
    const line: ReserveLine = {
      prefix: `providerReserves.${provider}`,
      title: PROVIDER_LABELS[provider],
      saved: providerReserves[provider] ?? {},
      fallback: (key) => String(limits[key]),
    };
    return `<tr><td><span class="title">${escapeHtml(line.title)}</span></td>${reserveInputs(line, value)}<td></td></tr>`;
  }).join("");
  const defaults = `<table class="form-t">${reserveHead("Applies to")}<tbody><tr><td><span class="title">Every account</span> <span class="muted">default</span></td>${every}<td></td></tr>${providers}</tbody></table><p class="note">A blank field uses the default.</p>`;
  const lines = overrideLines(config, workers);
  const isSet = (line: ReserveLine): boolean =>
    RESERVES.some(({ key }) => line.saved[key] !== undefined);
  const set = lines.filter(isSet).length;
  const rows = lines
    .map((line) => {
      const id = `override-${slug(line.prefix)}`;
      return `<tr${isSet(line) ? "" : " data-unset"} id="${escapeHtml(id)}"><td><span class="title">${escapeHtml(line.title)}</span></td>${reserveInputs(line, value)}<td class="r"><button type="button" class="link" data-remove-override hidden>Remove</button></td></tr>`;
    })
    .join("");
  const add = `<select data-add-override aria-label="Add an override" hidden><option value="">Add an override for...</option>${lines
    .filter((line) => !isSet(line))
    .map(
      (line) =>
        `<option value="${escapeHtml(`override-${slug(line.prefix)}`)}">${escapeHtml(line.title)}</option>`,
    )
    .join("")}</select>`;
  const overrides =
    lines.length === 0
      ? ""
      : fold(
          `Overrides for one account or worker (${String(set)} set)`,
          `<table class="form-t">${reserveHead("Account or worker")}<tbody>${rows}</tbody></table><div class="add-override">${add}</div><p class="note">Order of use: a worker&#39;s reserve for one provider, then for both, then its account&#39;s, then the provider&#39;s, then the default.</p>`,
          set > 0,
          "overrides",
        );
  return section({
    title: "Usage reserves",
    right:
      '<span class="r">% of a window kept back; no new thread starts below it &middot; <a href="/machines#accounts">Usage now</a></span>',
    id: "reserves",
    body: `${defaults}${overrides}`,
  });
}

/** Where the Factory tab's times are read: the host's zone, which schedules run in, and the viewer's. */
interface Zones {
  host: string;
  viewer: string;
  now: number;
}

/**
 * The Factory tab's fields, in the page's order: the thread limits, the usage reserves, triage
 * and research, the scheduled jobs, and the resource alerts. `triage` holds the triage alert and
 * suggestions, and `research` and `alerts` the sections their own modules draw.
 */
export function factoryFields(options: {
  config: FactoryConfig;
  submitted: URLSearchParams | undefined;
  workers: readonly Pick<WorkerView, "environmentId" | "label">[];
  zones: Zones;
  research: string;
  alerts: string;
}): string {
  const { config, submitted, workers, zones } = options;
  const { factory } = config;
  const value = valueFrom(submitted);
  const midnight = new Date(zones.now);
  midnight.setUTCHours(24, 0, 0, 0);
  const limits = NUMBERS.filter(({ key }) => !key.startsWith("reserve"))
    .map(({ key, label, hint }) =>
      numberSetting(
        `f-${key}`,
        `limits.${key}`,
        label,
        key === "startsPerDay"
          ? `All workers. The count resets at ${when(midnight.toISOString(), zones.now, true)}.`
          : escapeHtml(hint),
        value(`limits.${key}`, String(factory.limits[key])),
      ),
    )
    .join("");
  const suggestions = setting(
    "f-suggestions",
    "Suggestions on Triage",
    "Read each outside issue and survey finding, and suggest admitting, rejecting, or asking.",
    `<label class="check"><input type="checkbox" id="f-suggestions" name="suggestions" value="1"${
      (submitted === undefined ? factory.suggestions : submitted.get("suggestions") === "1")
        ? " checked"
        : ""
    }>On</label>`,
  );
  const alert = numberSetting(
    "f-triage-alert",
    "triageAlertMinutes",
    "Untriaged task alert, minutes",
    "When the lead leaves a task this long. 0 turns it off.",
    value("triageAlertMinutes", String(factory.triageAlertMinutes)),
  );
  const differ = !sameClock(zones);
  const jobs = ROLE_NAMES.flatMap((role) =>
    (config.roles[role].cron ?? []).map((job) => jobSetting(role, job, value, submitted, zones)),
  ).join("");
  return `${section({ title: "Limits", body: `<div class="grid2">${limits}</div>` })}${reserveFields(
    config,
    workers,
    value,
  )}${section({
    title: "Triage and research",
    body: `<div class="grid2">${suggestions}${alert}</div>${options.research}`,
  })}${
    jobs === ""
      ? ""
      : section({
          title: "Schedules",
          ...(differ
            ? {
                right: `<span class="r">Times are the host&#39;s, ${escapeHtml(zones.host)}.</span>`,
              }
            : {}),
          body: `<div class="grid2">${jobs}</div>`,
        })
  }${options.alerts}`;
}

/** Applies the Factory tab's form to a copy of `config`. Values the config itself rejects surface when the version is created. */
export function applyLimitsAndSchedules(
  config: FactoryConfig,
  form: URLSearchParams,
  workers: readonly Pick<WorkerView, "environmentId" | "label">[] = [],
): { config: FactoryConfig; errors: string[] } {
  const next = structuredClone(config);
  const errors: string[] = [];
  const whole = (name: string, label: string): number | undefined => {
    const text = (form.get(name) ?? "").trim();
    const value = Number(text);
    // Number("") is 0, and a limit of 0 stops every thread, so an empty field is refused.
    if (text === "" || !Number.isInteger(value) || value < 0) {
      errors.push(`${label}: give a whole number of 0 or more.`);
      return undefined;
    }
    return value;
  };
  for (const { key, full } of NUMBERS) {
    const value = whole(`limits.${key}`, full);
    if (value !== undefined) next.factory.limits[key] = value;
  }
  next.factory.accounts = Object.fromEntries(
    Object.entries(next.factory.accounts).map(
      ([name, { provider, home, workers: names, ...saved }]) => [
        name,
        {
          provider,
          home,
          workers: names,
          ...postedReserves(
            saved,
            `accounts.${name}`,
            `${PROVIDER_LABELS[provider]} account ${name}`,
            form,
            errors,
          ),
        },
      ],
    ),
  );
  const providerReserves: FactoryConfig["factory"]["providerReserves"] = {};
  for (const provider of USAGE_PROVIDERS) {
    const posted = postedReserves(
      next.factory.providerReserves[provider] ?? {},
      `providerReserves.${provider}`,
      `${PROVIDER_LABELS[provider]} default`,
      form,
      errors,
    );
    if (Object.keys(posted).length > 0) providerReserves[provider] = posted;
  }
  next.factory.providerReserves = providerReserves;
  const saved = Object.keys(config.factory.workers);
  const keys = new Set([
    ...saved,
    ...workers.flatMap((worker) => [worker.environmentId, worker.label]),
  ]);
  next.factory.workers = Object.fromEntries(
    [...keys].flatMap((key) => {
      const entry = next.factory.workers[key] ?? {};
      const title = workerEntryTitle(workers, saved, key);
      const reserves: WorkerReserves = postedReserves(entry, `workers.${key}`, title, form, errors);
      for (const provider of USAGE_PROVIDERS) {
        const posted = postedReserves(
          entry[provider] ?? {},
          `workers.${key}.${provider}`,
          `${title} ${PROVIDER_LABELS[provider]}`,
          form,
          errors,
        );
        if (Object.keys(posted).length > 0) reserves[provider] = posted;
      }
      return Object.keys(reserves).length === 0 ? [] : [[key, reserves]];
    }),
  );
  const triageAlert = whole("triageAlertMinutes", "Tell me after (minutes)");
  if (triageAlert !== undefined) next.factory.triageAlertMinutes = triageAlert;
  // An unticked box sends nothing, so its absence turns suggestions off.
  next.factory.suggestions = form.get("suggestions") === "1";
  for (const role of ROLE_NAMES) {
    for (const job of next.roles[role].cron ?? []) applyJob(role, job, form, errors);
  }
  return { config: next, errors };
}

/** An account's or worker's reserves as the form sets them: a blank field clears one, a missing field keeps it. */
function postedReserves(
  saved: UsageReserves,
  prefix: string,
  title: string,
  form: URLSearchParams,
  errors: string[],
): UsageReserves {
  const reserves: UsageReserves = {};
  for (const { key, label } of RESERVES) {
    const text = form.get(`${prefix}.${key}`)?.trim();
    const value = text === undefined ? saved[key] : text === "" ? undefined : Number(text);
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 100)) {
      errors.push(`${title}, ${label}: give a whole number from 0 to 100, or leave it blank.`);
    } else if (value !== undefined) {
      reserves[key] = value;
    }
  }
  return reserves;
}

/** The hour and minute of a schedule that runs once a day at a fixed minute; else undefined. */
function dailyClock(schedule: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule.trim());
  if (match === null) return undefined;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (minute > 59 || hour > 23) return undefined;
  return { hour, minute };
}

function hhmm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** The time of day, as HH:MM, of a schedule that runs once a day at a fixed minute; else undefined. */
function dailyTime(schedule: string): string | undefined {
  const clock = dailyClock(schedule);
  return clock === undefined ? undefined : hhmm(clock.hour, clock.minute);
}

const CUSTOM_HINT =
  "Replaces the time of day when filled in. Five cron fields (minute, hour, day of month, month, weekday), such as 30 2 * * *, or a form such as every 2h.";

const DAY_NAMES = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

/** Whether the viewer's clock reads the same as the host's, so schedules need no second time. */
function sameClock(zones: Zones): boolean {
  return wallClock(zones.now, zones.host) === wallClock(zones.now, zones.viewer);
}

/** "HH:MM" on the wall clock of `timeZone` at instant `ms`. */
function clockIn(ms: number, timeZone: string): string {
  return new Date(wallClock(ms, timeZone)).toISOString().slice(11, 16);
}

/** One value of a cron field, or undefined when it holds more or every value. */
function single(field: CronField): number | undefined {
  return !field.all && !field.last && field.values.length === 1 ? field.values[0] : undefined;
}

/**
 * A cron schedule in words, read in the host's zone, such as "Mondays at 03:00". Undefined for
 * a schedule these words do not cover, such as one that runs more than once a day.
 */
function cronWords(cron: Cron): string | undefined {
  const [minuteField, hourField, dom, month, weekday] = cron.fields;
  const minute = single(minuteField);
  const hour = single(hourField);
  if (minute === undefined || hour === undefined || !month.all || cron.nth.size > 0) {
    return undefined;
  }
  const at = `at ${hhmm(hour, minute)}`;
  if (dom.all && weekday.all) return `Every day ${at}`;
  if (dom.all && !weekday.last) {
    const days = [...new Set(weekday.values.map((day) => day % 7))].sort((x, y) => x - y);
    return `${sentenceList(days.map((day) => DAY_NAMES[day] ?? ""))} ${at}`;
  }
  const day = single(dom);
  if (day !== undefined && weekday.all) return `Day ${String(day)} of each month ${at}`;
  return undefined;
}

/**
 * When a job runs, as safe HTML: a daily time, or a custom schedule in words with its expression,
 * read in the host's zone. When the viewer's clock differs, a daily time adds the viewer's, and a
 * custom one gives its next run in the viewer's zone. A job that is off gives no next run.
 */
export function scheduleSummary(job: CronJob, zones: Zones): string {
  const on = job.enabled !== false;
  const cron = parseCron(job.schedule);
  const at = cron === undefined ? undefined : nextRun(cron, zones.host, zones.now);
  const yours = (ms: number): string => `${clockIn(ms, zones.viewer)} your time`;
  const clock = dailyClock(job.schedule);
  if (clock !== undefined) {
    const time = hhmm(clock.hour, clock.minute);
    return at === undefined || sameClock(zones)
      ? `Every day at ${time}.`
      : `Every day at ${time}, ${yours(at)}.`;
  }
  const expression = `<code>${escapeHtml(job.schedule)}</code>`;
  // An every form counts from when Hermes starts it, so it has no time of day.
  if (cron === undefined) return `A custom schedule (${expression}).`;
  const words = cronWords(cron);
  const said =
    words === undefined
      ? `A custom schedule (${expression}).`
      : `${words}, a custom schedule (${expression}).`;
  return on && at !== undefined
    ? `${said} Next run ${when(new Date(at).toISOString(), zones.now)}.`
    : said;
}

/**
 * A scheduled job's row: its On switch and, for a daily job, a 24-hour time. A custom schedule
 * shows in words with an Edit fold that holds it and a time of day to go back to.
 */
function jobSetting(
  role: string,
  job: CronJob,
  value: Value,
  submitted: URLSearchParams | undefined,
  zones: Zones,
): string {
  const id = `f-cron-${role}-${job.name}`;
  const base = `cron.${role}.${job.name}`;
  const label = `${role}: ${job.name}`;
  const time = dailyTime(job.schedule);
  const on = submitted === undefined ? job.enabled !== false : submitted.has(`${base}.on`);
  const custom = value(`${base}.custom`, time === undefined ? job.schedule : "");
  const daily = custom.trim() === "";
  const clock = `<input type="text" class="w-72" id="${escapeHtml(id)}" name="${escapeHtml(`${base}.time`)}" value="${escapeHtml(value(`${base}.time`, time ?? ""))}" inputmode="numeric" pattern="([01]?[0-9]|2[0-3]):[0-5][0-9]" placeholder="HH:MM" aria-label="${escapeHtml(`${label} time of day, 24-hour`)}">`;
  const customField = `<input type="text" class="w-220" name="${escapeHtml(`${base}.custom`)}" value="${escapeHtml(custom)}" aria-label="${escapeHtml(`${label} custom schedule`)}" placeholder="every 2h"><span class="hint">${escapeHtml(CUSTOM_HINT)}</span>`;
  const edit = fold(
    daily ? "Custom schedule" : "Edit",
    daily
      ? customField
      : `${customField}<label class="inline-field">Or a time of day${clock}</label>`,
    !daily && submitted !== undefined,
    "inline",
  );
  return setting(
    id,
    label,
    `${scheduleSummary(job, zones)} ${edit}`,
    `<span class="schedule">${checkbox(`${base}.on`, "On", { checked: on })}${daily ? clock : ""}</span>`,
  );
}

/** A custom schedule Hermes reads: five cron fields, or an every form. */
function customSchedule(text: string): boolean {
  return text.split(/\s+/).length === 5 || /^every \S+/.test(text);
}

/** Applies one job's fields. A form without them leaves the job as it is. */
function applyJob(role: string, job: CronJob, form: URLSearchParams, errors: string[]): void {
  const base = `cron.${role}.${job.name}`;
  if (!form.has(`${base}.time`) && !form.has(`${base}.custom`)) return;
  const label = `${role}: ${job.name}`;
  const on = form.has(`${base}.on`);
  const custom = (form.get(`${base}.custom`) ?? "").trim();
  const time = (form.get(`${base}.time`) ?? "").trim();
  let schedule: string | undefined;
  if (custom !== "") {
    if (customSchedule(custom)) schedule = custom;
    else
      errors.push(
        `${label}: write the custom schedule as five cron fields, such as 30 2 * * *, or as every 2h.`,
      );
  } else if (time !== "") {
    // A browser's time picker sends HH:MM, or HH:MM:SS when it shows seconds.
    const match = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(time);
    if (match === null) errors.push(`${label}: give a time of day as HH:MM, such as 02:30.`);
    else schedule = `${String(Number(match[2]))} ${String(Number(match[1]))} * * *`;
  } else if (on) {
    errors.push(`${label}: give a time of day, or a custom schedule.`);
  }
  if (schedule !== undefined) job.schedule = schedule;
  if (on) delete job.enabled;
  else job.enabled = false;
}

/**
 * The coding jobs, each a model setting that exists today. Implement and Review each run on the
 * factory instance of the provider chosen for them, and both may choose the same one. Their form
 * keys are the config slots that hold their choices. Housekeeping names one of the owner's
 * instances, whose provider its id names, and the save picks that instance from the provider
 * chosen, so every row shows the same controls.
 */
const JOBS = [
  { key: "claude", job: "Implement", does: "" },
  { key: "codex", job: "Review", does: "" },
  {
    key: "setup",
    job: "Housekeeping",
    does: "Deploys config to workers and signs them in, on each worker's Claude or Codex, with this model on its provider. Runs on your own T3 instance only for a worker's first deploy and first sign-in.",
  },
] as const;

type JobKey = (typeof JOBS)[number]["key"];

function choiceOf(
  config: FactoryConfig,
  key: JobKey,
  unavailable: readonly EffortProvider[],
): ModelChoice {
  return key === "setup" ? config.factory.setup : shownJob(config, key, unavailable).choice;
}

/**
 * What a coding job's row shows: the provider the job runs on and the model it runs there. A job
 * left on its default runs on the one provider the workers have signed in, when only one is, so
 * it shows that provider with the model the other job chose for it.
 */
function shownJob(
  config: FactoryConfig,
  key: "claude" | "codex",
  unavailable: readonly EffortProvider[],
): { provider: EffortProvider; choice: ModelChoice } {
  const job = slotJob(key);
  const signedIn =
    unavailable.length === 0 ? undefined : PROVIDERS.filter((each) => !unavailable.includes(each));
  const provider = jobProvider(config.factory, job, signedIn);
  const choice =
    provider === jobProvider(config.factory, job)
      ? jobChoice(config.factory, job)
      : modelFor(config.factory, job, provider);
  return { provider, choice };
}

/** The coding job whose choice a factory slot holds. */
function slotJob(key: "claude" | "codex"): FactoryJob {
  return key === "claude" ? "implement" : "review";
}

/** A provider named in a form, or undefined for any other text. */
function asProvider(text: string): EffortProvider | undefined {
  return PROVIDERS.find((provider) => provider === text);
}

/**
 * The options of a selector that follows its row's provider: every provider's values, each
 * marked with its provider, and only the chosen provider's shown. Sharing one list keeps every
 * row's choices the same. A saved or typed value the chosen provider lacks comes first in its
 * group, so the form shows it and saving keeps it or gets the config's refusal. A value of an
 * instance whose provider is not known gets a group of its own.
 */
function providerOptions(
  byProvider: Record<EffortProvider, readonly string[]>,
  provider: EffortProvider | undefined,
  current: string,
  extra: (value: string, group: EffortProvider | undefined) => string = () => "",
): string {
  const groups: [EffortProvider | "", readonly string[]][] = PROVIDERS.map((each) => {
    const values = byProvider[each];
    return [
      each,
      each === provider && current !== "" && !values.includes(current)
        ? [current, ...values]
        : values,
    ];
  });
  if (provider === undefined && current !== "") groups.unshift(["", [current]]);
  return groups
    .flatMap(([group, values]) => {
      const shown = group === (provider ?? "");
      return values.map(
        (value) =>
          `<option value="${escapeHtml(value)}" data-for="${group}"${extra(value, group === "" ? undefined : group)}${shown ? "" : " hidden disabled"}${shown && value === current ? " selected" : ""}>${escapeHtml(value)}</option>`,
      );
    })
    .join("");
}

/**
 * A job's provider selector, listing every provider in every row. A provider no worker has
 * signed in is disabled, unless the row already uses it, so the saved choice still shows and
 * saves back; a note above the rows says why. Another row's choice never limits this one. A
 * housekeeping instance of a provider the factory does not know shows as Other.
 */
function providerSelect(
  key: JobKey,
  job: string,
  provider: EffortProvider | undefined,
  unavailable: readonly EffortProvider[],
): string {
  const other = provider === undefined ? '<option value="" selected>Other</option>' : "";
  const options = PROVIDERS.map((each) => {
    const off = unavailable.includes(each);
    return `<option value="${each}"${off && each !== provider ? " disabled" : ""}${each === provider ? " selected" : ""}>${PROVIDER_LABELS[each]}</option>`;
  }).join("");
  return `<select name="${key}.provider" aria-label="${job} provider" data-provider>${other}${options}</select>`;
}

/**
 * A job's effort selector: the provider's levels only. A choice without effort shows its
 * model's default level chosen. The placeholder, which is disabled, shows only while no model
 * is chosen, such as just after the provider changes. With no provider it reads None.
 */
function effortSelect(
  key: string,
  job: string,
  provider: EffortProvider | undefined,
  model: string,
  saved: string,
): string {
  const current =
    saved === "" && provider !== undefined && model !== "" ? defaultEffort(provider, model) : saved;
  const levels = Object.fromEntries(PROVIDERS.map((each) => [each, EFFORT[each].levels])) as Record<
    EffortProvider,
    readonly string[]
  >;
  const text = provider === undefined ? "None" : "Select effort";
  return `<select class="effort" name="${key}.effort" aria-label="${job} effort" data-follows-provider data-effort-levels data-placeholder="Select effort" data-placeholder-none="None">${placeholderOption(text, current)}${providerOptions(levels, provider, current)}</select>`;
}

/**
 * A job's model selector: the models T3 offers for its provider. Each model names its default
 * level in `data-effort`, which the effort selector takes when the model changes.
 */
function modelChoice(
  key: string,
  job: string,
  provider: EffortProvider | undefined,
  current: string,
  required = true,
): string {
  return modelSelect(
    `${key}.model`,
    providerOptions(MODELS, provider, current, (value, group) =>
      group === undefined ? "" : ` data-effort="${escapeHtml(defaultEffort(group, value))}"`,
    ),
    current,
    ` aria-label="${job} model" data-follows-provider`,
    required,
  );
}

/**
 * A coding job's backup row: a provider selector that starts with None, and the model and
 * effort of the provider chosen. With None the row's model stays empty, so it is not required.
 */
function backupRow(
  config: FactoryConfig,
  key: "claude" | "codex",
  job: string,
  value: Value,
  unavailable: readonly EffortProvider[],
): string {
  const saved = jobBackup(config.factory, slotJob(key));
  const label = `${job} backup`;
  const name = `${key}.backup`;
  const provider = asProvider(value(`${name}.provider`, saved?.provider ?? ""));
  const modelName = provider === undefined ? "" : value(`${name}.model`, saved?.model ?? "");
  const effort = provider === undefined ? "" : value(`${name}.effort`, saved?.effort ?? "");
  const options = PROVIDERS.map((each) => {
    const off = unavailable.includes(each);
    return `<option value="${each}"${off && each !== provider ? " disabled" : ""}${each === provider ? " selected" : ""}>${PROVIDER_LABELS[each]}</option>`;
  }).join("");
  const providerChoice = `<select name="${name}.provider" aria-label="${label} provider" data-provider><option value=""${provider === undefined ? " selected" : ""}>None</option>${options}</select>`;
  const id = `backup-${key}`;
  const adder = `add-${id}`;
  const unset = provider === undefined ? " data-unset" : "";
  const remove = '<button type="button" class="link" data-remove-override hidden>Remove</button>';
  // The page's script hides an unset backup behind its Add row; without it the row shows None.
  return `<li class="row job" data-provider-row data-backup id="${id}" data-adder="${adder}"${unset}><div class="main"><span class="title">${label}</span><span class="subline">Used when ${job} runs out of usage.</span></div><div class="aside">${providerChoice}${modelChoice(name, label, provider, modelName, false)}${effortSelect(name, label, provider, modelName, effort)}${remove}</div></li><li class="row add-backup" id="${adder}" hidden><button type="button" class="link" data-add-row="${id}">Add ${/^[AEIOU]/.test(job) ? "an" : "a"} ${job} backup</button></li>`;
}

/**
 * The providers no enabled worker runs, while another provider is run. Before any worker has
 * signed in a provider nothing is known, so none is unavailable. A worker runs the providers the
 * worker manager says it does, the same ones its coding jobs follow, so the page shows each job
 * where the workers run it.
 */
export function unavailableProviders(
  workers: readonly Pick<WorkerView, "enabled" | "runnable">[],
): EffortProvider[] {
  const enabled = workers.filter((worker) => worker.enabled);
  const available = PROVIDERS.filter((provider) =>
    enabled.some((worker) => worker.runnable.includes(provider)),
  );
  return available.length === 0 ? [] : PROVIDERS.filter((each) => !available.includes(each));
}

/**
 * The Models tab's Coding section: a row per job, and each job's provider options in a fold.
 * `unavailable` lists the providers no worker can run, from `unavailableProviders`.
 */
export function codingModelsFields(
  config: FactoryConfig,
  submitted?: URLSearchParams,
  unavailable: readonly EffortProvider[] = [],
): string {
  const value = valueFrom(submitted);
  const rows = JOBS.map(({ key, job, does }) => {
    // A refused form shows the provider it chose, with that provider's choices.
    const provider =
      key === "setup"
        ? submitted?.has("setup.provider") === true
          ? asProvider(submitted.get("setup.provider") ?? "")
          : providerOfInstance(value("setup.instanceId", config.factory.setup.instanceId))
        : submitted?.has(`${key}.provider`) === true
          ? (asProvider(submitted.get(`${key}.provider`) ?? "") ??
            shownJob(config, key, unavailable).provider)
          : shownJob(config, key, unavailable).provider;
    const modelName = value(`${key}.model`, choiceOf(config, key, unavailable).model);
    const model = modelChoice(key, job, provider, modelName);
    const effort = effortSelect(
      key,
      job,
      provider,
      modelName,
      value(`${key}.effort`, choiceOf(config, key, unavailable).effort ?? ""),
    );
    const row = `<li class="row job" data-provider-row><div class="main"><span class="title">${job}</span>${does === "" ? "" : `<span class="subline">${does}</span>`}</div><div class="aside">${providerSelect(key, job, provider, unavailable)}${model}${effort}</div></li>`;
    return key === "setup" ? row : `${row}${backupRow(config, key, job, value, unavailable)}`;
  }).join("");
  const options = JOBS.map(({ key, job }) => {
    const saved = Object.entries(choiceOf(config, key, unavailable).options ?? {})
      .map(([id, option]) => `${id}=${optionText(option)}`)
      .join("\n");
    return setting(
      `f-${key}-options`,
      `${job} options`,
      "",
      `<textarea class="w-220" id="f-${key}-options" name="${key}.options" rows="2" placeholder="id=value">${escapeHtml(value(`${key}.options`, saved))}</textarea>`,
    );
  }).join("");
  return section({
    title: "Coding",
    right: '<span class="muted">run on workers</span>',
    body: `${
      unavailable.length === 0
        ? ""
        : `<p class="note">${unavailable.map((each) => PROVIDER_LABELS[each]).join(" and ")} is not signed in on any worker, so it is unavailable. Sign it in on <a href="/machines">Machines</a> to choose it.</p>`
    }<ul class="rows">${rows}</ul>${fold(
      "Provider options",
      `<p class="hint">T3 option ids, one id=value per line.</p>${options}`,
      // A refused form opens the fold, or what was typed there would be hidden.
      submitted !== undefined,
    )}`,
  });
}

/**
 * Applies the Models tab's form to a copy of `config`. `unavailable` is what the form was shown
 * with, so a row the owner left as shown saves back as it was.
 */
export function applyCodingModels(
  config: FactoryConfig,
  form: URLSearchParams,
  unavailable: readonly EffortProvider[] = [],
): { config: FactoryConfig; errors: string[] } {
  const next = structuredClone(config);
  const errors: string[] = [];
  for (const { key, job } of JOBS) {
    const saved = choiceOf(next, key, unavailable);
    const posted = form.get(`${key}.provider`);
    if (key !== "setup") {
      // What the page showed, before any row of this form changed the config.
      const shown = shownJob(config, key, unavailable);
      const savedProvider = shown.provider;
      // A form without the provider selector, such as one posted by a script, keeps the provider.
      const chosen = posted === null ? savedProvider : asProvider(posted);
      if (chosen === undefined) {
        errors.push(
          `${job} provider: choose ${PROVIDERS.map((each) => PROVIDER_LABELS[each]).join(" or ")}.`,
        );
        continue;
      }
      const savedChoice = shown.choice;
      const choice = model(form, key, job, errors, savedChoice, chosen);
      // The config checks effort against the provider saved with the choice.
      modelProblem(job, chosen, choice, savedChoice, chosen !== savedProvider, errors);
      const backup = backupChoice(form, key, job, jobBackup(config.factory, slotJob(key)), errors);
      // A job left on its default that the page shows on the one signed-in provider keeps its
      // default while its row is unchanged, so it moves back once the other provider signs in.
      const keep =
        next.factory.models[key].provider === undefined &&
        chosen === savedProvider &&
        chosen !== key &&
        isDeepStrictEqual(choice, savedChoice);
      // A row left on its slot's provider stays unwritten, so a two-provider config saved before
      // jobs could choose their provider reads back the same, and the job keeps following the
      // one provider a worker has signed in. A provider the owner picks, or the config already
      // names, is written, so the job runs on it whatever the workers sign in.
      const named = config.factory.models[key].provider === chosen;
      const changed = chosen !== savedProvider;
      const own: JobModelChoice = keep
        ? { ...next.factory.models[key] }
        : chosen === key && !named && !changed
          ? choice
          : { ...choice, provider: chosen };
      delete own.backup;
      next.factory.models[key] = backup === undefined ? own : { ...own, backup };
      continue;
    }
    const savedInstance = next.factory.setup.instanceId;
    const savedProvider = providerOfInstance(savedInstance);
    // The page sends no instance, so the save picks it. A script may still name one.
    const typed = (form.get("setup.instanceId") ?? "").trim();
    // A form without the provider selector, such as one posted by a script, follows the instance.
    const chosen =
      posted === null
        ? providerOfInstance(typed === "" ? savedInstance : typed)
        : asProvider(posted);
    // The saved instance stays while its provider is the one chosen, so a custom id is kept.
    const instanceId =
      typed !== ""
        ? typed
        : chosen === undefined || chosen === savedProvider
          ? savedInstance
          : (INSTANCES[chosen][0] ?? savedInstance);
    const named = providerOfInstance(instanceId);
    const choice = model(form, key, job, errors, saved, chosen);
    if (posted !== null && posted !== "" && chosen === undefined) {
      errors.push(
        `${job} provider: choose ${PROVIDERS.map((each) => PROVIDER_LABELS[each]).join(" or ")}.`,
      );
    } else if (chosen !== named) {
      errors.push(
        chosen === undefined
          ? `${job} provider instance: ${instanceId} is a ${PROVIDER_LABELS[named ?? "claude"]} instance, so choose that provider.`
          : `${job} provider instance: ${instanceId} is not a ${PROVIDER_LABELS[chosen]} instance.`,
      );
    }
    if (chosen !== undefined) {
      modelProblem(job, chosen, choice, saved, chosen !== savedProvider, errors);
      // The config checks effort against the instance's provider, which can differ from the one chosen.
      if (choice.effort !== undefined && !EFFORT[chosen].levels.includes(choice.effort)) {
        errors.push(`${job} effort: ${choice.effort} is not a ${PROVIDER_LABELS[chosen]} level.`);
      }
    }
    next.factory.setup = { ...choice, instanceId };
  }
  return { config: next, errors };
}

/**
 * The backup a job's row sets: none when its provider is None, and the saved one when the form
 * has no backup row, such as one posted by a script. The page has no options field for a
 * backup, so a backup that stays on its provider keeps the options the config gave it.
 */
function backupChoice(
  form: URLSearchParams,
  key: "claude" | "codex",
  job: string,
  saved: BackupModelChoice | undefined,
  errors: string[],
): BackupModelChoice | undefined {
  const name = `${key}.backup`;
  const posted = form.get(`${name}.provider`);
  if (posted === null) return saved;
  if (posted === "") return undefined;
  const label = `${job} backup`;
  const provider = asProvider(posted);
  if (provider === undefined) {
    errors.push(
      `${label} provider: choose None, ${PROVIDERS.map((each) => PROVIDER_LABELS[each]).join(", or ")}.`,
    );
    return saved;
  }
  const kept = saved?.provider === provider ? saved : undefined;
  const current: ModelChoice = kept ?? { model: "" };
  const choice = model(form, name, label, errors, current, provider);
  modelProblem(label, provider, choice, current, kept === undefined, errors);
  const options = form.has(`${name}.options`) ? choice.options : kept?.options;
  const { model: chosen, effort } = choice;
  return {
    provider,
    model: chosen,
    ...(options === undefined ? {} : { options }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/**
 * Refuses a model another provider lists, when the owner chose it or switched provider. A
 * model no provider lists passes, so one T3 adds later can still be set, and a saved choice
 * left untouched always saves back.
 */
function modelProblem(
  job: string,
  provider: EffortProvider,
  choice: ModelChoice,
  saved: ModelChoice,
  switched: boolean,
  errors: string[],
): void {
  if (!switched && choice.model === saved.model) return;
  const owner = PROVIDERS.find((each) => each !== provider && MODELS[each].includes(choice.model));
  if (owner !== undefined) {
    errors.push(
      `${job} model: ${choice.model} is a ${PROVIDER_LABELS[owner]} model, not a ${PROVIDER_LABELS[provider]} one.`,
    );
  }
}

function model(
  form: URLSearchParams,
  key: string,
  job: string,
  errors: string[],
  current: ModelChoice,
  provider: EffortProvider | undefined,
): ModelChoice {
  const name = (form.get(`${key}.model`) ?? "").trim();
  if (name === "") {
    errors.push(`${job} model: name one.`);
    return current;
  }
  const options: Record<string, string | boolean> = {};
  for (const line of (form.get(`${key}.options`) ?? "").split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    const at = text.indexOf("=");
    if (at <= 0) {
      errors.push(`${job} model options: write each as id=value, not ${text}.`);
      continue;
    }
    const value = text.slice(at + 1).trim();
    options[text.slice(0, at).trim()] = optionValue(value);
  }
  // A form without the selector, such as one posted by a script, keeps the saved effort.
  const posted = form.has(`${key}.effort`) ? (form.get(`${key}.effort`) ?? "").trim() : undefined;
  // The page preselects the model's default level for a choice without effort, so a form that
  // sends that level back for the same model leaves effort unset, as it was.
  const untouched =
    posted !== undefined &&
    current.effort === undefined &&
    name === current.model &&
    provider !== undefined &&
    posted === defaultEffort(provider, name);
  const effort = posted === undefined || untouched ? (current.effort ?? "") : posted;
  return {
    model: name,
    ...(Object.keys(options).length === 0 ? {} : { options }),
    // An empty effort leaves it unset, so the model runs at its own default as before.
    ...(effort === "" ? {} : { effort }),
  };
}

/** How an option shows in the form: a switch as true or false, and a string that would read as one, quoted. */
function optionText(value: string | boolean): string {
  if (typeof value === "boolean") return String(value);
  // Quoted whenever the bare text would read back differently: as a switch, as several lines, or trimmed.
  return value === "true" || value === "false" || /["\r\n]/.test(value) || value.trim() !== value
    ? JSON.stringify(value)
    : value;
}

/** An option from the form: true and false are switches, a quoted value is a string as written. */
function optionValue(text: string): string | boolean {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a quoted string after all; keep the text as written.
    }
  }
  return text;
}
