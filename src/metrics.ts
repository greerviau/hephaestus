import { type Database, transaction } from "./store.js";
import type { MetricsSettings } from "./config/metrics.js";
import type { HostReadings } from "./host-health.js";
import { resourceReadings, type WorkerFacts } from "./workers/facts.js";

/** One sample of a machine's resource use. A null reading is one that could not be taken. */
export interface MetricSample {
  at: string;
  /** The 1-minute load average. */
  cpuLoad: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

/** The source the host's samples are stored under. */
export const HOST_SOURCE = "host";

/** The source a worker's samples are stored under. */
export function workerSource(environmentId: string): string {
  return `worker:${environmentId}`;
}

/** Stores a sample; a second sample for the same source and time is ignored. */
export function recordSample(db: Database, source: string, sample: MetricSample): void {
  db.prepare(
    "INSERT OR IGNORE INTO metric_samples (source, at, cpu_load, memory_percent, disk_percent) VALUES (?, ?, ?, ?, ?)",
  ).run(source, sample.at, sample.cpuLoad, sample.memoryPercent, sample.diskPercent);
}

/** A source's samples taken from `since` up to and including `until`, oldest first. */
export function readSamples(
  db: Database,
  source: string,
  since: Date,
  until: Date,
): MetricSample[] {
  return db
    .prepare(
      `SELECT at, cpu_load AS cpuLoad, memory_percent AS memoryPercent, disk_percent AS diskPercent
       FROM metric_samples WHERE source = ? AND at >= ? AND at <= ? ORDER BY at`,
    )
    .all(source, since.toISOString(), until.toISOString()) as MetricSample[];
}

/** Deletes every sample taken before `before`, and returns how many it deleted. */
export function pruneSamples(db: Database, before: Date): number {
  return db.prepare("DELETE FROM metric_samples WHERE at < ?").run(before.toISOString()).changes;
}

/** The periods a chart can show, the first being the default, each with the width of one point. */
export const PERIODS = {
  "24h": { label: "24 hours", ms: 24 * 3_600_000, bucketMs: 3_600_000 },
  "7d": { label: "7 days", ms: 7 * 86_400_000, bucketMs: 6 * 3_600_000 },
  "30d": { label: "30 days", ms: 30 * 86_400_000, bucketMs: 86_400_000 },
} as const;

export type Period = keyof typeof PERIODS;

export function isPeriod(value: string | null): value is Period {
  return value !== null && Object.hasOwn(PERIODS, value);
}

/** How often the service asks the sampler whether a sample is due. */
export const SAMPLER_TICK_MS = 60_000;

/**
 * Takes a sample of the host, and of each worker's last report, once `intervalMinutes` has passed
 * since the host's last sample, and deletes samples older than `retentionDays`. The last sample is
 * read from the store, so a restart does not sample early.
 */
export class MetricsSampler {
  private readonly db: Database;
  private readonly host: () => HostReadings;
  private readonly settings: () => MetricsSettings;
  private readonly now: () => Date;
  /** When the host was last sampled, read from the store on the first tick; null before any sample. */
  private last: string | null | undefined;

  constructor(options: {
    db: Database;
    host: () => HostReadings;
    settings: () => MetricsSettings;
    now?: () => Date;
  }) {
    this.db = options.db;
    this.host = options.host;
    this.settings = options.settings;
    this.now = options.now ?? (() => new Date());
  }

  tick(): void {
    const now = this.now();
    const { intervalMinutes, retentionDays } = this.settings();
    pruneSamples(this.db, new Date(now.getTime() - retentionDays * 86_400_000));
    this.last ??= (
      this.db
        .prepare("SELECT MAX(at) AS at FROM metric_samples WHERE source = ?")
        .get(HOST_SOURCE) as {
        at: string | null;
      }
    ).at;
    // Half a tick of slack keeps a timer that fires a little early from pushing a sample a tick
    // late, and a clock set back by more than an interval does not stall sampling.
    if (
      this.last !== null &&
      Math.abs(now.getTime() - Date.parse(this.last)) <
        intervalMinutes * 60_000 - SAMPLER_TICK_MS / 2
    ) {
      return;
    }
    const host = this.host();
    const sample: MetricSample = {
      at: now.toISOString(),
      cpuLoad: host.load?.oneMinute ?? null,
      memoryPercent: host.memory?.usedPercent ?? null,
      diskPercent: host.disk?.usedPercent ?? null,
    };
    this.last = sample.at;
    transaction(this.db, () => {
      recordSample(this.db, HOST_SOURCE, sample);
      for (const [environmentId, worker] of this.workers(now)) {
        recordSample(this.db, workerSource(environmentId), worker);
      }
    });
  }

  /** Each worker's last fresh report as a sample stamped with the report's time. */
  private workers(now: Date): [string, MetricSample][] {
    const rows = this.db
      .prepare("SELECT environment_id AS environmentId, facts FROM workers WHERE facts IS NOT NULL")
      .all() as { environmentId: string; facts: string }[];
    return rows.flatMap(({ environmentId, facts }) => {
      const readings = resourceReadings(JSON.parse(facts) as WorkerFacts, now.getTime());
      const { cpu, memory, disk } = readings;
      const at = [cpu, memory, disk].find((reading) => reading.available)?.at;
      if (at === undefined) return [];
      return [
        [
          environmentId,
          {
            at,
            cpuLoad: cpu.available ? cpu.value.load.oneMinute : null,
            memoryPercent: memory.available ? memory.value.usedPercent : null,
            diskPercent: disk.available ? disk.value.usedPercent : null,
          },
        ],
      ];
    });
  }
}

/** One point on a chart: the mean of each reading over the samples in its span, or null for none. */
export interface MetricPoint {
  start: Date;
  cpuLoad: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

/**
 * The samples from `since` to `until` averaged over spans of `bucketMs`, aligned to whole spans
 * since the epoch so the points fall on round hours and days in UTC.
 */
export function bucketSamples(
  samples: readonly MetricSample[],
  since: Date,
  until: Date,
  bucketMs: number,
): MetricPoint[] {
  const first = Math.floor(since.getTime() / bucketMs) * bucketMs;
  const count = Math.floor((until.getTime() - first) / bucketMs) + 1;
  const sums = Array.from({ length: count }, () => ({
    cpuLoad: [0, 0],
    memoryPercent: [0, 0],
    diskPercent: [0, 0],
  }));
  for (const sample of samples) {
    const sum = sums[Math.floor((Date.parse(sample.at) - first) / bucketMs)];
    if (sum === undefined) continue;
    for (const key of ["cpuLoad", "memoryPercent", "diskPercent"] as const) {
      const value = sample[key];
      if (value === null) continue;
      sum[key][0] = (sum[key][0] ?? 0) + value;
      sum[key][1] = (sum[key][1] ?? 0) + 1;
    }
  }
  const mean = ([total = 0, n = 0]: number[]): number | null => (n === 0 ? null : total / n);
  return sums.map((sum, index) => ({
    start: new Date(first + index * bucketMs),
    cpuLoad: mean(sum.cpuLoad),
    memoryPercent: mean(sum.memoryPercent),
    diskPercent: mean(sum.diskPercent),
  }));
}
