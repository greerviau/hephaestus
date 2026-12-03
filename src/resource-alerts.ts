import type { Database } from "./store.js";
import {
  RESOURCE_METRICS,
  type ResourceAlertSettings,
  type ResourceMachine,
  type ResourceMetric,
} from "./config/resource-alerts.js";
import type { TaskStore } from "./factory/tasks.js";
import type { HostReadings } from "./host-health.js";
import { getMeta, setMeta } from "./meta.js";
import { machinesUse, type MachineUse } from "./machine-use.js";

const CROSSED_KEY = "resource_alerts_crossed";

/** A machine's use in percent by metric; undefined where there is no reading to trust. */
interface MachinePercents {
  id: string;
  name: string;
  kind: ResourceMachine;
  use: Record<ResourceMetric, number | undefined>;
}

const METRIC_NAMES: Record<ResourceMetric, string> = {
  diskPercent: "Disk",
  memoryPercent: "Memory",
  cpuPercent: "CPU",
};

/** Load per core over five minutes, so a threshold means the same on any number of cores. */
function cpuPercent({ load, cores }: MachineUse): number | undefined {
  return load === null || cores === null || cores <= 0
    ? undefined
    : Math.round((load.fiveMinutes / cores) * 100 * 10) / 10;
}

function percents(use: MachineUse): Record<ResourceMetric, number | undefined> {
  return {
    diskPercent: use.diskPercent ?? undefined,
    memoryPercent: use.memoryPercent ?? undefined,
    cpuPercent: cpuPercent(use),
  };
}

function valueText(metric: ResourceMetric, value: number): string {
  return metric === "cpuPercent"
    ? `${String(value)}% (5-minute load per core)`
    : `${String(value)}% used`;
}

export interface ResourceAlertsOptions {
  db: Database;
  tasks: Pick<TaskStore, "notify">;
  /** The deployed config's thresholds. */
  thresholds: () => ResourceAlertSettings;
  /** The host's current readings. */
  host: () => HostReadings;
  now?: () => Date;
}

/**
 * Tells the owner when the host's or a worker's disk, memory, or CPU reaches its threshold,
 * and again when it falls back under it. Each notice is a notification, so it shows in Needs
 * you and goes to the chat's alerts while they are on. What has crossed is kept in the state
 * database, so a restart neither repeats an alert nor misses a recovery.
 */
export class ResourceAlerts {
  constructor(private readonly options: ResourceAlertsOptions) {}

  check(): void {
    const thresholds = this.options.thresholds();
    const before = new Set(this.crossed());
    const after = new Set<string>();
    for (const machine of this.machines()) {
      for (const metric of RESOURCE_METRICS) {
        const key = `${machine.kind}\n${machine.id}\n${metric}`;
        const threshold = thresholds[machine.kind][metric];
        // A metric turned off forgets its crossing, so turning it on again starts afresh.
        if (threshold <= 0) continue;
        const value = machine.use[metric];
        const was = before.has(key);
        // With no reading to trust, the machine keeps whatever state it had.
        if (value === undefined) {
          if (was) after.add(key);
          continue;
        }
        const name = METRIC_NAMES[metric];
        if (value >= threshold) {
          after.add(key);
          if (!was) {
            this.options.tasks.notify(
              `${name} on ${machine.name} is at ${valueText(metric, value)}, at or above the ${String(threshold)}% threshold.`,
            );
          }
        } else if (was) {
          this.options.tasks.notify(
            `${name} on ${machine.name} is back under the ${String(threshold)}% threshold, at ${valueText(metric, value)}.`,
          );
        }
      }
    }
    setMeta(this.options.db, CROSSED_KEY, JSON.stringify([...after]));
  }

  private crossed(): string[] {
    try {
      const parsed: unknown = JSON.parse(getMeta(this.options.db, CROSSED_KEY) ?? "[]");
      return Array.isArray(parsed)
        ? parsed.filter((key): key is string => typeof key === "string")
        : [];
    } catch {
      return [];
    }
  }

  private machines(): MachinePercents[] {
    const { host, workers } = machinesUse(
      this.options.db,
      this.options.host(),
      this.options.now?.() ?? new Date(),
    );
    return [
      { id: "host", name: "the host", kind: "host", use: percents(host) },
      ...workers
        .filter((worker) => worker.enabled)
        .map((worker): MachinePercents => ({
          id: worker.environmentId,
          name: worker.label,
          kind: "workers",
          use: percents(worker),
        })),
    ];
  }
}
