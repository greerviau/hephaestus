/**
 * How often Hephaestus samples the host's and workers' load average, IO pressure, memory, and disk, and how long it
 * keeps the samples, as `factory.metrics` holds it. Either field may be left out.
 */
export interface MetricsConfig {
  /** Minutes between samples, from 1 to 1440. */
  intervalMinutes?: number;
  /** Days a sample is kept before it is deleted, from 1 to 365. */
  retentionDays?: number;
}

export type MetricsSettings = Required<MetricsConfig>;

export const DEFAULT_METRICS: MetricsSettings = { intervalMinutes: 5, retentionDays: 30 };

/** The largest value each metrics setting takes; the smallest is 1. */
export const METRICS_MAX = { intervalMinutes: 1440, retentionDays: 365 } as const satisfies Record<
  keyof MetricsSettings,
  number
>;

const LIMITS = {
  intervalMinutes: { path: "factory.metrics.intervalMinutes", max: METRICS_MAX.intervalMinutes },
  retentionDays: { path: "factory.metrics.retentionDays", max: METRICS_MAX.retentionDays },
} as const satisfies Record<keyof MetricsSettings, { path: string; max: number }>;

/** A metrics config with its defaults filled in. */
export function metricsSettings(metrics: MetricsConfig | undefined): MetricsSettings {
  return { ...DEFAULT_METRICS, ...metrics };
}

/** What is wrong with `value` as `factory.metrics`; empty when nothing is. */
export function metricsProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["factory.metrics must be an object"];
  }
  const metrics = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(metrics)) {
    if (!Object.hasOwn(LIMITS, key))
      problems.push(`factory.metrics.${key} is not a metrics setting`);
  }
  for (const [key, { path, max }] of Object.entries(LIMITS)) {
    const number = metrics[key];
    if (
      number !== undefined &&
      (!Number.isInteger(number) || (number as number) < 1 || (number as number) > max)
    ) {
      problems.push(`${path} must be a whole number from 1 to ${String(max)}`);
    }
  }
  return problems;
}
