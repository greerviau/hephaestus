import { type Database, transaction } from "./store.js";
import type { MetricsSettings } from "./config/metrics.js";
import type { HostReadings } from "./host-health.js";
import { machinesUse, type MachineUse } from "./machine-use.js";

/** One sample of a machine's resource use. A null reading is one that could not be taken. */
export interface MetricSample {
  at: string;
  /** The 1-minute load average, which counts processes waiting on disk as well as on the CPU. */
  cpuLoad: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  /**
   * The percent of the last minute in which all non-idle tasks were stalled on IO at the same
   * time; null where Linux PSI is missing.
   */
  ioPressure: number | null;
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
    "INSERT OR IGNORE INTO metric_samples (source, at, cpu_load, memory_percent, disk_percent, io_pressure) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    source,
    sample.at,
    sample.cpuLoad,
    sample.memoryPercent,
    sample.diskPercent,
    sample.ioPressure,
  );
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
      `SELECT at, cpu_load AS cpuLoad, memory_percent AS memoryPercent, disk_percent AS diskPercent,
         io_pressure AS ioPressure
       FROM metric_samples WHERE source = ? AND at >= ? AND at <= ? ORDER BY at`,
    )
    .all(source, since.toISOString(), until.toISOString()) as MetricSample[];
}

/** Each source's samples taken from `since` up to and including `until`, oldest first, in one read. */
export function readSamplesFor(
  db: Database,
  sources: readonly string[],
  since: Date,
  until: Date,
): Map<string, MetricSample[]> {
  const bySource = new Map<string, MetricSample[]>(sources.map((source) => [source, []]));
  if (sources.length === 0) return bySource;
  const rows = db
    .prepare(
      `SELECT source, at, cpu_load AS cpuLoad, memory_percent AS memoryPercent, disk_percent AS diskPercent,
         io_pressure AS ioPressure
       FROM metric_samples WHERE source IN (${sources.map(() => "?").join(", ")}) AND at >= ? AND at <= ?
       ORDER BY source, at`,
    )
    .all(...sources, since.toISOString(), until.toISOString()) as (MetricSample & {
    source: string;
  })[];
  for (const { source, ...sample } of rows) bySource.get(source)?.push(sample);
  return bySource;
}

/** Deletes every sample taken before `before`, and returns how many it deleted. */
function pruneSamples(db: Database, before: Date): number {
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
    const { host, workers } = machinesUse(this.db, this.host(), now);
    const sample = (at: string, use: MachineUse): MetricSample => ({
      at,
      cpuLoad: use.load?.oneMinute ?? null,
      memoryPercent: use.memoryPercent,
      diskPercent: use.diskPercent,
      ioPressure: use.ioPressure,
    });
    this.last = now.toISOString();
    transaction(this.db, () => {
      recordSample(this.db, HOST_SOURCE, sample(now.toISOString(), host));
      // A worker's sample is stamped with its last fresh report's time.
      for (const worker of workers) {
        if (worker.at !== null) {
          recordSample(this.db, workerSource(worker.environmentId), sample(worker.at, worker));
        }
      }
    });
  }
}

/** One point on a chart: the mean of each reading over the samples in its span, or null for none. */
export interface MetricPoint {
  start: Date;
  cpuLoad: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  ioPressure: number | null;
}

/**
 * The edges of spans of `bucketMs` that cover `since` to `until`, aligned to whole spans of a
 * clock `offsetMs` ahead of UTC: each span's start, then the end of the last.
 */
export function fixedEdges(since: Date, until: Date, bucketMs: number, offsetMs = 0): number[] {
  const first = Math.floor((since.getTime() + offsetMs) / bucketMs) * bucketMs - offsetMs;
  const count = Math.floor((until.getTime() - first) / bucketMs) + 1;
  return Array.from({ length: count + 1 }, (_, index) => first + index * bucketMs);
}

/** The index of the span in `edges` that holds `at`, or -1 for a time outside them. */
function spanOf(edges: readonly number[], at: number): number {
  let low = 0;
  let high = edges.length - 1;
  if (Number.isNaN(at) || at < (edges[low] ?? 0) || at >= (edges[high] ?? 0)) return -1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (at < (edges[middle] ?? 0)) high = middle;
    else low = middle;
  }
  return low;
}

/**
 * The samples averaged over the spans between consecutive `edges`, given in
 * order as each span's start and then the end of the last. The spans need
 * not be equal, so a day in a zone can be 23 or 25 hours long.
 */
export function bucketSamples(
  samples: readonly MetricSample[],
  edges: readonly number[],
): MetricPoint[] {
  const sums = edges.slice(0, -1).map(() => ({
    cpuLoad: [0, 0],
    memoryPercent: [0, 0],
    diskPercent: [0, 0],
    ioPressure: [0, 0],
  }));
  for (const sample of samples) {
    const sum = sums[spanOf(edges, Date.parse(sample.at))];
    if (sum === undefined) continue;
    for (const key of ["cpuLoad", "memoryPercent", "diskPercent", "ioPressure"] as const) {
      const value = sample[key];
      if (value === null) continue;
      sum[key][0] = (sum[key][0] ?? 0) + value;
      sum[key][1] = (sum[key][1] ?? 0) + 1;
    }
  }
  const mean = ([total = 0, n = 0]: number[]): number | null => (n === 0 ? null : total / n);
  return sums.map((sum, index) => ({
    start: new Date(edges[index] ?? 0),
    cpuLoad: mean(sum.cpuLoad),
    memoryPercent: mean(sum.memoryPercent),
    diskPercent: mean(sum.diskPercent),
    ioPressure: mean(sum.ioPressure),
  }));
}
