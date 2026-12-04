import { afterEach, describe, expect, it } from "vitest";
import {
  HOST_SOURCE,
  readSamples,
  readSamplesFor,
  recordSample,
  workerSource,
} from "../../src/metrics.js";
import type { WorkerView } from "../../src/workers/manager.js";
import { DEFAULT_METRICS } from "../../src/config/metrics.js";
import { chartSeries } from "../../src/web/history.js";
import { NOW, startDashboard, type Dashboard } from "./dashboard.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

const worker = { environmentId: "w 1", label: "worker one" } as WorkerView;

async function start(options: Parameters<typeof startDashboard>[0] = {}): Promise<Dashboard> {
  dashboard = await startDashboard({ workers: [worker], ...options });
  return dashboard;
}

function sample(
  source: string,
  ago: number,
  cpuLoad: number | null = 1.25,
  ioPressure: number | null = 30,
): void {
  recordSample(current().h.db, source, {
    at: new Date(NOW - ago).toISOString(),
    cpuLoad,
    memoryPercent: 40,
    diskPercent: 80.5,
    ioPressure,
  });
}

/** The page's main column, where the history page puts its charts and table. */
function history(html: string): string {
  const at = html.indexOf('<main id="main"');
  expect(at).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf("</main>", at));
}

function tips(html: string): string[] {
  return [...html.matchAll(/data-tip="([^"]*)"/g)].map((match) =>
    (match[1] ?? "").replaceAll("&#10;", "\n").replaceAll("\n", " | "),
  );
}

describe("Host history page", () => {
  it("says the period has no samples instead of drawing empty charts", async () => {
    await start();
    sample(HOST_SOURCE, 3 * DAY);
    const section = history((await current().get("/host/history")).html);
    expect(section).toContain("No samples in the last 24 hours.");
    expect(section).not.toContain("<svg");
    expect(section).toContain("Read every 5 minutes. Samples are kept 30 days.");
  });

  it("charts the load average as a percent of cores, IO pressure, memory, and disk, each tip giving its local time and value", async () => {
    await start();
    sample(HOST_SOURCE, 2 * HOUR + 50 * 60_000, 1);
    sample(HOST_SOURCE, 2 * HOUR + 10 * 60_000, 2);
    const { html } = await current().get("/host/history");
    expect(html).toContain("<title>anvil history - Hephaestus</title>");
    const section = history(html);
    expect(section.match(/<svg/g)).toHaveLength(4);
    for (const title of [
      "Load average, % of cores",
      "IO pressure, % stalled",
      "Memory used, %",
      "Disk used, %",
    ]) {
      expect(section).toContain(`<h3>${title}</h3>`);
    }
    // Load 1 and 2 average 1.5, which on the host's 8 cores is 19%.
    const all = tips(section);
    expect(all).toContain("Nov 25 09:00 | Load average 19%");
    expect(all).toContain("Nov 25 09:00 | IO pressure 30.0%");
    expect(all).toContain("Nov 25 09:00 | Memory used 40.0%");
    expect(all).toContain("Nov 25 09:00 | Disk used 80.5%");
    expect(all).toContain("Nov 25 10:00 | Load average: no reading");
    expect(section).toContain('src="/assets/chart-tip.js"');
    expect(section).toContain("Show as a table");
  });

  it("starts each point on the hour in the viewer's zone", async () => {
    await start();
    sample(HOST_SOURCE, 2 * HOUR + 50 * 60_000, 1);
    const response = await fetch(`${current().base}/host/history`, {
      headers: { cookie: `${current().cookie}; hephaestus_tz=Asia/Kolkata` },
    });
    // 09:10 UTC is 14:40 in Kolkata, so its point is the 14:00 hour there, which starts at 08:30 UTC.
    expect(tips(history(await response.text()))).toContain("Nov 25 14:00 | Memory used 40.0%");
  });

  it("shows the period the address names in the head, 24 hours by default", async () => {
    await start();
    sample(HOST_SOURCE, 3 * DAY);
    sample(HOST_SOURCE, 20 * DAY);
    const week = (await current().get("/host/history?period=7d")).html;
    expect(week).toContain('<a href="/host/history?period=7d" aria-current="true">7 days</a>');
    expect(week).toContain('<a href="/host/history">24 hours</a>');
    expect(tips(history(week))).toContain("Nov 22 12:00 | Load average 16%");
    expect(tips(history(week))).toContain("Nov 22 12:00 | IO pressure 30.0%");
    expect(tips(history(week)).join()).not.toContain("Nov 5");
    const month = history((await current().get("/host/history?period=30d")).html);
    expect(tips(month)).toContain("Nov 5 | Load average 16%");
    expect(tips(month)).toContain("Nov 22 | Load average 16%");
    expect(tips(month)).toContain("Nov 22 | IO pressure 30.0%");
    const unknown = (await current().get("/host/history?period=1y")).html;
    expect(unknown).toContain('<a href="/host/history" aria-current="true">24 hours</a>');
  });

  it("names a metric with no readings in the period", async () => {
    await start();
    sample(HOST_SOURCE, HOUR, null);
    const section = history((await current().get("/host/history")).html);
    expect(section).toContain("No load average readings in the last 24 hours.");
    expect(section.match(/<svg/g)).toHaveLength(3);
  });

  it("shows a high load and high IO pressure each under its own name, and never calls the load CPU", async () => {
    await start();
    // A storage stall: load 16 on the host's 8 cores while processes wait on disk.
    sample(HOST_SOURCE, 2 * HOUR + 10 * 60_000, 16, 35.25);
    for (const period of ["", "?period=7d", "?period=30d"]) {
      const section = history((await current().get(`/host/history${period}`)).html);
      const all = tips(section);
      expect(all.some((tip) => tip.endsWith("| Load average 200%"))).toBe(true);
      expect(all.some((tip) => tip.endsWith("| IO pressure 35.3%"))).toBe(true);
      expect(section).toContain(
        '<th scope="col">Time</th><th scope="col" class="r">Load average</th><th scope="col" class="r">IO pressure</th><th scope="col" class="r">Memory used</th><th scope="col" class="r">Disk used</th>',
      );
      expect(section).toMatch(/<td class="r">200%<\/td><td class="r">35\.3%<\/td>/);
      expect(section).not.toMatch(/CPU/);
    }
  });

  it("leaves a gap in IO pressure where the machine could not read it", async () => {
    await start();
    sample(HOST_SOURCE, 2 * HOUR + 10 * 60_000, 1, null);
    sample(HOST_SOURCE, HOUR + 10 * 60_000, 1, 20);
    const all = tips(history((await current().get("/host/history")).html));
    expect(all).toContain("Nov 25 09:00 | IO pressure: no reading");
    expect(all).toContain("Nov 25 10:00 | IO pressure 20.0%");
    expect(all).not.toContain("Nov 25 09:00 | IO pressure 0.0%");

    await dashboard?.close();
    await start();
    sample(HOST_SOURCE, HOUR, 1, null);
    const section = history((await current().get("/host/history")).html);
    expect(section).toContain("No IO pressure readings in the last 24 hours.");
    expect(section.match(/<svg/g)).toHaveLength(3);
  });

  it("says when the samples cannot be read, and Machines still lists every machine", async () => {
    const broken = () => {
      throw new Error("disk I/O error");
    };
    await start({
      metrics: {
        settings: () => ({ intervalMinutes: 5, retentionDays: 30 }),
        samples: broken,
        samplesFor: broken,
      },
    });
    const { status, html } = await current().get("/host/history");
    expect(status).toBe(200);
    expect(history(html)).toContain("The samples could not be read");
    const machines = await current().get("/machines?open=host");
    expect(machines.status).toBe(200);
    expect(machines.html).toContain('<span class="title">anvil</span>');
    expect(machines.html).toContain("<dt>Services</dt>");
  });

  it("states the configured interval and retention", async () => {
    await start({
      metrics: {
        settings: () => ({ intervalMinutes: 60, retentionDays: 1 }),
        samples: () => [],
        samplesFor: () => new Map(),
      },
    });
    expect(history((await current().get("/host/history")).html)).toContain(
      "Read every hour. Samples are kept 1 day.",
    );
  });

  it("widens each point's span to the sample interval when the interval is longer", async () => {
    await start({
      metrics: {
        settings: () => ({ intervalMinutes: 120, retentionDays: 30 }),
        samples: (source, since, until) => readSamples(current().h.db, source, since, until),
        samplesFor: (sources, since, until) =>
          readSamplesFor(current().h.db, sources, since, until),
      },
    });
    sample(HOST_SOURCE, 2 * HOUR + 10 * 60_000, 1);
    sample(HOST_SOURCE, 3 * HOUR + 50 * 60_000, 2);
    const section = history((await current().get("/host/history")).html);
    expect(section).toContain("over the last 24 hours, averaged per 2 hours.");
    const loads = tips(section).filter((tip) => tip.includes("Load average"));
    expect(loads).toHaveLength(13);
    expect(loads).toContain("Nov 25 08:00 | Load average 19%");
    expect(loads).toContain("Nov 25 10:00 | Load average: no reading");
    expect(loads.join()).not.toContain("09:00");
  });
});

describe("Worker history page", () => {
  it("charts the worker's own samples over the chosen period, with crumbs back to its row", async () => {
    await start();
    sample(workerSource("w 1"), 2 * DAY);
    sample(HOST_SOURCE, HOUR);
    const day = await current().get("/machines/w%201/history");
    expect(day.status).toBe(200);
    expect(day.html).toContain("<title>worker one history - Hephaestus</title>");
    expect(day.html).toContain('href="/machines?open=w%201"');
    expect(history(day.html)).toContain("No samples in the last 24 hours.");
    const week = await current().get("/machines/w%201/history?period=7d");
    const section = history(week.html);
    // No core count was reported, so the load average stays the raw load.
    expect(section).toContain("<h3>Load average (1 min)</h3>");
    expect(section.match(/<svg/g)).toHaveLength(4);
    expect(tips(section)).toContain("Nov 23 12:00 | Memory used 40.0%");
    expect(week.html).toContain('<a href="/machines/w%201/history">24 hours</a>');
    expect(section).toContain("latest report, which comes about every 30 minutes");
  });

  it("is not found for a machine that is not a worker", async () => {
    await start();
    const { status, html } = await current().get("/machines/nope/history");
    expect(status).toBe(404);
    expect(html).toContain("No such worker.");
  });
});

describe("metrics API", () => {
  it("returns the samples in the period with the interval and retention", async () => {
    await start();
    sample(HOST_SOURCE, 2 * DAY);
    sample(HOST_SOURCE, HOUR);
    const response = await fetch(`${current().base}/api/metrics/host?period=7d`, {
      headers: { cookie: current().cookie },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      period: "7d",
      since: new Date(NOW - 7 * DAY).toISOString(),
      until: new Date(NOW).toISOString(),
      intervalMinutes: 5,
      retentionDays: 30,
      samples: [
        {
          at: new Date(NOW - 2 * DAY).toISOString(),
          cpuLoad: 1.25,
          memoryPercent: 40,
          diskPercent: 80.5,
          ioPressure: 30,
        },
        {
          at: new Date(NOW - HOUR).toISOString(),
          cpuLoad: 1.25,
          memoryPercent: 40,
          diskPercent: 80.5,
          ioPressure: 30,
        },
      ],
    });
  });

  it("defaults to 24 hours, reads a worker's samples, and refuses an unknown period", async () => {
    await start();
    sample(workerSource("w 1"), 2 * DAY);
    sample(workerSource("w 1"), HOUR);
    const get = (path: string) =>
      fetch(`${current().base}${path}`, { headers: { cookie: current().cookie } });
    const worker = (await (await get("/api/metrics/workers/w%201")).json()) as {
      period: string;
      samples: unknown[];
    };
    expect(worker.period).toBe("24h");
    expect(worker.samples).toHaveLength(1);
    const bad = await get("/api/metrics/host?period=1y");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "period must be one of 24h, 7d, 30d" });
  });
});

describe("day-long points across a daylight saving change", () => {
  it("puts each sample on its day in the zone, through the 25-hour day the clocks go back", () => {
    const reading = (at: string, cpuLoad: number) => ({
      at,
      cpuLoad,
      memoryPercent: null,
      diskPercent: null,
      ioPressure: null,
    });
    const series = chartSeries({
      samples: [
        // 00:30 on Nov 1 in New York, still on daylight time.
        reading("2026-11-01T04:30:00.000Z", 1),
        // 23:30 on Nov 1 in New York, after the clocks went back.
        reading("2026-11-02T04:30:00.000Z", 3),
        // 00:30 on Nov 2.
        reading("2026-11-02T05:30:00.000Z", 7),
      ],
      period: "30d",
      now: Date.parse("2026-11-25T12:00:00Z"),
      zone: "America/New_York",
      settings: DEFAULT_METRICS,
    });

    const day = (label: string) => {
      const index = series.labels.indexOf(label);
      return {
        start: series.points[index]?.start.toISOString(),
        cpu: series.points[index]?.cpuLoad,
      };
    };
    expect(day("Oct 31")).toEqual({ start: "2026-10-31T04:00:00.000Z", cpu: null });
    expect(day("Nov 1")).toEqual({ start: "2026-11-01T04:00:00.000Z", cpu: 2 });
    expect(day("Nov 2")).toEqual({ start: "2026-11-02T05:00:00.000Z", cpu: 7 });
    expect(new Set(series.labels).size).toBe(series.labels.length);
  });
});
