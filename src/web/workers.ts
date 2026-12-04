import type { ResourceAlertSettings, ResourceMachine } from "../config/resource-alerts.js";
import { duration, gib, type HostReadings, type ServiceStates } from "../host-health.js";
import { cpuPercent } from "../machine-use.js";
import { HOST_SOURCE, PERIODS, workerSource, type MetricSample } from "../metrics.js";
import type { Provider } from "../factory/tasks.js";
import type { Environment, Environments } from "../t3/adapter.js";
import { T3ToolError } from "../t3/connection.js";
import {
  TOOLS,
  gibText,
  resourceReadings,
  unavailableText,
  type Reading,
  type ResourceReadings,
  type ToolName,
  type WorkerFacts,
} from "../workers/facts.js";
import {
  taskReason,
  type InstanceState,
  type WorkerManager,
  type WorkerTask,
  type WorkerView,
} from "../workers/manager.js";
import {
  backTo,
  buttonLink,
  callout,
  dialog,
  empty,
  escapeHtml,
  externalLink,
  icon,
  loading,
  menu,
  postButton,
  statusText,
  when,
  type Crumb,
  type MenuItem,
  type StatusTone,
} from "./html.js";
import { redirect, sendJson, type Route, type RouteContext } from "./http.js";
import type { FactoryPages } from "./factory.js";
import {
  chartSeries,
  historyPath,
  hostCadence,
  resourceCharts,
  type ChartSeries,
  type MetricHistory,
} from "./history.js";
import { zoneOf } from "./times.js";
import { accountsSection } from "./usage.js";

export interface EnvironmentSource {
  environments(): Promise<Environments>;
  /**
   * The last answer T3 gave, without waiting, or undefined when there is none
   * or the last read failed. The sidebar counts machines from it, since no
   * page should wait on T3 for its badges.
   */
  latest?(): Environments | undefined;
}

/** What the Machines page needs to set workers up. */
interface WorkerControls {
  manager: WorkerManager;
}

/** What the Machines page reads besides T3's linked machines. */
interface MachinesOptions {
  source: EnvironmentSource;
  now?: (() => number) | undefined;
  /** Worker setup; without it the page lists the linked machines and their T3 links only. */
  workers?: WorkerControls | undefined;
  t3WaitMs?: number | undefined;
  usage?: FactoryPages["usage"] | undefined;
  /** The host's readings, which put the host first in the list. */
  host?: (() => HostReadings) | undefined;
  /** What systemd says of Hephaestus's services, for the host's row. */
  services?: (() => Promise<ServiceStates>) | undefined;
  /** The samples behind each open row's charts. */
  metrics?: MetricHistory | undefined;
  /** The deployed resource alerts, so a reading near its alert stands out. */
  thresholds?: (() => ResourceAlertSettings) | undefined;
}

const ACTIONS = [
  "enable",
  "disable",
  "deploy",
  "sign-in-claude",
  "sign-in-codex",
  "check",
  "add-label",
  "remove-label",
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A short reason that is safe to show: T3's error code, or a system error
 * code such as ECONNREFUSED. Upstream message text is left out, because it can
 * carry response bodies. The full error goes to the service log.
 */
function publicReason(error: unknown): string {
  console.error("T3 request failed", error);
  if (error instanceof T3ToolError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z_]+$/.test(code)) return code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof cause === "string" && /^[A-Z_]+$/.test(cause)) return cause;
  return "unknown error";
}

/**
 * An error's text when Hephaestus raised it itself, which tells the owner
 * what to do next. An error from T3, GitHub, or a command carries a cause or
 * a code, and only its short reason is shown.
 */
export function ownerReason(error: unknown): string {
  if (
    error instanceof Error &&
    !(error instanceof T3ToolError) &&
    error.cause === undefined &&
    (error as { code?: unknown }).code === undefined
  ) {
    return error.message;
  }
  return `T3 or GitHub failed (${publicReason(error)}). The service log has the details.`;
}

/** How often the page reloads while T3 has not answered, and once it shows live worker state. */
const LOADING_RELOAD_SECONDS = 5;
const RELOAD_SECONDS = 10;

const MACHINES_PATH = "/machines";

/** The key `?open=` takes for the host's row. */
const HOST_KEY = "host";

function machinesPage(
  context: RouteContext,
  status: number,
  body: string,
  options: { refreshSeconds?: number; lede?: string } = {},
): void {
  context.render("Machines", body, { status, section: "/machines", ...options });
}

/** The Machines page with one machine's row held open, which a reload would otherwise close. */
function rowPath(environmentId: string): string {
  return `${MACHINES_PATH}?open=${encodeURIComponent(environmentId)}`;
}

/** A path segment as the id it names. One that is not valid encoding names no machine, so it stays as sent. */
function pathPart(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return segment ?? "";
  }
}

function actionPath(environmentId: string, name: string): string {
  return `${MACHINES_PATH}/${encodeURIComponent(environmentId)}/${name}`;
}

type T3Read =
  { state: "ok"; value: Environments } | { state: "loading" } | { state: "error"; reason: string };

/** T3's linked environments, or loading when T3 has not answered within `waitMs`. */
export async function readEnvironments(source: EnvironmentSource, waitMs: number): Promise<T3Read> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T3Read>((resolve) => {
    timer = setTimeout(() => {
      resolve({ state: "loading" });
    }, waitMs);
  });
  const answer = source.environments().then(
    (value): T3Read => ({ state: "ok", value }),
    (error: unknown): T3Read => ({ state: "error", reason: publicReason(error) }),
  );
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Home warns this long before a link expires. */
const LINK_WARNING_MS = 7 * DAY_MS;

export function expiresIn(environment: Environment, now: number): string {
  const left = Date.parse(environment.expiresAt) - now;
  if (left <= 0) return "expired";
  const days = Math.floor(left / DAY_MS);
  return days === 1 ? "expires in 1 day" : `expires in ${String(days)} days`;
}

export function expiringSoon(environment: Environment, now: number): boolean {
  return Date.parse(environment.expiresAt) - now <= LINK_WARNING_MS;
}

/** Days left on a link, as the row's last column shows them, such as "26 d". */
function daysLeft(environment: Environment, now: number): string {
  const left = Date.parse(environment.expiresAt) - now;
  return left <= 0 ? "expired" : `${String(Math.floor(left / DAY_MS))} d`;
}

/** The Machines page: the host, then T3's linked machines, with worker setup when `workers` is given. */
export function workersRoutes(options: MachinesOptions): Route[] {
  const { source, workers, usage } = options;
  const now = options.now ?? Date.now;
  const t3WaitMs = options.t3WaitMs ?? 2000;
  /** The linked machine with this id, or undefined after the response says why there is none. */
  async function linked(
    context: RouteContext,
    environmentId: string,
  ): Promise<Environment | undefined> {
    let environment: Environment | undefined;
    try {
      environment = (await source.environments()).environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
    } catch (error) {
      machinesPage(context, 502, t3Callout(publicReason(error)));
      return undefined;
    }
    if (environment === undefined) {
      machinesPage(context, 404, empty("No such linked machine."));
    }
    return environment;
  }

  const workerRoutes: Route[] =
    workers === undefined
      ? []
      : [
          {
            // The steps take longer to read than the Machines page waits between reloads, so they have a page that stays put.
            method: "GET",
            path: /^\/machines\/([^/]+)\/sign-in-claude$/,
            handle: async (context) => {
              const environmentId = pathPart(context.params[0]);
              const environment = await linked(context, environmentId);
              if (environment === undefined) return;
              const back = backTo(context.url.searchParams.get("back"), rowPath(environmentId));
              const crumbs: Crumb[] = [
                ["Machines", MACHINES_PATH],
                [environment.label, rowPath(environmentId)],
                ["Sign in Claude"],
              ];
              context.render(
                "Sign in Claude",
                `<form method="post" action="${escapeHtml(actionPath(environmentId, "sign-in-claude"))}"><input type="hidden" name="back" value="${escapeHtml(back)}"><ol class="steps"><li>Press Start sign-in. Hephaestus starts a thread on the machine.</li><li>On any machine signed in to Claude, run <code>claude setup-token</code>.</li><li>In T3, open the thread "${CLAUDE_THREAD}" on ${escapeHtml(environment.label)} and paste the token there.</li><li>The Machines page shows Claude as signed in once the token is accepted.</li></ol><div class="savebar"><button type="submit" class="primary">Start sign-in</button>${buttonLink(back, "Cancel")}</div></form>`,
                { lede: `On ${escapeHtml(environment.label)}.`, section: "/machines", crumbs },
              );
            },
          },
          {
            method: "POST",
            path: /^\/machines\/([^/]+)\/([a-z-]+)$/,
            handle: async (context) => {
              const { response, params } = context;
              const environmentId = pathPart(params[0]);
              const action = params[1] ?? "";
              if (!(ACTIONS as readonly string[]).includes(action)) {
                machinesPage(context, 404, empty("No such action."));
                return;
              }
              const form = await context.form();
              if (form === undefined) return;
              const environment = await linked(context, environmentId);
              if (environment === undefined) return;
              const { manager } = workers;
              try {
                if (action === "enable" || action === "disable") {
                  manager.setEnabled(environmentId, environment.label, action === "enable");
                } else if (action === "deploy") await manager.deploy(environmentId);
                else if (action === "sign-in-claude")
                  await manager.startClaudeSignIn(environmentId);
                else if (action === "sign-in-codex") await manager.startCodexSignIn(environmentId);
                else if (action === "add-label")
                  manager.addLabel(environmentId, form.get("label") ?? "");
                else if (action === "remove-label")
                  manager.removeLabel(environmentId, form.get("label") ?? "");
                else await manager.startTests(environmentId);
              } catch (error) {
                machinesPage(
                  context,
                  409,
                  callout(
                    "err",
                    "That did not work",
                    escapeHtml(ownerReason(error)),
                    buttonLink(rowPath(environmentId), "Back to Machines"),
                  ),
                );
                return;
              }
              redirect(response, backTo(form.get("back"), rowPath(environmentId)));
            },
          },
        ];
  return [
    ...workerRoutes,
    {
      method: "GET",
      path: /^\/machines$/,
      handle: async (context) => {
        const { url, request } = context;
        const answer = await readEnvironments(source, t3WaitMs);
        // The host and its accounts are read here, not through T3, so they show whatever T3 answers.
        const t3 =
          answer.state === "loading"
            ? {
                status: 200,
                box: loading("Asking T3 for the linked machines..."),
                refreshSeconds: LOADING_RELOAD_SECONDS,
              }
            : answer.state === "error"
              ? { status: 502, box: t3Callout(answer.reason), refreshSeconds: RELOAD_SECONDS }
              : { status: 200, box: "", refreshSeconds: RELOAD_SECONDS };
        const environments = answer.state === "ok" ? answer.value.environments : [];
        let views: Map<string, WorkerView>;
        try {
          views = new Map(
            (workers?.manager.views() ?? []).map((view) => [view.environmentId, view]),
          );
        } catch (error) {
          console.error("Reading workers for the dashboard failed", error);
          machinesPage(
            context,
            503,
            callout(
              "err",
              "Hephaestus could not read its store",
              "Worker state is unknown, so worker actions are off. The service log has the error. Reload to try again.",
            ),
            { refreshSeconds: RELOAD_SECONDS },
          );
          return;
        }
        const host = options.host?.();
        if (host === undefined && answer.state !== "ok") {
          machinesPage(context, t3.status, t3.box, { refreshSeconds: t3.refreshSeconds });
          return;
        }
        if (environments.length === 0 && host === undefined) {
          machinesPage(
            context,
            200,
            empty(
              "No machine is linked to this host's T3 yet. Link one in T3, then use it as a worker here.",
            ),
            { refreshSeconds: RELOAD_SECONDS },
          );
          return;
        }
        const at = now();
        const named = url.searchParams.get("open");
        // Until one machine is a worker, the step to take is inside every row, so none starts closed.
        const noneYet =
          workers !== undefined &&
          !environments.some((environment) => views.get(environment.environmentId)?.enabled);
        const thresholds = options.thresholds?.();
        const charts = chartsFor(
          options.metrics,
          [
            ...(host === undefined ? [] : [{ source: HOST_SOURCE, cores: host.cores }]),
            ...environments.flatMap((environment) => {
              const view = views.get(environment.environmentId);
              return view?.enabled === true
                ? [
                    {
                      source: workerSource(environment.environmentId),
                      cores: view.facts?.resources?.cpu?.cores ?? null,
                    },
                  ]
                : [];
            }),
          ],
          at,
          zoneOf(request),
        );
        const rows = [
          ...(host === undefined
            ? []
            : [
                hostRow({
                  host,
                  services: await (options.services?.() ??
                    Promise.resolve({ service: null, hermesGateway: null })),
                  now: at,
                  open: named === HOST_KEY,
                  thresholds,
                  charts: charts.get(HOST_SOURCE),
                  cadence: options.metrics === undefined ? undefined : cadence(options.metrics),
                }),
              ]),
          ...environments.map((environment, index) =>
            machineRow({
              environment,
              view: views.get(environment.environmentId),
              controls: workers !== undefined,
              now: at,
              index,
              open: named === environment.environmentId || noneYet,
              noneYet,
              thresholds,
              charts: charts.get(workerSource(environment.environmentId)),
            }),
          ),
        ];
        const workerCount = environments.filter(
          (environment) => views.get(environment.environmentId)?.enabled === true,
        ).length;
        const others = environments.length - workerCount;
        const accounts = usage === undefined ? "" : accountsSection(usage, at);
        const held = usage === undefined ? 0 : usage.holds().length;
        const counts = [
          ...(host === undefined ? [] : ["the host"]),
          ...(answer.state !== "ok"
            ? []
            : workers === undefined
              ? [plural(environments.length, "linked machine")]
              : [
                  ...(workerCount === 0 ? [] : [plural(workerCount, "worker")]),
                  ...(others === 0 ? [] : [plural(others, "linked machine")]),
                ]),
        ].join(", ");
        const lede = `${escapeHtml(counts)}${
          accounts === ""
            ? ""
            : ` &middot; <a href="#accounts">Accounts</a>${held === 0 ? "" : ` <span class="t-you">${String(held)} held</span>`}`
        }`;
        machinesPage(
          context,
          t3.status,
          `${t3.box}<div class="mach">${machineHead()}${rows.join("")}</div><p class="foot muted">CPU load: 5-minute average as a percent of cores. Amber: within ${String(NEAR_ALERT)} points of its alert.</p>${accounts}`,
          { refreshSeconds: t3.refreshSeconds, lede },
        );
      },
    },
    {
      method: "GET",
      path: /^\/api\/environments$/,
      handle: async ({ response }) => {
        try {
          sendJson(response, 200, await source.environments());
        } catch (error) {
          sendJson(response, 502, { error: publicReason(error) });
        }
      },
    },
  ];
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** A bar turns amber this many points under its resource alert. */
const NEAR_ALERT = 5;

function cadence(metrics: MetricHistory): string | undefined {
  try {
    return hostCadence(metrics.settings());
  } catch {
    return undefined;
  }
}

/** Every listed machine's last 24 hours, read in one call; none when the samples cannot be read. */
function chartsFor(
  metrics: MetricHistory | undefined,
  machines: readonly { source: string; cores: number | null }[],
  now: number,
  zone: string,
): Map<string, string> {
  const charts = new Map<string, string>();
  if (metrics === undefined || machines.length === 0) return charts;
  let samples: Map<string, MetricSample[]>;
  let series: (found: MetricSample[]) => ChartSeries;
  try {
    const settings = metrics.settings();
    samples = metrics.samplesFor(
      machines.map((machine) => machine.source),
      new Date(now - PERIODS["24h"].ms),
      new Date(now),
    );
    series = (found) => chartSeries({ samples: found, period: "24h", now, zone, settings });
  } catch (error) {
    console.error("Reading resource samples for the Machines page failed", error);
    return charts;
  }
  for (const machine of machines) {
    charts.set(
      machine.source,
      resourceCharts(series(samples.get(machine.source) ?? []), machine.cores, "the machine"),
    );
  }
  return charts;
}

const COLUMNS = ["Machine", "Status", "CPU load", "Memory", "Disk", "Sign-ins"];

function machineHead(): string {
  return `<div class="mhead" aria-hidden="true">${COLUMNS.map((name) => `<span>${name}</span>`).join("")}<span class="r wide-only">Link expires</span></div>`;
}

/** The thread the Claude sign-in opens on the worker, as T3 lists it. */
const CLAUDE_THREAD = "Hephaestus: sign in Claude";

function t3Callout(reason: string): string {
  return callout(
    "err",
    "T3 could not be reached",
    `Linked machines and worker state are unknown until T3 answers (${escapeHtml(reason)}). Reload to try again.`,
    buttonLink(MACHINES_PATH, "Reload"),
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const PROVIDERS: readonly [Provider, string][] = [
  ["claude", "Claude"],
  ["codex", "Codex"],
];

/** What a factory instance needs, as a word after its name in the Sign-ins column. */
const SIGN_IN_WORDS: Record<InstanceState, readonly [StatusTone, string]> = {
  "signed-in": ["done", ""],
  "signed-out": ["you", "sign in"],
  checking: ["wait", "checking"],
  missing: ["you", "missing"],
  disabled: ["off", "off"],
  unknown: ["you", "not checked"],
  limited: ["you", "usage limit"],
};

/** One instance's sign-in, such as "Claude" with a check, or "Codex: sign in"; why a failed sign-in or check failed follows. */
function signIn(name: string, state: InstanceState, task: WorkerTask | undefined): string {
  const [tone, word] =
    task?.status === "running" && state !== "signed-in"
      ? (["wait", "signing in"] as const)
      : SIGN_IN_WORDS[state];
  return statusText(tone, word === "" ? name : `${name}: ${word}`);
}

/** The instances a worker runs, or that it lacks while the owner can act on them. */
function shownProviders(view: WorkerView): readonly [Provider, string][] {
  return PROVIDERS.filter(
    ([provider]) =>
      view.runnable.includes(provider) ||
      (view[provider] !== "missing" && view[provider] !== "disabled"),
  );
}

/** The providers whose instance waits on the owner to sign in. */
function needsSignIn(view: WorkerView): string[] {
  return shownProviders(view)
    .filter(([provider]) => view[provider] === "signed-out" || view[provider] === "unknown")
    .map(([, name]) => name);
}

/** Why a sign-in or check failed, under the facts. */
function taskProblems(view: WorkerView): string[] {
  const failed = (name: string, task: WorkerTask | undefined): string[] =>
    task?.status === "failed" ? [`${name} failed: ${taskReason(task)}`] : [];
  return [
    ...failed("Claude sign-in", view.tasks["claude-sign-in"]),
    ...failed("Claude check", view.tasks["test-claude"]),
    ...failed("Codex sign-in", view.tasks["codex-sign-in"]),
    ...failed("Codex check", view.tasks["test-codex"]),
  ];
}

/** A reading as a bar in a fixed-width column, amber within NEAR_ALERT points of its alert. */
function bar(value: number, threshold: number | undefined): string {
  const near = threshold !== undefined && threshold > 0 && value >= threshold - NEAR_ALERT;
  const shown = Math.round(value);
  return `<span class="meter${near ? " warn" : ""}"><span class="tr"><span class="fl" style="width:${String(Math.min(shown, 100))}%"></span></span>${String(shown)}%</span>`;
}

const DASH = '<span class="muted">-</span>';

interface Percents {
  cpu: number | undefined;
  memory: number | undefined;
  disk: number | undefined;
}

/** The three reading columns: bars, a dash for one that could not be read, or `none` across them. */
function readingCells(
  use: Percents,
  thresholds: Record<string, number> | undefined,
  none: string | undefined,
): string {
  if (none !== undefined) return `<span class="span3 muted">${none}</span>`;
  const cell = (value: number | undefined, threshold: number | undefined): string =>
    `<span class="cell">${value === undefined ? DASH : bar(value, threshold)}</span>`;
  return (
    cell(use.cpu, thresholds?.cpuPercent) +
    cell(use.memory, thresholds?.memoryPercent) +
    cell(use.disk, thresholds?.diskPercent)
  );
}

/** The readings on one line, for a phone, where the columns do not fit. */
function readingLine(use: Percents, thresholds: Record<string, number> | undefined): string {
  const part = (name: string, value: number | undefined, threshold: number | undefined): string => {
    if (value === undefined) return `${name} -`;
    const text = `${name} ${String(Math.round(value))}%`;
    return threshold !== undefined && threshold > 0 && value >= threshold - NEAR_ALERT
      ? `<span class="t-you">${text}</span>`
      : text;
  };
  return [
    part("load", use.cpu, thresholds?.cpuPercent),
    part("memory", use.memory, thresholds?.memoryPercent),
    part("disk", use.disk, thresholds?.diskPercent),
  ].join(" &middot; ");
}

function thresholdsOf(
  settings: ResourceAlertSettings | undefined,
  kind: ResourceMachine,
): Record<string, number> | undefined {
  return settings?.[kind];
}

/** A summary line: the + or - and name with its subline, then the columns. */
function summaryLine(parts: {
  name: string;
  sub: string;
  narrow?: string;
  status: string;
  cells: string;
}): string {
  return `<summary><span class="who"><span class="title">${escapeHtml(parts.name)}</span><span class="subline">${parts.sub}</span>${parts.narrow === undefined || parts.narrow === "" ? "" : `<span class="subline narrow">${parts.narrow}</span>`}</span><span class="state">${parts.status}</span>${parts.cells}</summary>`;
}

/** The charts under an open row and the link to the machine's longer history. */
function chartsBlock(charts: string | undefined, history: string): string {
  return charts === undefined
    ? ""
    : `<div class="mcharts">${charts}<a href="${escapeHtml(historyPath(history, "7d"))}">7 and 30 days, and the table</a></div>`;
}

/** What systemd says of a unit, in the tone the dashboard gives that state. */
function serviceState(name: string, state: string | null): string {
  if (state === null) return statusText("off", `${name}: unknown`);
  const tone: StatusTone =
    state === "active"
      ? "done"
      : state === "inactive"
        ? "off"
        : ["activating", "reloading", "deactivating"].includes(state)
          ? "wait"
          : "bad";
  return statusText(tone, state === "active" ? name : `${name}: ${state}`);
}

const UNREAD = '<span class="muted">Could not be read</span>';

/** The host's row: its service's state, readings, and, open, its services, numbers, and charts. */
function hostRow(row: {
  host: HostReadings;
  services: ServiceStates;
  now: number;
  open: boolean;
  thresholds: ResourceAlertSettings | undefined;
  charts: string | undefined;
  cadence: string | undefined;
}): string {
  const { host, services } = row;
  const limits = thresholdsOf(row.thresholds, "host");
  const use: Percents = {
    cpu: cpuPercent(host.load, host.cores),
    memory: host.memory?.usedPercent,
    disk: host.disk?.usedPercent,
  };
  const state = services.service;
  const status =
    state === "active"
      ? statusText("done", "Active")
      : state === null
        ? statusText("off", "Service state unknown")
        : statusText(state === "inactive" ? "off" : "bad", capitalize(state));
  const load = host.load;
  const pairs: [string, string][] = [
    [
      "Services",
      `${serviceState("Hephaestus", services.service)} ${serviceState("Hermes gateway", services.hermesGateway)}`,
    ],
    ["Address", host.addresses === null ? UNREAD : escapeHtml(host.addresses.join(", "))],
    ["Uptime", host.uptimeSeconds === null ? UNREAD : duration(host.uptimeSeconds)],
    [
      "CPU",
      host.cores === null && load === null
        ? UNREAD
        : [
            host.cores === null ? "cores could not be read" : plural(host.cores, "core"),
            load === null
              ? "load could not be read"
              : `load ${load.oneMinute.toFixed(2)}, ${load.fiveMinutes.toFixed(2)}, ${load.fifteenMinutes.toFixed(2)} (1, 5, 15 min)`,
          ].join(", "),
    ],
    [
      "Memory",
      host.memory === null
        ? UNREAD
        : `${gib(host.memory.usedBytes)} of ${gib(host.memory.totalBytes)} GiB, ${gib(host.memory.freeBytes)} GiB free`,
    ],
    [
      "Disk",
      host.disk === null
        ? UNREAD
        : `${gib(host.disk.totalBytes - host.disk.freeBytes)} of ${gib(host.disk.totalBytes)} GiB, ${gib(host.disk.freeBytes)} GiB free`,
    ],
    ...(row.cadence === undefined
      ? []
      : ([["Readings", `<span class="muted">now; ${escapeHtml(row.cadence)}</span>`]] as [
          string,
          string,
        ][])),
  ];
  return `<details class="xrow mrow"${row.open ? " open" : ""}>${summaryLine({
    name: host.name ?? "The host",
    sub: `host${host.os === null ? "" : ` &middot; ${escapeHtml(host.os)}`}`,
    narrow: readingLine(use, limits),
    status,
    cells: `${readingCells(use, limits, undefined)}<span class="cell">${DASH}</span><span class="cell r wide-only">${DASH}</span>`,
  })}<div class="xbody">${facts(pairs)}${chartsBlock(row.charts, "/host/history")}</div></details>`;
}

/** Two columns of facts, which fold to one on a narrow screen. */
function facts(pairs: readonly [string, string][]): string {
  return `<dl class="kv two">${pairs.map(([term, value]) => `<dt>${escapeHtml(term)}</dt><dd>${value}</dd>`).join("")}</dl>`;
}

/** The OS and architecture on one line, such as "Ubuntu 24.04 (x86_64)", or undefined when neither was reported. */
function systemLine(facts: WorkerFacts | null): string | undefined {
  if (facts === null) return undefined;
  const os = [facts.os.name, facts.os.version].filter((part) => part !== null).join(" ");
  if (os === "" && facts.arch === null) return undefined;
  const arch = facts.arch === null ? "" : os === "" ? facts.arch : ` (${facts.arch})`;
  return `${os === "" ? "OS not reported, " : os}${arch}`;
}

const NOT_REPORTED = '<span class="muted">Not reported</span>';

/** The OS, then the machine's size from its last report: cores, memory, and disk. */
function systemFact(facts: WorkerFacts | null): string {
  const line = systemLine(facts);
  if (facts === null || line === undefined) return NOT_REPORTED;
  const resources = facts.resources;
  const size = [
    resources?.cpu?.cores === undefined || resources.cpu.cores === null
      ? ""
      : plural(resources.cpu.cores, "core"),
    resources?.memory === undefined || resources.memory === null
      ? ""
      : `${gibText(resources.memory.totalBytes)} memory`,
    resources?.disk === undefined || resources.disk === null
      ? ""
      : `${gibText(resources.disk.totalBytes)} disk`,
  ].filter((part) => part !== "");
  return escapeHtml([line, ...size].join(", "));
}

/** A report whose addresses were all loopback or link-local differs from one that sent none. */
function addressFact(facts: WorkerFacts | null): string {
  const addresses = facts?.addresses;
  if (addresses === undefined) return NOT_REPORTED;
  return addresses.length === 0
    ? '<span class="muted">None found</span>'
    : escapeHtml(addresses.join(", "));
}

/** The tools found with their versions, then those the worker lacks and those it did not report. */
function toolFacts(facts: WorkerFacts | null): string {
  if (facts === null) return NOT_REPORTED;
  const names = Object.keys(TOOLS) as ToolName[];
  const found = names.flatMap((name) => {
    const fact = facts.tools[name];
    return fact?.present === true
      ? [fact.version === null ? TOOLS[name] : `${TOOLS[name]} ${fact.version}`]
      : [];
  });
  const absent = names.filter((name) => facts.tools[name]?.present === false);
  const unknown = names.filter((name) => facts.tools[name] === undefined);
  const note = (label: string, list: ToolName[]): string =>
    list.length === 0
      ? ""
      : ` <span class="muted">(${label} ${escapeHtml(list.map((name) => TOOLS[name]).join(", "))})</span>`;
  return `${found.length === 0 ? "None found" : escapeHtml(found.join(", "))}${note("no", absent)}${note("not reported:", unknown)}`;
}

/** A reading's value, or why there is none; never a stale value. */
function readingFact<T>(reading: Reading<T>, text: (value: T) => string, now: number): string {
  return reading.available
    ? escapeHtml(text(reading.value))
    : `<span class="muted">${capitalize(unavailableText(reading.reason, reading.lastReportAt, (iso) => when(iso, now)))}</span>`;
}

/** The owner's labels, and an Edit fold that removes one or adds one. */
function labelFacts(id: string, labels: readonly string[]): string {
  const chips =
    labels.length === 0
      ? '<span class="muted">none</span>'
      : labels.map((label) => `<span class="chip">${escapeHtml(label)}</span>`).join(" ");
  const remove = labels
    .map(
      (label) =>
        `<form class="inline" method="post" action="${escapeHtml(actionPath(id, "remove-label"))}"><input type="hidden" name="label" value="${escapeHtml(label)}"><button type="submit" class="chip-x" aria-label="Remove label ${escapeHtml(label)}"><span class="chip">${escapeHtml(label)}</span>${icon("x")}</button></form>`,
    )
    .join("");
  return `<div class="chips">${chips}<details class="edit"><summary class="link">Edit</summary><div class="chips">${remove}<form class="inline chip-add" method="post" action="${escapeHtml(actionPath(id, "add-label"))}"><input type="text" name="label" maxlength="40" required aria-label="New label" placeholder="Such as gpu"><button type="submit">Add label</button></form></div></details></div>`;
}

interface MachineRow {
  environment: Environment;
  view: WorkerView | undefined;
  /** Whether worker setup is available, so the row shows worker state and actions. */
  controls: boolean;
  now: number;
  /** The row's place on the page, for the ids of its dialogs. */
  index: number;
  open: boolean;
  /** No machine is a worker yet, so making one is the page's first step. */
  noneYet: boolean;
  thresholds: ResourceAlertSettings | undefined;
  charts: string | undefined;
}

/** Why none of a worker's readings shows, across the three reading columns; undefined when one does. */
function noReadings(readings: ResourceReadings, now: number): string | undefined {
  const all = [readings.cpu, readings.memory, readings.disk];
  if (all.some((reading) => reading.available)) return undefined;
  const first = readings.cpu;
  if (first.available) return undefined;
  const last = first.lastReportAt;
  if (first.reason === "offline") {
    return last === null ? "no readings" : `since ${when(last, now, true)}, no readings`;
  }
  return unavailableText(first.reason, last, (iso) => when(iso, now, true));
}

/** One linked machine: its state on the summary line, and its facts and actions inside. */
function machineRow(row: MachineRow): string {
  const { environment, view, now } = row;
  const id = environment.environmentId;
  const soon = expiringSoon(environment, now);
  const expiry = expiresIn(environment, now);
  const reachable = environment.reachable;
  const linkCell = soon
    ? `<span class="t-you">${daysLeft(environment, now)}</span>`
    : daysLeft(environment, now);
  const linkNote = soon
    ? `<span class="t-you narrow-link"> &middot; link ${escapeHtml(daysLeft(environment, now))}</span>`
    : "";

  if (view?.enabled !== true) {
    const status = !reachable
      ? statusText("bad", "Unreachable")
      : row.controls
        ? statusText("off", "Reachable, not a worker")
        : statusText("done", "Reachable");
    const make = row.controls
      ? postButton(
          actionPath(id, "enable"),
          "Make worker",
          row.noneYet ? { variant: "primary" } : {},
        )
      : "";
    const pairs: [string, string][] = [["T3 link", linkFact(environment, expiry, now)]];
    return `<details class="xrow mrow"${row.open ? " open" : ""}>${summaryLine({
      name: environment.label,
      sub: `linked machine${linkNote}`,
      narrow: make,
      status,
      cells: `<span class="span3"></span><span class="span2 r">${make === "" ? linkCell : make}</span>`,
    })}<div class="xbody">${soon ? linkCallout(expiry) : ""}${facts(pairs)}</div></details>`;
  }

  const readings = resourceReadings(view.facts, now, { offline: !reachable });
  const limits = thresholdsOf(row.thresholds, "workers");
  const use: Percents = {
    cpu: readings.cpu.available
      ? cpuPercent(readings.cpu.value.load, readings.cpu.value.cores)
      : undefined,
    memory: readings.memory.available ? readings.memory.value.usedPercent : undefined,
    disk: readings.disk.available ? readings.disk.value.usedPercent : undefined,
  };
  const none = noReadings(readings, now);
  const status = !reachable
    ? statusText("bad", "Unreachable")
    : expiry === "expired"
      ? statusText("bad", "Link expired")
      : view.ready
        ? statusText("done", "Ready")
        : view.ownerStep
          ? statusText("you", "Needs you")
          : statusText("wait", "Setting up");
  const signIns = shownProviders(view)
    .map(([provider, name]) =>
      signIn(
        name,
        view[provider],
        view.tasks[provider === "claude" ? "claude-sign-in" : "codex-sign-in"],
      ),
    )
    .join("");
  const system = systemLine(view.facts);
  const waiting = needsSignIn(view);

  const notes: string[] = [];
  if (!reachable || soon) notes.push(problemCallout(environment, view, expiry, waiting, now));
  const claude = view.tasks["claude-sign-in"];
  const codex = view.tasks["codex-sign-in"];
  if (codex?.status === "running") {
    notes.push(
      typeof codex.detail.code === "string" && typeof codex.detail.url === "string"
        ? callout(
            "warn",
            "Approve the Codex sign-in",
            `Open ${externalLink(codex.detail.url, codex.detail.url)} and enter this code within 15 minutes. This page updates when it is approved.<br><span class="code-big">${escapeHtml(codex.detail.code)}</span>`,
          )
        : callout(
            "info",
            "Waiting for the Codex sign-in code",
            "The code shows here once the sign-in thread prints it.",
          ),
    );
  }
  if (claude?.status === "running") {
    notes.push(
      callout(
        "warn",
        "Paste the Claude token in T3",
        `Open the thread "${CLAUDE_THREAD}" on ${escapeHtml(environment.label)} in T3 and paste the token that <code>claude setup-token</code> prints.`,
      ),
    );
  }

  const stopId = `stop-${String(row.index)}`;
  const stop: MenuItem = { label: "Stop using as a worker", dialog: stopId, danger: true };
  const dialogs = row.controls
    ? dialog({
        id: stopId,
        title: "Stop using worker",
        body: `<p>Stop using <strong>${escapeHtml(environment.label)}</strong> as a worker?</p><p class="muted">No new thread starts on it. Its factory setup stays in place, so you can use it again later.</p>`,
        action: actionPath(id, "disable"),
        submit: "Stop using",
        danger: true,
      })
    : "";
  let actions = "";
  if (row.controls && !reachable) {
    actions = `<button type="button" disabled>Deploy config</button><span class="muted">Waits until ${escapeHtml(environment.label)} answers.</span>${menu([stop], `More actions for ${environment.label}`)}`;
  } else if (row.controls) {
    const claudePath = `${actionPath(id, "sign-in-claude")}?back=${encodeURIComponent(rowPath(id))}`;
    const needs = (state: InstanceState, task: WorkerTask | undefined): boolean =>
      state !== "signed-in" &&
      state !== "checking" &&
      state !== "limited" &&
      task?.status !== "running";
    const buttons: string[] = [];
    const more: MenuItem[] = [];
    // A sign-in that is running cannot be started again, so it has no button; the callout above is its next step.
    // Each sign-in opens a step of its own rather than finishing in one click, so neither is primary.
    if (needs(view.claude, claude)) {
      buttons.push(buttonLink(claudePath, "Sign in Claude"));
    } else if (claude?.status !== "running") {
      more.push({ label: "Sign in Claude again", href: claudePath });
    }
    if (needs(view.codex, codex)) {
      buttons.push(
        postButton(
          actionPath(id, "sign-in-codex"),
          codex?.status === "failed" ? "Restart Codex sign-in" : "Sign in Codex",
        ),
      );
    } else if (codex?.status !== "running") {
      more.push({ label: "Sign in Codex again", action: actionPath(id, "sign-in-codex") });
    }
    more.push(stop);
    actions = `${buttons.join("")}${postButton(actionPath(id, "deploy"), "Deploy config")}${postButton(actionPath(id, "check"), "Check sign-in")}${menu(more, `More actions for ${environment.label}`)}`;
  }

  const reported = view.facts?.resources === undefined ? null : view.facts.at;
  // An unreachable worker's callout gives its last report, so its readings are left out here.
  const live: [string, string][] = reachable
    ? [
        ["CPU", readingFact(readings.cpu, (cpu) => loadText(cpu.load), now)],
        [
          "Free",
          readings.memory.available || readings.disk.available
            ? escapeHtml(
                [
                  readings.memory.available
                    ? `${gibText(readings.memory.value.availableBytes)} memory`
                    : "",
                  readings.disk.available ? `${gibText(readings.disk.value.freeBytes)} disk` : "",
                ]
                  .filter((part) => part !== "")
                  .join(", "),
              )
            : readingFact(readings.memory, () => "", now),
        ],
      ]
    : [];
  const pairs: [string, string][] = [
    ["System", systemFact(view.facts)],
    ["Address", addressFact(view.facts)],
    ...live,
    ["Tools", toolFacts(view.facts)],
    [
      "Config",
      view.deployedVersion === null ? "none deployed" : `v${String(view.deployedVersion)} deployed`,
    ],
    ...(view.blocker === undefined || !reachable
      ? []
      : ([["Next step", escapeHtml(view.blocker)]] as [string, string][])),
    ["T3 link", linkFact(environment, expiry, now)],
    ...(row.controls ? ([["Labels", labelFacts(id, view.ownerLabels)]] as [string, string][]) : []),
    ...(reachable
      ? ([
          [
            "Readings",
            reported === null
              ? '<span class="muted">not reported yet</span>'
              : `<span class="muted">${when(reported, now, true)}, about every 30 minutes</span>`,
          ],
        ] as [string, string][])
      : []),
  ];
  const problems = taskProblems(view)
    .map((problem) => `<p class="t-bad">${escapeHtml(problem)}</p>`)
    .join("");
  // A phone gets the readings on one line, then the link near its end and the sign-ins.
  const shown = shownProviders(view);
  const signedIn = shown
    .filter(([provider]) => view[provider] === "signed-in")
    .map(([, name]) => name);
  const narrow = [
    none ?? readingLine(use, limits),
    [
      ...(soon ? [`<span class="t-you">link ${escapeHtml(expiry)}</span>`] : []),
      ...shown
        .filter(([provider]) => view[provider] !== "signed-in")
        .map(
          ([provider, name]) =>
            `<span class="t-you">${name}: ${SIGN_IN_WORDS[view[provider]][1]}</span>`,
        ),
      ...(signedIn.length === 0 ? [] : [`${signedIn.join(" and ")} signed in`]),
    ].join(" &middot; "),
  ]
    .filter((part) => part !== "")
    .join("<br>");
  return `<details class="xrow mrow"${row.open ? " open" : ""}>${summaryLine({
    name: environment.label,
    sub: `worker${system === undefined ? "" : ` &middot; ${escapeHtml(system.replace(/ \([^)]*\)$/, ""))}`}${linkNote}`,
    narrow,
    status,
    cells: `${readingCells(use, limits, none)}<span class="cell signs">${signIns === "" ? DASH : signIns}</span><span class="cell r wide-only">${linkCell}</span>`,
  })}<div class="xbody">${notes.join("")}${actions === "" ? "" : `<div class="macts">${actions}</div>`}${facts(pairs)}${problems}${chartsBlock(row.charts, `${MACHINES_PATH}/${encodeURIComponent(id)}/history`)}</div></details>${dialogs}`;
}

function loadText(load: {
  oneMinute: number;
  fiveMinutes: number;
  fifteenMinutes: number;
}): string {
  return `load ${load.oneMinute.toFixed(2)}, ${load.fiveMinutes.toFixed(2)}, ${load.fifteenMinutes.toFixed(2)} (1, 5, 15 min)`;
}

/** The link's id, access, and expiry on one line. */
function linkFact(environment: Environment, expiry: string, now: number): string {
  return [
    escapeHtml(environment.environmentId),
    escapeHtml(environment.access.replace(/-/g, " ")),
    expiry === "expired" ? "expired" : `expires ${when(environment.expiresAt, now)}`,
    ...(environment.lastCallFailed ? ["last call failed"] : []),
  ].join(", ");
}

function linkCallout(expiry: string): string {
  return callout(
    "warn",
    expiry === "expired" ? "The T3 link expired" : `The T3 link ${expiry}`,
    "Link the machine again in T3. Hephaestus reaches a worker only through that link.",
  );
}

/** One box for every problem of an unreachable worker or one whose link runs out, with the fixes in the order to make them. */
function problemCallout(
  environment: Environment,
  view: WorkerView,
  expiry: string,
  waiting: string[],
  now: number,
): string {
  const soon = expiringSoon(environment, now);
  const title = [
    ...(environment.reachable ? [] : ["unreachable"]),
    ...(soon ? [expiry === "expired" ? "link expired" : `link ${expiry}`] : []),
    ...waiting.map((name) => `${name} not signed in`),
  ].join(", ");
  const last = view.facts?.at;
  const sentences = [
    ...(environment.reachable || last === undefined ? [] : [`Last report ${when(last, now)}.`]),
    soon
      ? expiry === "expired"
        ? "Link the machine again in T3."
        : `Link the machine again in T3 before ${when(environment.expiresAt, now)}.`
      : "Link the machine again in T3 if it does not answer soon.",
    "Hephaestus reaches a worker only through that link.",
    ...(waiting.length === 0 || environment.reachable
      ? []
      : [`Once it answers, sign ${waiting.join(" and ")} in.`]),
  ];
  return callout("warn", capitalize(title), sentences.join(" "));
}
