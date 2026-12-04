import type { MetricsSettings } from "../config/metrics.js";
import {
  HOST_SOURCE,
  PERIODS,
  bucketSamples,
  fixedEdges,
  isPeriod,
  workerSource,
  type MetricPoint,
  type MetricSample,
  type Period,
} from "../metrics.js";
import { zoneDayStarts, zoneLabel, zoneOffsetMs } from "../time.js";
import { WORKER_USAGE_MS } from "../workers/manager.js";
import { line, tableFold } from "./charts.js";
import { CHART_TIP_SCRIPT_TAG } from "./chart-tip.js";
import type { FactoryPages } from "./factory.js";
import { callout, empty, escapeHtml, segmented } from "./html.js";
import { redirect, sendJson, type Route } from "./http.js";
import { zoneOf } from "./times.js";

/** The stored samples and the settings they were taken with. */
export interface MetricHistory {
  settings(): MetricsSettings;
  samples(source: string, since: Date, until: Date): MetricSample[];
  /** Each source's samples, read together, for a page that charts several machines. */
  samplesFor(sources: readonly string[], since: Date, until: Date): Map<string, MetricSample[]>;
}

const PERIOD_NAMES = Object.keys(PERIODS) as Period[];
const DEFAULT_PERIOD = PERIOD_NAMES[0] ?? "24h";

/** The period a page's address names, or the default for none or one it does not know. */
function pagePeriod(url: URL): Period {
  const value = url.searchParams.get("period");
  return isPeriod(value) ? value : DEFAULT_PERIOD;
}

/** The history page's address for a period; the page's own address shows the default. */
export function historyPath(base: string, period: Period): string {
  return period === DEFAULT_PERIOD ? base : `${base}?period=${period}`;
}

interface Metric {
  title: string;
  name: string;
  noun: string;
  color: string;
  /** The axis reaches at least this, so a percent chart is read against its whole range. */
  floor: number;
  value: (point: MetricPoint) => number | null;
  format: (value: number) => string;
}

const percent = (value: number): string => `${value.toFixed(1)}%`;

/**
 * The four charts' metrics. With the machine's core count, the load average is shown as a percent
 * of the cores, the unit the resource alert and the rows use; without one it stays the raw load.
 * The load counts processes waiting on disk as well as on the CPU, so IO pressure sits beside it.
 */
function metrics(cores: number | null): Metric[] {
  const load: Metric =
    cores === null
      ? {
          title: "Load average (1 min)",
          name: "Load average",
          noun: "load average",
          color: "var(--series-1)",
          floor: 0,
          value: (point) => point.cpuLoad,
          format: (value) => value.toFixed(2),
        }
      : {
          title: "Load average, % of cores",
          name: "Load average",
          noun: "load average",
          color: "var(--series-1)",
          floor: 100,
          value: (point) => (point.cpuLoad === null ? null : (point.cpuLoad / cores) * 100),
          format: (value) => `${String(Math.round(value))}%`,
        };
  return [
    load,
    {
      title: "IO pressure, % stalled",
      name: "IO pressure",
      noun: "IO pressure",
      color: "var(--series-4)",
      floor: 100,
      value: (point) => point.ioPressure,
      format: percent,
    },
    {
      title: "Memory used, %",
      name: "Memory used",
      noun: "memory",
      color: "var(--series-2)",
      floor: 100,
      value: (point) => point.memoryPercent,
      format: percent,
    },
    {
      title: "Disk used, %",
      name: "Disk used",
      noun: "disk",
      color: "var(--series-3)",
      floor: 100,
      value: (point) => point.diskPercent,
      format: percent,
    },
  ];
}

function minutesText(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "hour" : `${String(hours)} hours`;
  }
  return minutes === 1 ? "minute" : `${String(minutes)} minutes`;
}

/** A period's samples as points that start on round hours and days in the viewer's zone, with their labels. */
export interface ChartSeries {
  points: MetricPoint[];
  labels: string[];
  bucketMs: number;
  period: Period;
}

export function chartSeries(options: {
  samples: readonly MetricSample[];
  period: Period;
  now: number;
  zone: string;
  settings: MetricsSettings;
}): ChartSeries {
  const period = PERIODS[options.period];
  const until = new Date(options.now);
  const since = new Date(options.now - period.ms);
  const bucketMs = Math.max(period.bucketMs, options.settings.intervalMinutes * 60_000);
  const days = bucketMs % 86_400_000 === 0;
  // A day-long point is a day on the viewer's calendar, which a daylight saving change makes 23 or 25 hours long.
  const edges = days
    ? zoneDayStarts(since.getTime(), until.getTime(), options.zone, bucketMs / 86_400_000)
    : fixedEdges(since, until, bucketMs, zoneOffsetMs(options.now, options.zone));
  const points = bucketSamples(options.samples, edges);
  return {
    points,
    labels: points.map((point) => zoneLabel(point.start.getTime(), options.zone, days)),
    bucketMs,
    period: options.period,
  };
}

function hasReadings(series: ChartSeries): boolean {
  return series.points.some(
    (point) =>
      point.cpuLoad !== null ||
      point.ioPressure !== null ||
      point.memoryPercent !== null ||
      point.diskPercent !== null,
  );
}

/** The load average, IO pressure, memory, and disk charts of one machine, or a line for a period with no samples. */
export function resourceCharts(series: ChartSeries, cores: number | null, subject: string): string {
  const period = PERIODS[series.period].label;
  if (!hasReadings(series)) return empty(`No samples in the last ${period}.`);
  const charts = metrics(cores).map((metric) => {
    const values = series.points.map(metric.value);
    const chart = values.every((value) => value === null)
      ? empty(`No ${metric.noun} readings in the last ${period}.`)
      : line({
          labels: series.labels,
          values,
          color: metric.color,
          name: metric.name,
          format: metric.format,
          floor: metric.floor,
          aria: `${metric.title} of ${subject} over the last ${period}, averaged per ${minutesText(series.bucketMs / 60_000)}.`,
        });
    return `<div><h3>${escapeHtml(metric.title)}</h3>${chart}</div>`;
  });
  return `<div class="minis four">${charts.join("")}</div>${CHART_TIP_SCRIPT_TAG}`;
}

/** Every point with a reading, newest first, as a folded table. */
function resourceTable(series: ChartSeries, cores: number | null): string {
  const shown = metrics(cores);
  return tableFold(
    "Show as a table",
    "Resource use over time",
    ["Time", ...shown.map((metric) => metric.name)],
    series.points
      .flatMap((point, index) => {
        const values = shown.map((metric) => metric.value(point));
        return values.every((value) => value === null)
          ? []
          : [
              [
                series.labels[index] ?? "",
                ...values.map((value, at) =>
                  value === null ? "" : (shown[at]?.format(value) ?? ""),
                ),
              ],
            ];
      })
      .reverse(),
  );
}

function every(settings: MetricsSettings): string {
  return `every ${minutesText(settings.intervalMinutes)}`;
}

/** How often the host's readings are taken, as its row and history page say it. */
export function hostCadence(settings: MetricsSettings): string {
  return `Read ${every(settings)}.`;
}

function workerCadence(settings: MetricsSettings): string {
  return `Checked ${every(settings)} for the worker's latest report, which comes about every ${minutesText(WORKER_USAGE_MS / 60_000)}.`;
}

function pathPart(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return segment ?? "";
  }
}

/** The host's row on Machines, which the old Host page now is. */
const HOST_ROW = "/machines?open=host";

/**
 * The history pages of the host and of each worker, and the samples behind every chart as JSON.
 * The old Host page sends the owner to the host's row on Machines.
 */
export function historyRoutes(
  factory: Pick<FactoryPages, "metrics" | "workers" | "now" | "host">,
): Route[] {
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

  /** A machine's history page: its period in the head, its charts, and their table. */
  function page(
    context: Parameters<Route["handle"]>[0],
    machine: { name: string; source: string; cores: number | null; row: string; base: string },
    cadence: (settings: MetricsSettings) => string,
  ): void {
    const period = pagePeriod(context.url);
    const until = new Date(now());
    const since = new Date(until.getTime() - PERIODS[period].ms);
    const periods = segmented(
      "Period",
      PERIOD_NAMES.map((name) => ({
        href: historyPath(machine.base, name),
        label: PERIODS[name].label,
        current: name === period,
      })),
    );
    let body: string;
    try {
      const settings = factory.metrics.settings();
      const series = chartSeries({
        samples: factory.metrics.samples(machine.source, since, until),
        period,
        now: until.getTime(),
        zone: zoneOf(context.request),
        settings,
      });
      body = `<p class="muted">${escapeHtml(cadence(settings))} Samples are kept ${String(settings.retentionDays)} ${settings.retentionDays === 1 ? "day" : "days"}.</p>${resourceCharts(series, machine.cores, machine.name)}${hasReadings(series) ? resourceTable(series, machine.cores) : ""}`;
    } catch (error) {
      console.error("Reading resource samples for the dashboard failed", error);
      body = callout("err", "The samples could not be read", "The service log has the error.");
    }
    context.render(`${machine.name} history`, body, {
      section: "/machines",
      actions: periods,
      crumbs: [["Machines", "/machines"], [machine.name, machine.row], ["History"]],
    });
  }

  return [
    {
      method: "GET",
      path: /^\/host$/,
      handle: ({ response }) => {
        redirect(response, HOST_ROW);
      },
    },
    {
      method: "GET",
      path: /^\/host\/history$/,
      handle: (context) => {
        const host = factory.host?.();
        page(
          context,
          {
            name: host?.name ?? "The host",
            source: HOST_SOURCE,
            cores: host?.cores ?? null,
            row: HOST_ROW,
            base: "/host/history",
          },
          hostCadence,
        );
      },
    },
    {
      method: "GET",
      path: /^\/machines\/([^/]+)\/history$/,
      handle: (context) => {
        const environmentId = pathPart(context.params[0]);
        const worker = factory.workers
          ?.views()
          .find((view) => view.environmentId === environmentId);
        if (worker === undefined) {
          context.notFound("Worker history", "No such worker.", {
            section: "/machines",
            crumbs: [["Machines", "/machines"]],
          });
          return;
        }
        page(
          context,
          {
            name: worker.label,
            source: workerSource(environmentId),
            cores: worker.facts?.resources?.cpu?.cores ?? null,
            row: `/machines?open=${encodeURIComponent(environmentId)}`,
            base: `/machines/${encodeURIComponent(environmentId)}/history`,
          },
          workerCadence,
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
