import { PLATFORM_NAMES, PLATFORMS, statusTarget, type PlatformState } from "../messaging.js";
import { CHART_METRICS } from "../factory/chart.js";
import {
  REPORT_KINDS,
  WEEKDAYS,
  describeWhen,
  makeSchedule,
  parseConversation,
  type ScheduledReport,
  type ScheduledReports,
} from "../factory/reports.js";
import { AT_ONCE, configPage, configTab, problems } from "./config-page.js";
import type { FactoryPages } from "./factory.js";
import {
  buttonLink,
  callout,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  input,
  lookup,
  menu,
  rowList,
  section,
  select,
  statusText,
  when,
  type Row,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import { SUGGEST_SCRIPT_TAG } from "./suggest.js";
import { zoneOf } from "./times.js";

const LIST = "/settings/reports";

/** The report types the form offers; a chart is one type per metric. */
const TYPES: readonly (readonly [value: string, label: string])[] = [
  ["factory_stats", "Factory stats"],
  ["usage_stats", "Usage and cost stats"],
  ...CHART_METRICS.map(
    (metric) => [`chart:${metric}`, `Chart: ${metric.replaceAll("_", " ")}`] as const,
  ),
  ["changelog", "Changelog of merged PRs"],
];

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const NOTICES: Record<string, string> = {
  created: "Report created",
  saved: "Report saved",
  deleted: "Report deleted",
};

/** A report's form fields, as the owner typed them or as a saved report fills them. */
interface Fields {
  type: string;
  window: string;
  scope: string;
  days: string[];
  time: string;
  timeZone: string;
  platform: string;
  chat: string;
}

function fieldsOf(report: ScheduledReport): Fields {
  const { request, schedule, conversation } = report;
  return {
    type: request.kind === "chart" ? `chart:${request.metric ?? ""}` : request.kind,
    window: request.window ?? "",
    scope: request.repo ?? "",
    days: [...schedule.days],
    time: schedule.time,
    timeZone: schedule.timeZone,
    platform: conversation.platform,
    chat: conversation.chat,
  };
}

function fieldsFrom(form: URLSearchParams): Fields {
  return {
    type: form.get("type") ?? "",
    window: form.get("window") ?? "",
    scope: form.get("scope") ?? "",
    days: form.getAll("days"),
    time: form.get("time") ?? "",
    timeZone: form.get("time_zone") ?? "",
    platform: form.get("platform") ?? "",
    chat: form.get("chat") ?? "",
  };
}

type Saved = Parameters<ScheduledReports["create"]>;

/** The report the fields describe, checked as the chat's tools check theirs; throws why it cannot be. */
function reportOf(fields: Fields): Saved {
  const [kind = "", metric] = fields.type.split(":");
  const known = REPORT_KINDS.find((each) => each === kind);
  const chart = CHART_METRICS.find((each) => each === metric);
  if (known === undefined || (known === "chart" && chart === undefined)) {
    throw new Error("Pick a report type.");
  }
  const repo = fields.scope.trim() === "" ? undefined : fields.scope.trim();
  const schedule = makeSchedule({
    days: WEEKDAYS.filter((day) => fields.days.includes(day)),
    time: fields.time,
    timeZone: fields.timeZone,
  });
  const conversation = parseConversation(`${fields.platform}:${fields.chat.trim()}`);
  return [
    conversation,
    {
      kind: known,
      metric: chart,
      window: fields.window.trim() === "" ? undefined : fields.window.trim(),
      repo,
      allProjects: known === "changelog" && repo === undefined ? true : undefined,
    },
    schedule,
  ];
}

function typeLabel(report: ScheduledReport): string {
  return lookup(Object.fromEntries(TYPES), fieldsOf(report).type) ?? report.request.kind;
}

function destination(report: ScheduledReport): string {
  return `${PLATFORMS[report.conversation.platform].label} ${report.conversation.chat}`;
}

function deleteId(report: ScheduledReport): string {
  return `delete-report-${String(report.id)}`;
}

/** The confirm Delete opens; it sits outside the menu, which hides its content when closed. */
function deleteDialog(report: ScheduledReport): string {
  return dialog({
    id: deleteId(report),
    title: `Delete report ${String(report.id)}`,
    body: `<p>Stop posting ${escapeHtml(typeLabel(report).toLowerCase())} to ${escapeHtml(destination(report))}?</p><p class="muted">Its next run is cancelled. This cannot be undone.</p>`,
    action: `${LIST}/${String(report.id)}/delete`,
    submit: "Delete report",
    danger: true,
  });
}

/** The Reports tab: the scheduled reports of every chat, made here or in the chat. */
export function reportRoutes(factory: FactoryPages): Route[] {
  const reports = factory.reports;
  const now = (): number => (factory.now ?? Date.now)();
  return [
    {
      method: "GET",
      path: /^\/settings\/reports$/,
      handle: (context) => {
        listTab(context);
      },
    },
    {
      method: "GET",
      path: /^\/settings\/reports\/new$/,
      handle: (context) => {
        formPage(context, undefined, undefined, undefined);
      },
    },
    {
      method: "POST",
      path: /^\/settings\/reports\/new$/,
      handle: (context) => save(context, undefined),
    },
    {
      method: "GET",
      path: /^\/settings\/reports\/(\d+)$/,
      handle: (context) => {
        const report = find(context);
        if (report !== undefined) formPage(context, report, undefined, undefined);
      },
    },
    {
      method: "POST",
      path: /^\/settings\/reports\/(\d+)$/,
      handle: (context) => {
        const report = find(context);
        return report === undefined ? undefined : save(context, report);
      },
    },
    {
      method: "POST",
      path: /^\/settings\/reports\/(\d+)\/delete$/,
      handle: (context) => {
        const report = find(context);
        if (report === undefined || reports === undefined) return;
        reports.delete(report.id);
        redirect(context.response, `${LIST}?notice=deleted`);
      },
    },
  ];

  /** The report the path names, or undefined after sending the page that says it is missing. */
  function find(context: RouteContext): ScheduledReport | undefined {
    const id = Number(context.params[0]);
    const read = context.store.read("the scheduled report", () => reports?.get(id));
    if (!read.ok) {
      context.storeDown("Reports");
      return undefined;
    }
    const report = read.value;
    if (report === undefined) {
      context.notFound(
        "Report not found",
        `There is no scheduled report ${String(id)}. <a href="${LIST}">See every report</a>.`,
      );
    }
    return report;
  }

  function listTab(context: RouteContext): void {
    if (reports === undefined) {
      configTab(factory, context, "reports", empty("This install has no scheduled reports."));
      return;
    }
    const all = context.store.read("the scheduled reports", () => reports.all());
    if (!all.ok) {
      configTab(factory, context, "reports", context.store.banner);
      return;
    }
    const notice = lookup(NOTICES, context.url.searchParams.get("notice"));
    const rows = all.value.map((report): Row => ({
      title: typeLabel(report),
      href: `${LIST}/${String(report.id)}`,
      sub: [
        escapeHtml(report.request.repo ?? "all projects"),
        escapeHtml(describeWhen(report.schedule)),
        escapeHtml(report.schedule.timeZone),
        `posts to ${escapeHtml(destination(report))}`,
        `next ${when(report.nextRunAt, now())}`,
        ...(report.lastError === null ? [] : [`last run: ${escapeHtml(report.lastError)}`]),
      ].join(" &middot; "),
      aside: `${report.lastError === null ? "" : statusText("bad", "Last run failed")}${buttonLink(`${LIST}/${String(report.id)}`, "Edit")}${menu(
        [{ label: "Delete", dialog: deleteId(report), danger: true }],
        `More actions for report ${String(report.id)}`,
      )}`,
    }));
    configTab(
      factory,
      context,
      "reports",
      `${notice === undefined ? "" : callout("info", notice)}<p class="tab-note">${AT_ONCE} Every report the chat or this page made, each posted on its own schedule.</p>${section(
        {
          title: "Scheduled reports",
          count: all.value.length,
          right: buttonLink(`${LIST}/new`, "New report", { variant: "primary" }),
          body:
            rows.length === 0
              ? empty("No scheduled reports. Make one here, or ask for one in the chat.")
              : rowList(rows),
        },
      )}${all.value.map(deleteDialog).join("")}`,
    );
  }

  async function save(context: RouteContext, report: ScheduledReport | undefined): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    if (reports === undefined) {
      redirect(context.response, LIST);
      return;
    }
    const fields = fieldsFrom(form);
    try {
      const parts = reportOf(fields);
      if (report === undefined) reports.create(...parts);
      else reports.update(report.id, ...parts);
    } catch (error) {
      formPage(context, report, fields, error instanceof Error ? error.message : String(error));
      return;
    }
    redirect(context.response, `${LIST}?notice=${report === undefined ? "created" : "saved"}`);
  }

  /** The chats the bot posts to on each connected platform, as suggestions for the chat field. */
  function connected(context: RouteContext): PlatformState[] {
    return context.store.value(
      "the chat connections",
      () =>
        factory.messaging?.ready() === true
          ? factory.messaging.states().filter((state) => state.connected)
          : [],
      [],
    );
  }

  function formPage(
    context: RouteContext,
    report: ScheduledReport | undefined,
    typed: Fields | undefined,
    error: string | undefined,
  ): void {
    const platforms = connected(context);
    const first = platforms[0];
    const fields: Fields = typed ??
      (report === undefined ? undefined : fieldsOf(report)) ?? {
        type: "factory_stats",
        window: "",
        scope: "",
        days: [...WEEKDAYS],
        time: "09:00",
        timeZone: zoneOf(context.request),
        platform: first?.platform ?? PLATFORM_NAMES[0],
        chat: first === undefined ? "" : (statusTarget(first) ?? ""),
      };
    const repos = Object.keys(factory.store.deployed()?.document.projects ?? {}).sort();
    const scopes =
      fields.scope === "" || repos.includes(fields.scope) ? repos : [fields.scope, ...repos];
    const chats = [
      ...new Set(
        platforms.flatMap((state) =>
          [state.status, state.home, state.request, ...state.reads].filter(
            (id): id is string => id !== undefined,
          ),
        ),
      ),
    ];
    const days = `<fieldset class="days"><legend>Days</legend><div class="day-checks">${WEEKDAYS.map(
      (day, index) =>
        `<label class="check"><input type="checkbox" name="days" value="${day}"${fields.days.includes(day) ? " checked" : ""}>${DAY_LABELS[index] ?? day}</label>`,
    ).join("")}</div><span class="hint">None ticked runs it every day.</span></fieldset>`;
    const title = report === undefined ? "New report" : `Report ${String(report.id)}`;
    const action = report === undefined ? `${LIST}/new` : `${LIST}/${String(report.id)}`;
    const form = `<form class="form" method="post" action="${action}">
${select("type", "Type", TYPES, fields.type)}
${select("scope", "Project", [["", "All projects"], ...scopes.map((repo) => [repo, repo] as const)], fields.scope, { hint: "A report of one project, or of every factory project." })}
${input("window", "Window (optional)", { value: fields.window, required: false, placeholder: "7d", hint: "How far back each run looks, such as 24h, 7d, or 30d. Empty is 24h for a changelog and 7d for the rest." })}
${days}
${input("time", "Time of day", { value: fields.time, placeholder: "09:00", hint: "HH:MM on a 24-hour clock, read in the time zone below." })}
${input("time_zone", "Time zone", { value: fields.timeZone, list: "zones", autocomplete: "off", hint: "An IANA time zone, such as Europe/Berlin. A new report starts with yours." })}
${select(
  "platform",
  "Platform",
  PLATFORM_NAMES.map((name) => [name, PLATFORMS[name].label] as const),
  fields.platform,
)}
${input("chat", "Channel or chat ID", { value: fields.chat, list: "chats", autocomplete: "off", hint: "Where it posts, such as the status channel on the Chat tab." })}
<datalist id="zones">${Intl.supportedValuesOf("timeZone")
      .map((zone) => `<option value="${escapeHtml(zone)}"></option>`)
      .join(
        "",
      )}</datalist><datalist id="chats">${chats.map((id) => `<option value="${escapeHtml(id)}"></option>`).join("")}</datalist>
<div class="savebar"><button type="submit" class="primary">${report === undefined ? "Create report" : "Save report"}</button>${report === undefined ? "" : dialogButton(deleteId(report), "Delete", { variant: "danger" })}<a href="${LIST}">Cancel</a></div>
</form>${report === undefined ? "" : deleteDialog(report)}${SUGGEST_SCRIPT_TAG}`;
    configPage(
      context,
      title,
      `${problems("Not saved", error === undefined ? undefined : [error])}${form}`,
      {
        status: error === undefined ? 200 : 400,
        crumbs: [["Settings", "/settings"], ["Reports", LIST], [title]],
        ...(report === undefined
          ? {}
          : { lede: `<span>Runs next ${when(report.nextRunAt, now())}</span>` }),
      },
    );
  }
}
