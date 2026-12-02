import type { MetricsSettings } from "../config/metrics.js";
import {
  HOST_SOURCE,
  PERIODS,
  bucketSamples,
  isPeriod,
  workerSource,
  type MetricPoint,
  type MetricSample,
  type Period,
} from "../metrics.js";
import { WORKER_USAGE_MS } from "../workers/manager.js";
import { line, tableFold } from "./charts.js";
import { CHART_TIP_SCRIPT_TAG } from "./chart-tip.js";
import type { FactoryPages } from "./factory.js";
import { callout, empty, escapeHtml, layout, pageHead, section, segmented } from "./html.js";
import { sendHtml, sendJson, type Route } from "./http.js";

/** The stored samples and the settings they were taken with. */
export interface MetricHistory {
  settings(): MetricsSettings;
  samples(source: string, since: Date, until: Date): MetricSample[];
}

const PERIOD_NAMES = Object.keys(PERIODS) as Period[];
const DEFAULT_PERIOD = PERIOD_NAMES[0] ?? "24h";

/** The period a page's address names, or the default for none or one it does not know. */
export function pagePeriod(url: URL): Period {
  const value = url.searchParams.get("period");
  return isPeriod(value) ? value : DEFAULT_PERIOD;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A point's start in UTC: "Dec 2" for a whole day, else "Dec 2 14:00 UTC". */
function pointLabel(start: Date, bucketMs: number): string {
  const day = `${MONTHS[start.getUTCMonth()] ?? ""} ${String(start.getUTCDate())}`;
  return bucketMs % 86_400_000 === 0 ? day : `${day} ${start.toISOString().slice(11, 16)} UTC`;
}

const METRICS = [
  {
    key: "cpuLoad",
    title: "CPU load (1 min)",
    name: "Load",
    noun: "CPU load",
    color: "var(--series-1)",
    format: (value: number): string => value.toFixed(2),
  },
  {
    key: "memoryPercent",
    title: "Memory used, %",
    name: "Memory used",
    noun: "memory",
    color: "var(--series-2)",
    format: (value: number): string => `${value.toFixed(1)}%`,
  },
  {
    key: "diskPercent",
    title: "Disk used, %",
    name: "Disk used",
    noun: "disk",
    color: "var(--series-3)",
    format: (value: number): string => `${value.toFixed(1)}%`,
  },
] as const satisfies readonly {
  key: keyof Omit<MetricPoint, "start">;
  title: string;
  name: string;
  noun: string;
  color: string;
  format: (value: number) => string;
}[];

function minutesText(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "hour" : `${String(hours)} hours`;
  }
  return minutes === 1 ? "minute" : `${String(minutes)} minutes`;
}

/**
 * The History section: a period picker, and a chart per metric with a point per span, or a line
 * that says the period has no samples. `href` is the address of the page showing a period.
 */
export function historySection(options: {
  history: MetricHistory;
  source: string;
  period: Period;
  now: number;
  /** What the samples are of, such as "the host", for the chart descriptions. */
  subject: string;
  /** How often a sample is taken, for the line under the picker. */
  cadence: (settings: MetricsSettings) => string;
  href: (period: Period) => string;
}): string {
  const period = PERIODS[options.period];
  const until = new Date(options.now);
  const since = new Date(options.now - period.ms);
  let settings: MetricsSettings;
  let samples: MetricSample[];
  try {
    settings = options.history.settings();
    samples = options.history.samples(options.source, since, until);
  } catch (error) {
    console.error("Reading resource samples for the dashboard failed", error);
    return section({
      title: "History",
      body: callout("err", "The samples could not be read", "The service log has the error."),
    });
  }
  const picker = `<div class="bar"><div class="grp">${segmented(
    "Period",
    PERIOD_NAMES.map((name) => ({
      href: options.href(name),
      label: PERIODS[name].label,
      current: name === options.period,
    })),
  )}</div><span class="muted">${escapeHtml(options.cadence(settings))} Samples are kept ${String(settings.retentionDays)} ${settings.retentionDays === 1 ? "day" : "days"}.</span></div>`;
  if (samples.length === 0) {
    return section({
      title: "History",
      body: `${picker}${empty(`No samples in the last ${period.label}.`)}`,
    });
  }
  const bucketMs = Math.max(period.bucketMs, settings.intervalMinutes * 60_000);
  const points = bucketSamples(samples, since, until, bucketMs);
  const labels = points.map((point) => pointLabel(point.start, bucketMs));
  const charts = METRICS.map((metric) => {
    const values = points.map((point) => point[metric.key]);
    const chart = values.every((value) => value === null)
      ? empty(`No ${metric.noun} readings in the last ${period.label}.`)
      : line({
          labels,
          values,
          color: metric.color,
          name: metric.name,
          format: metric.format,
          aria: `${metric.title} of ${options.subject} over the last ${period.label}, averaged per ${minutesText(bucketMs / 60_000)}.`,
        });
    return `<div><h3>${escapeHtml(metric.title)}</h3>${chart}</div>`;
  });
  const table = tableFold(
    "Show as a table",
    "Resource use over time",
    ["Time", ...METRICS.map((metric) => metric.title)],
    points
      .flatMap((point, index) =>
        METRICS.every((metric) => point[metric.key] === null)
          ? []
          : [
              [
                labels[index] ?? "",
                ...METRICS.map((metric) => {
                  const value = point[metric.key];
                  return value === null ? "No reading" : metric.format(value);
                }),
              ],
            ],
      )
      .reverse(),
  );
  return section({
    title: "History",
    body: `${picker}<div class="minis">${charts.join("")}</div>${table}${CHART_TIP_SCRIPT_TAG}`,
  });
}

function every(settings: MetricsSettings): string {
  return `every ${minutesText(settings.intervalMinutes)}`;
}

export const hostCadence = (settings: MetricsSettings): string => `Sampled ${every(settings)}.`;

const workerCadence = (settings: MetricsSettings): string =>
  `Checked ${every(settings)} for the worker's latest report, which comes about every ${minutesText(WORKER_USAGE_MS / 60_000)}.`;

function pathPart(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return segment ?? "";
  }
}

/** A worker's resource history page, and the samples behind every chart as JSON. */
export function historyRoutes(factory: Pick<FactoryPages, "metrics" | "workers" | "now">): Route[] {
  const now = factory.now ?? Date.now;
  const json = (
    response: Parameters<Route["handle"]>[0]["response"],
    url: URL,
    source: string,
  ): void => {
    const value = url.searchParams.get("period") ?? DEFAULT_PERIOD;
    if (!isPeriod(value)) {
      sendJson(response, 400, { error: `period must be one of ${PERIOD_NAMES.join(", ")}` });
      return;
    }
    const until = new Date(now());
    const since = new Date(until.getTime() - PERIODS[value].ms);
    try {
      sendJson(response, 200, {
        period: value,
        since: since.toISOString(),
        until: until.toISOString(),
        ...factory.metrics.settings(),
        samples: factory.metrics.samples(source, since, until),
      });
    } catch (error) {
      console.error("Reading resource samples failed", error);
      sendJson(response, 500, { error: "The samples could not be read." });
    }
  };
  return [
    {
      method: "GET",
      path: /^\/workers\/([^/]+)\/history$/,
      handle: ({ response, url, shell, params }) => {
        const environmentId = pathPart(params[0]);
        const worker = factory.workers
          ?.views()
          .find((view) => view.environmentId === environmentId);
        const crumbs = [["Workers", "/workers"]] as const;
        if (worker === undefined) {
          sendHtml(
            response,
            404,
            layout(
              "Worker history",
              `${pageHead({ title: "Worker history" })}${empty("No such worker.")}`,
              {
                section: "/workers",
                shell,
                crumbs,
              },
            ),
          );
          return;
        }
        const path = `/workers/${encodeURIComponent(environmentId)}`;
        const body = historySection({
          history: factory.metrics,
          source: workerSource(environmentId),
          period: pagePeriod(url),
          now: now(),
          subject: worker.label,
          cadence: workerCadence,
          href: (period) =>
            period === DEFAULT_PERIOD ? `${path}/history` : `${path}/history?period=${period}`,
        });
        sendHtml(
          response,
          200,
          layout(
            `${worker.label} history`,
            `${pageHead({ title: "Resource history", lede: `CPU, memory, and disk of ${escapeHtml(worker.label)}.` })}${body}`,
            {
              section: "/workers",
              shell,
              crumbs: [
                ...crumbs,
                [worker.label, `/workers?open=${encodeURIComponent(environmentId)}`],
                ["Resource history"],
              ],
            },
          ),
        );
      },
    },
    {
      method: "GET",
      path: /^\/api\/metrics\/host$/,
      handle: ({ response, url }) => {
        json(response, url, HOST_SOURCE);
      },
    },
    {
      method: "GET",
      path: /^\/api\/metrics\/workers\/([^/]+)$/,
      handle: ({ response, url, params }) => {
        json(response, url, workerSource(pathPart(params[0])));
      },
    },
  ];
}
