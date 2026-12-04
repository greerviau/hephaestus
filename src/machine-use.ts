import type { HostReadings } from "./host-health.js";
import type { Database } from "./store.js";
import { resourceReadings, type WorkerFacts } from "./workers/facts.js";

/** A machine's resource use; null where there is no reading to trust. */
export interface MachineUse {
  load: { oneMinute: number; fiveMinutes: number } | null;
  cores: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  ioPressure: number | null;
}

interface WorkerUse extends MachineUse {
  environmentId: string;
  label: string;
  enabled: boolean;
  /** When the worker took the readings; null when it has no fresh one. */
  at: string | null;
}

interface MachinesUse {
  host: MachineUse;
  /** Every worker, by label. */
  workers: WorkerUse[];
}

/**
 * The 5-minute load per core in percent, to one decimal, so a threshold means the same on any
 * number of cores; undefined without a load or a core count.
 */
export function cpuPercent(
  load: { fiveMinutes: number } | null,
  cores: number | null,
): number | undefined {
  return load === null || cores === null || cores <= 0
    ? undefined
    : Math.round((load.fiveMinutes / cores) * 100 * 10) / 10;
}

/** The host's readings and each worker's last fresh report, as the metrics sampler and resource alerts read them. */
export function machinesUse(db: Database, host: HostReadings, now: Date): MachinesUse {
  const rows = db
    .prepare(
      "SELECT environment_id AS environmentId, label, enabled, facts FROM workers ORDER BY label",
    )
    .all() as { environmentId: string; label: string; enabled: number; facts: string | null }[];
  return {
    host: {
      load: host.load,
      cores: host.cores,
      memoryPercent: host.memory?.usedPercent ?? null,
      diskPercent: host.disk?.usedPercent ?? null,
      ioPressure: host.ioPressure,
    },
    workers: rows.map(({ environmentId, label, enabled, facts }) => {
      const { cpu, memory, disk, ioPressure } = resourceReadings(
        facts === null ? null : (JSON.parse(facts) as WorkerFacts),
        now.getTime(),
      );
      return {
        environmentId,
        label,
        enabled: enabled === 1,
        at: [cpu, memory, disk, ioPressure].find((reading) => reading.available)?.at ?? null,
        load: cpu.available ? cpu.value.load : null,
        cores: cpu.available ? cpu.value.cores : null,
        memoryPercent: memory.available ? memory.value.usedPercent : null,
        diskPercent: disk.available ? disk.value.usedPercent : null,
        ioPressure: ioPressure.available ? ioPressure.value : null,
      };
    }),
  };
}
