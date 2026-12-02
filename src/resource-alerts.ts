import type { Database } from "better-sqlite3";
import {
  RESOURCE_METRICS,
  type ResourceAlertSettings,
  type ResourceMachine,
  type ResourceMetric,
} from "./config/resource-alerts.js";
import type { TaskStore } from "./factory/tasks.js";
import type { HostReadings } from "./host-health.js";
import { getMeta, setMeta } from "./meta.js";
import { resourceReadings, type WorkerFacts } from "./workers/facts.js";

const CROSSED_KEY = "resource_alerts_crossed";

/** A machine's use in percent by metric; undefined where there is no reading to trust. */
interface MachineUse {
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

const round = (value: number): number => Math.round(value * 10) / 10;

/** Load per core over five minutes, so a threshold means the same on any number of cores. */
function cpuPercent(fiveMinutes: number, cores: number | null): number | undefined {
  return cores === null || cores <= 0 ? undefined : round((fiveMinutes / cores) * 100);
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

  private machines(): MachineUse[] {
    const host = this.options.host();
    const now = (this.options.now?.() ?? new Date()).getTime();
    const workers = (
      this.options.db
        .prepare(
          "SELECT environment_id AS id, label, facts FROM workers WHERE enabled = 1 ORDER BY label",
        )
        .all() as { id: string; label: string; facts: string | null }[]
    ).map(({ id, label, facts }): MachineUse => {
      const readings = resourceReadings(
        facts === null ? null : (JSON.parse(facts) as WorkerFacts),
        now,
      );
      return {
        id,
        name: label,
        kind: "workers",
        use: {
          diskPercent: readings.disk.available ? readings.disk.value.usedPercent : undefined,
          memoryPercent: readings.memory.available ? readings.memory.value.usedPercent : undefined,
          cpuPercent: readings.cpu.available
            ? cpuPercent(readings.cpu.value.load.fiveMinutes, readings.cpu.value.cores)
            : undefined,
        },
      };
    });
    return [
      {
        id: "host",
        name: "the host",
        kind: "host",
        use: {
          diskPercent: host.disk?.usedPercent,
          memoryPercent: host.memory?.usedPercent,
          cpuPercent:
            host.load === null ? undefined : cpuPercent(host.load.fiveMinutes, host.cores),
        },
      },
      ...workers,
    ];
  }
}
