import { describe, expect, it } from "vitest";
import { DEFAULT_METRICS, type MetricsSettings } from "../src/config/metrics.js";
import type { HostReadings } from "../src/host-health.js";
import {
  HOST_SOURCE,
  MetricsSampler,
  bucketSamples,
  fixedEdges,
  readSamples,
  readSamplesFor,
  recordSample,
  workerSource,
} from "../src/metrics.js";
import { openStore } from "../src/store.js";

const GIB = 1024 ** 3;
const START = Date.parse("2026-11-25T12:00:00Z");
const MINUTE = 60_000;

const HOST: HostReadings = {
  name: "anvil",
  os: "Ubuntu 26.04",
  cores: 8,
  load: { oneMinute: 0.5, fiveMinutes: 1, fifteenMinutes: 1.5 },
  memory: { totalBytes: 16 * GIB, freeBytes: 4 * GIB, usedBytes: 12 * GIB, usedPercent: 75 },
  disk: { totalBytes: 100 * GIB, freeBytes: 40 * GIB, usedPercent: 60 },
  uptimeSeconds: 90_000,
  addresses: ["192.0.2.5"],
  ioPressure: 12.5,
};

function setup(settings: MetricsSettings = DEFAULT_METRICS, host: HostReadings = HOST) {
  const db = openStore(":memory:");
  let now = START;
  const sampler = new MetricsSampler({
    db,
    host: () => host,
    settings: () => settings,
    now: () => new Date(now),
  });
  const hostTimes = (): string[] =>
    readSamples(db, HOST_SOURCE, new Date(0), new Date(START + 365 * 86_400_000)).map(
      (sample) => sample.at,
    );
  return {
    db,
    sampler,
    hostTimes,
    at: (ms: number) => {
      now = ms;
    },
  };
}

function addWorker(db: ReturnType<typeof openStore>, at: string, disk: unknown = null): void {
  db.prepare(
    `INSERT OR REPLACE INTO workers (environment_id, label, enabled, facts, created_at, updated_at)
     VALUES ('w1', 'worker one', 1, ?, 'x', 'x')`,
  ).run(
    JSON.stringify({
      at,
      os: { name: "Ubuntu", version: "24.04" },
      arch: "x86_64",
      tools: {},
      resources: {
        cpu: { load: { oneMinute: 2, fiveMinutes: 1.5, fifteenMinutes: 1 }, cores: 4 },
        memory: { totalBytes: 8 * GIB, availableBytes: 2 * GIB },
        disk,
        ioPressure: 35.25,
      },
    }),
  );
}

describe("MetricsSampler", () => {
  it("samples the host's load average, memory, disk, and IO pressure at the configured interval", () => {
    const { db, sampler, hostTimes, at } = setup({ intervalMinutes: 10, retentionDays: 30 });
    for (let minute = 0; minute <= 25; minute += 1) {
      at(START + minute * MINUTE);
      sampler.tick();
    }
    expect(hostTimes()).toEqual([
      "2026-11-25T12:00:00.000Z",
      "2026-11-25T12:10:00.000Z",
      "2026-11-25T12:20:00.000Z",
    ]);
    expect(readSamples(db, HOST_SOURCE, new Date(START), new Date(START))).toEqual([
      {
        at: "2026-11-25T12:00:00.000Z",
        cpuLoad: 0.5,
        memoryPercent: 75,
        diskPercent: 60,
        ioPressure: 12.5,
      },
    ]);
  });

  it("uses a default interval of 5 minutes, and a timer firing a little early still samples", () => {
    const { sampler, hostTimes, at } = setup();
    at(START);
    sampler.tick();
    at(START + 5 * MINUTE - 1_000);
    sampler.tick();
    at(START + 6 * MINUTE);
    sampler.tick();
    expect(hostTimes()).toEqual(["2026-11-25T12:00:00.000Z", "2026-11-25T12:04:59.000Z"]);
  });

  it("does not sample early after a restart", () => {
    const first = setup({ intervalMinutes: 10, retentionDays: 30 });
    first.at(START);
    first.sampler.tick();
    const again = new MetricsSampler({
      db: first.db,
      host: () => HOST,
      settings: () => ({ intervalMinutes: 10, retentionDays: 30 }),
      now: () => new Date(START + 3 * MINUTE),
    });
    again.tick();
    expect(first.hostTimes()).toEqual(["2026-11-25T12:00:00.000Z"]);
  });

  it("keeps sampling at the interval after the clock is set back", () => {
    const { sampler, hostTimes, at } = setup({ intervalMinutes: 10, retentionDays: 30 });
    at(START);
    sampler.tick();
    const back = START - 86_400_000;
    for (let minute = 0; minute <= 10; minute += 1) {
      at(back + minute * MINUTE);
      sampler.tick();
    }
    expect(hostTimes()).toEqual([
      "2026-11-24T12:00:00.000Z",
      "2026-11-24T12:10:00.000Z",
      "2026-11-25T12:00:00.000Z",
    ]);
  });

  it("stores a reading the host could not take as null", () => {
    const { db, sampler, at } = setup(DEFAULT_METRICS, {
      ...HOST,
      disk: null,
      load: null,
      ioPressure: null,
    });
    at(START);
    sampler.tick();
    expect(readSamples(db, HOST_SOURCE, new Date(START), new Date(START))).toEqual([
      {
        at: "2026-11-25T12:00:00.000Z",
        cpuLoad: null,
        memoryPercent: 75,
        diskPercent: null,
        ioPressure: null,
      },
    ]);
  });

  it("deletes samples older than the retention period", () => {
    const { db, sampler, at } = setup({ intervalMinutes: 5, retentionDays: 2 });
    recordSample(db, HOST_SOURCE, {
      at: new Date(START - 3 * 86_400_000).toISOString(),
      cpuLoad: 1,
      memoryPercent: 1,
      diskPercent: 1,
      ioPressure: null,
    });
    recordSample(db, workerSource("w1"), {
      at: new Date(START - 2 * 86_400_000 - MINUTE).toISOString(),
      cpuLoad: 1,
      memoryPercent: 1,
      diskPercent: 1,
      ioPressure: null,
    });
    const kept = new Date(START - 86_400_000).toISOString();
    recordSample(db, HOST_SOURCE, {
      at: kept,
      cpuLoad: 1,
      memoryPercent: 1,
      diskPercent: 1,
      ioPressure: null,
    });
    at(START);
    sampler.tick();
    const all = db.prepare("SELECT source, at FROM metric_samples ORDER BY at").all();
    expect(all).toEqual([
      { source: HOST_SOURCE, at: kept },
      { source: HOST_SOURCE, at: "2026-11-25T12:00:00.000Z" },
    ]);
  });

  it("stores each worker's fresh report once, stamped with the report's time", () => {
    const { db, sampler, at } = setup({ intervalMinutes: 5, retentionDays: 30 });
    addWorker(db, "2026-11-25T11:50:00.000Z");
    for (let minute = 0; minute <= 15; minute += 5) {
      at(START + minute * MINUTE);
      sampler.tick();
    }
    addWorker(db, "2026-11-25T12:20:00.000Z", { totalBytes: 100 * GIB, freeBytes: 75 * GIB });
    at(START + 20 * MINUTE);
    sampler.tick();
    expect(
      readSamples(
        db,
        workerSource("w1"),
        new Date(START - 86_400_000),
        new Date(START + 86_400_000),
      ),
    ).toEqual([
      {
        at: "2026-11-25T11:50:00.000Z",
        cpuLoad: 2,
        memoryPercent: 75,
        diskPercent: null,
        ioPressure: 35.25,
      },
      {
        at: "2026-11-25T12:20:00.000Z",
        cpuLoad: 2,
        memoryPercent: 75,
        diskPercent: 25,
        ioPressure: 35.25,
      },
    ]);
  });

  it("stores a worker's report that holds only IO pressure", () => {
    const { db, sampler, at } = setup();
    db.prepare(
      `INSERT INTO workers (environment_id, label, enabled, facts, created_at, updated_at)
       VALUES ('w1', 'worker one', 1, ?, 'x', 'x')`,
    ).run(
      JSON.stringify({
        at: "2026-11-25T11:50:00.000Z",
        os: { name: "Ubuntu", version: "24.04" },
        arch: "x86_64",
        tools: {},
        resources: { cpu: null, memory: null, disk: null, ioPressure: 35.25 },
      }),
    );
    at(START);
    sampler.tick();
    expect(readSamples(db, workerSource("w1"), new Date(0), new Date(START))).toEqual([
      {
        at: "2026-11-25T11:50:00.000Z",
        cpuLoad: null,
        memoryPercent: null,
        diskPercent: null,
        ioPressure: 35.25,
      },
    ]);
  });

  it("stores no sample from a worker whose report is stale", () => {
    const { db, sampler, at } = setup();
    addWorker(db, "2026-11-25T09:00:00.000Z");
    at(START);
    sampler.tick();
    expect(readSamples(db, workerSource("w1"), new Date(0), new Date(START))).toEqual([]);
  });
});

describe("readSamples", () => {
  it("returns one source's samples inside the window, oldest first", () => {
    const db = openStore(":memory:");
    const sample = (at: string) => ({
      at,
      cpuLoad: 1,
      memoryPercent: 2,
      diskPercent: 3,
      ioPressure: null,
    });
    recordSample(db, HOST_SOURCE, sample("2026-11-25T12:00:00.000Z"));
    recordSample(db, HOST_SOURCE, sample("2026-11-24T12:00:00.000Z"));
    recordSample(db, HOST_SOURCE, sample("2026-11-20T12:00:00.000Z"));
    recordSample(db, workerSource("w1"), sample("2026-11-25T11:00:00.000Z"));
    expect(
      readSamples(db, HOST_SOURCE, new Date("2026-11-24T12:00:00Z"), new Date(START)).map(
        (row) => row.at,
      ),
    ).toEqual(["2026-11-24T12:00:00.000Z", "2026-11-25T12:00:00.000Z"]);
  });
});

describe("bucketSamples", () => {
  it("averages each reading over its span and leaves a span with no reading null", () => {
    const hour = 3_600_000;
    const points = bucketSamples(
      [
        {
          at: "2026-11-25T10:10:00.000Z",
          cpuLoad: 1,
          memoryPercent: 40,
          diskPercent: null,
          ioPressure: null,
        },
        {
          at: "2026-11-25T10:40:00.000Z",
          cpuLoad: 3,
          memoryPercent: 60,
          diskPercent: null,
          ioPressure: null,
        },
        {
          at: "2026-11-25T12:00:00.000Z",
          cpuLoad: 2,
          memoryPercent: 50,
          diskPercent: 10,
          ioPressure: null,
        },
      ],
      fixedEdges(new Date("2026-11-25T09:30:00Z"), new Date("2026-11-25T12:00:00Z"), hour),
    );
    expect(points.map((point) => point.start.toISOString())).toEqual([
      "2026-11-25T09:00:00.000Z",
      "2026-11-25T10:00:00.000Z",
      "2026-11-25T11:00:00.000Z",
      "2026-11-25T12:00:00.000Z",
    ]);
    expect(points.map((point) => [point.cpuLoad, point.memoryPercent, point.diskPercent])).toEqual([
      [null, null, null],
      [2, 50, null],
      [null, null, null],
      [2, 50, 10],
    ]);
  });
});

describe("several machines' samples", () => {
  it("reads every source's samples in one call, each oldest first, with none for a quiet source", () => {
    const db = openStore(":memory:");
    const at = (minutes: number): string =>
      new Date(Date.UTC(2026, 10, 25, 12, minutes)).toISOString();
    const sample = (minutes: number, cpu: number) => ({
      at: at(minutes),
      cpuLoad: cpu,
      memoryPercent: 50,
      diskPercent: 60,
      ioPressure: null,
    });
    recordSample(db, "worker:b", sample(10, 2));
    recordSample(db, HOST_SOURCE, sample(20, 1));
    recordSample(db, HOST_SOURCE, sample(5, 3));
    recordSample(db, "worker:c", sample(0, 9));

    const read = readSamplesFor(
      db,
      [HOST_SOURCE, "worker:b", "worker:quiet"],
      new Date(at(0)),
      new Date(at(30)),
    );

    expect(read.get(HOST_SOURCE)?.map((row) => row.cpuLoad)).toEqual([3, 1]);
    expect(read.get("worker:b")?.map((row) => row.at)).toEqual([at(10)]);
    expect(read.get("worker:quiet")).toEqual([]);
    expect(read.has("worker:c")).toBe(false);
  });
});

describe("points in the viewer's zone", () => {
  it("aligns day-long points to midnight in a zone ahead of UTC", () => {
    const since = new Date("2026-11-20T00:00:00Z");
    const until = new Date("2026-11-22T00:00:00Z");
    const points = bucketSamples(
      [
        {
          at: "2026-11-20T20:00:00.000Z",
          cpuLoad: 1,
          memoryPercent: null,
          diskPercent: null,
          ioPressure: null,
        },
      ],
      fixedEdges(since, until, 86_400_000, 5.5 * 3_600_000),
    );

    // 20:00 UTC on Nov 20 is 01:30 on Nov 21 at UTC+5:30, so it falls in the day that starts then.
    expect(points[0]?.start.toISOString()).toBe("2026-11-19T18:30:00.000Z");
    expect(points[1]?.start.toISOString()).toBe("2026-11-20T18:30:00.000Z");
    expect(points[1]?.cpuLoad).toBe(1);
    expect(points[0]?.cpuLoad).toBeNull();
  });
});
