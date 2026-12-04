import { readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, hostname, loadavg, networkInterfaces, totalmem, uptime } from "node:os";
import { ExecError, exec } from "./exec.js";
import type { Database } from "./store.js";
import { ThreadEvents } from "./t3/events.js";
import { GATEWAY_SERVICE_NAME, SERVICE_NAME } from "./paths.js";
import { parseWindow } from "./factory/stats.js";
import {
  machineAddresses,
  resourceReadings,
  resourcesText,
  usedPercent,
  type ResourceReadings,
  type WorkerFacts,
} from "./workers/facts.js";

/** The machine's numbers, read from the system. Tests supply their own. */
export interface HostProbe {
  loadAverage(): number[];
  cpuCount(): number;
  totalMemory(): number;
  freeMemory(): number;
  /** Bytes total and free on the disk that holds `path`, or undefined when it cannot be read. */
  disk(path: string): { total: number; free: number } | undefined;
  /** Seconds since the machine booted. */
  uptimeSeconds(): number;
  /** Seconds since Hephaestus's own process started. */
  processUptimeSeconds(): number;
  hostname(): string;
  /** The text of /etc/os-release, or undefined where there is none. */
  osRelease(): string | undefined;
  /** Every IP address on the machine's network interfaces. */
  addresses(): string[];
  /** The text of /proc/pressure/io, or undefined where the kernel has no pressure stall information. */
  ioPressure(): string | undefined;
}

/** What `systemctl --user is-active` says of a unit, or undefined when systemd cannot be asked. */
export type ServiceProbe = (unit: string) => Promise<string | undefined>;

const systemProbe: HostProbe = {
  loadAverage: () => loadavg(),
  cpuCount: () => cpus().length,
  totalMemory: () => totalmem(),
  freeMemory: () => freemem(),
  disk(path) {
    try {
      const stats = statfsSync(path);
      return { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
    } catch {
      return undefined;
    }
  },
  uptimeSeconds: () => uptime(),
  processUptimeSeconds: () => process.uptime(),
  hostname: () => hostname(),
  osRelease() {
    try {
      return readFileSync("/etc/os-release", "utf8");
    } catch {
      return undefined;
    }
  },
  addresses: () =>
    Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((each) => each.address)),
  ioPressure() {
    try {
      return readFileSync("/proc/pressure/io", "utf8");
    } catch {
      return undefined;
    }
  },
};

const systemServiceState: ServiceProbe = async (unit) => {
  let stdout: string;
  try {
    stdout = (await exec("systemctl", ["--user", "is-active", unit], { timeoutMs: 5_000 })).stdout;
  } catch (error) {
    // is-active exits non-zero for any state but active; only a spawn failure or the timeout
    // leaves the state unknown.
    if (!(error instanceof ExecError) || typeof error.code !== "number" || error.killed)
      return undefined;
    stdout = error.stdout;
  }
  const state = stdout.trim();
  return state === "" ? undefined : state;
};

/** What systemd says of Hephaestus's service and the Hermes gateway; null where it could not be asked. */
export interface ServiceStates {
  service: string | null;
  hermesGateway: string | null;
}

/** Apart from readHost, so only a caller that shows service states pays for the systemctl spawns. */
export async function readServices(
  probe: ServiceProbe = systemServiceState,
): Promise<ServiceStates> {
  const state = (unit: string): Promise<string | null> =>
    probe(unit).then(
      (value) => value ?? null,
      () => null,
    );
  const [service, hermesGateway] = await Promise.all([
    state(SERVICE_NAME),
    state(GATEWAY_SERVICE_NAME),
  ]);
  return { service, hermesGateway };
}

export interface HostHealth {
  cpu: { cores: number; load: { oneMinute: number; fiveMinutes: number; fifteenMinutes: number } };
  memory: { totalBytes: number; freeBytes: number; usedPercent: number };
  /** Null when the disk could not be read. */
  disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  uptimeSeconds: number;
  hephaestus: {
    processUptimeSeconds: number;
    service: string | null;
    hermesGateway: string | null;
  };
  workers: {
    label: string;
    enabled: boolean;
    deployedVersion: number | null;
    problem: string | null;
    /** What the worker last reported of its CPU, memory, and disk, or why it is unavailable. */
    resources: ResourceReadings;
  }[];
  /** Whether T3 said which workers are online; when it did not, no reading counts as offline. */
  workerLinks: "checked" | "unknown";
  /** Failures Hephaestus recorded in the window, newest first. */
  recentErrors: { source: string; at: string; message: string }[];
  errorWindow: string;
}

const GIB = 1024 ** 3;

/**
 * The host's CPU, memory, disk, and uptime, the state of Hephaestus's
 * services and workers, and the failures recorded in the window. It only
 * reads.
 */
export function hostHealth(
  db: Database,
  options: {
    path: string;
    window?: string | undefined;
    now?: Date;
    probe?: HostProbe;
    services: ServiceStates;
    /** Whether T3 reaches each linked machine, by environment id; undefined when T3 did not answer. */
    links?: ReadonlyMap<string, boolean> | undefined;
  },
): HostHealth {
  const probe = options.probe ?? systemProbe;
  const now = options.now ?? new Date();
  const window = parseWindow(options.window ?? "24h", now);
  const [one = 0, five = 0, fifteen = 0] = probe.loadAverage();
  const total = probe.totalMemory();
  const free = probe.freeMemory();
  const disk = probe.disk(options.path);

  const errors = [
    ...(
      db
        .prepare(
          `SELECT 'tool call ' || tool AS source, at, result AS message FROM mcp_calls
           WHERE ok = 0 AND at >= ? AND at <= ?`,
        )
        .all(window.since, window.until) as { source: string; at: string; message: string }[]
    ).map((row) => ({ ...row, message: errorText(row.message) })),
    ...(
      db
        .prepare(
          `SELECT 'worker task ' || kind AS source, updated_at AS at, detail AS message FROM worker_tasks
           WHERE status = 'failed' AND updated_at >= ? AND updated_at <= ?`,
        )
        .all(window.since, window.until) as { source: string; at: string; message: string }[]
    ).map((row) => ({ ...row, message: errorText(row.message) })),
    ...new ThreadEvents(db)
      .failedLaunches(window.since, window.until)
      .map((row) => ({ source: "thread launch", ...row })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 20)
    .map((row) => ({ ...row, message: row.message.slice(0, 300) }));

  const workers = (
    db
      .prepare(
        "SELECT environment_id AS environmentId, label, enabled, deployed_version AS deployedVersion, instance_problem AS problem, facts FROM workers ORDER BY label",
      )
      .all() as {
      environmentId: string;
      label: string;
      enabled: number;
      deployedVersion: number | null;
      problem: string | null;
      facts: string | null;
    }[]
  ).map(({ facts, environmentId, ...row }) => ({
    ...row,
    enabled: row.enabled === 1,
    resources: resourceReadings(
      facts === null ? null : (JSON.parse(facts) as WorkerFacts),
      now.getTime(),
      // A worker T3 no longer links is as unreachable as one whose link is down.
      { offline: options.links !== undefined && options.links.get(environmentId) !== true },
    ),
  }));

  return {
    cpu: {
      cores: probe.cpuCount(),
      load: { oneMinute: one, fiveMinutes: five, fifteenMinutes: fifteen },
    },
    memory: { totalBytes: total, freeBytes: free, usedPercent: usedPercent(free, total) },
    disk:
      disk === undefined
        ? null
        : {
            totalBytes: disk.total,
            freeBytes: disk.free,
            usedPercent: usedPercent(disk.free, disk.total),
          },
    uptimeSeconds: Math.round(probe.uptimeSeconds()),
    hephaestus: {
      processUptimeSeconds: Math.round(probe.processUptimeSeconds()),
      ...options.services,
    },
    workers,
    workerLinks: options.links === undefined ? "unknown" : "checked",
    recentErrors: errors,
    errorWindow: window.label,
  };
}

/** A reading the dashboard shows; null where the probe failed or gave a value no machine has. */
export interface HostReadings {
  /** The machine's name, or null when it cannot be read. */
  name: string | null;
  /** The OS and its version, such as "Ubuntu 26.04", or null when they cannot be read. */
  os: string | null;
  cores: number | null;
  load: { oneMinute: number; fiveMinutes: number; fifteenMinutes: number } | null;
  memory: { totalBytes: number; freeBytes: number; usedBytes: number; usedPercent: number } | null;
  disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  uptimeSeconds: number | null;
  /** The addresses machineAddresses keeps, or null when the read failed or kept none. */
  addresses: string[] | null;
  /**
   * The percent of the last minute in which all non-idle tasks were stalled on IO at the same
   * time, or null where it cannot be read.
   */
  ioPressure: number | null;
}

/** The full avg60 value of a /proc/pressure/io text, or null when it has none. */
function fullAvg60(text: string | undefined): number | null {
  const value = Number(/^full\b.*\bavg60=([\d.]+)/m.exec(text ?? "")?.[1] ?? Number.NaN);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** "Ubuntu 26.04" from os-release's NAME and VERSION_ID; undefined without a NAME. */
function osName(release: string | undefined): string | undefined {
  if (release === undefined) return undefined;
  const field = (key: string): string | undefined => {
    const value = new RegExp(`^${key}=(.*)$`, "m").exec(release)?.[1]?.trim();
    return value?.replace(/^"(.*)"$/, "$1");
  };
  const name = field("NAME");
  if (name === undefined || name === "") return undefined;
  const version = field("VERSION_ID");
  return version === undefined || version === "" ? name : `${name} ${version}`;
}

const positive = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

/**
 * The host's numbers for the Machines page, the metrics sampler, and resource alerts. Unlike
 * `hostHealth`, which the chat report reads, each one is null when it cannot be read, so the page
 * never shows a zero the system did not report.
 */
export function readHost(options: { path: string; probe?: HostProbe }): HostReadings {
  const probe = options.probe ?? systemProbe;
  const cores = attempt(() => probe.cpuCount());
  const load = attempt(() => probe.loadAverage());
  const total = attempt(() => probe.totalMemory());
  const free = attempt(() => probe.freeMemory());
  const disk = attempt(() => probe.disk(options.path));
  const uptimeSeconds = attempt(() => probe.uptimeSeconds());
  const name = attempt(() => probe.hostname())?.trim();
  const os = osName(attempt(() => probe.osRelease()));
  const addresses = machineAddresses(attempt(() => probe.addresses()) ?? []);
  const [one, five, fifteen] = load ?? [];
  const loadRead =
    one !== undefined &&
    five !== undefined &&
    fifteen !== undefined &&
    [one, five, fifteen].every((value) => Number.isFinite(value) && value >= 0);
  const memoryRead =
    positive(total) && free !== undefined && Number.isFinite(free) && free >= 0 && free <= total;
  const diskRead =
    disk !== undefined &&
    positive(disk.total) &&
    Number.isFinite(disk.free) &&
    disk.free >= 0 &&
    disk.free <= disk.total;
  return {
    name: name === undefined || name === "" ? null : name,
    os: os ?? null,
    addresses: addresses.length === 0 ? null : addresses,
    cores: positive(cores) ? cores : null,
    load: loadRead ? { oneMinute: one, fiveMinutes: five, fifteenMinutes: fifteen } : null,
    memory: memoryRead
      ? {
          totalBytes: total,
          freeBytes: free,
          usedBytes: total - free,
          usedPercent: usedPercent(free, total),
        }
      : null,
    disk: diskRead
      ? {
          totalBytes: disk.total,
          freeBytes: disk.free,
          usedPercent: usedPercent(disk.free, disk.total),
        }
      : null,
    uptimeSeconds: positive(uptimeSeconds) ? Math.round(uptimeSeconds) : null,
    ioPressure: fullAvg60(attempt(() => probe.ioPressure())),
  };
}

/** A tool-call result or task detail is JSON; the message inside is what matters. */
function errorText(raw: string): string {
  try {
    const value = JSON.parse(raw) as { error?: unknown; reason?: unknown };
    for (const field of [value.error, value.reason]) if (typeof field === "string") return field;
  } catch {
    // Not JSON: keep the text as it is.
  }
  return raw;
}

/** Seconds as days and hours, hours and minutes, or minutes. */
export function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${String(days)} d ${String(hours)} h`;
  if (hours > 0) return `${String(hours)} h ${String(minutes)} min`;
  return `${String(minutes)} min`;
}

/** Bytes as GiB with one decimal. */
export const gib = (bytes: number): string => (bytes / GIB).toFixed(1);

/** The health report as bullet lines for a chat, with no table. */
export function formatHostHealth(health: HostHealth): string {
  const lines = ["Host health:"];
  const { load } = health.cpu;
  lines.push(
    `- CPU: ${String(health.cpu.cores)} cores, load average ${load.oneMinute.toFixed(2)} (1 min), ${load.fiveMinutes.toFixed(2)} (5 min), ${load.fifteenMinutes.toFixed(2)} (15 min).`,
  );
  lines.push(
    `- Memory: ${String(health.memory.usedPercent)}% used, ${gib(health.memory.freeBytes)} GiB free of ${gib(health.memory.totalBytes)} GiB.`,
  );
  lines.push(
    health.disk === null
      ? "- Disk: could not be read."
      : `- Disk: ${String(health.disk.usedPercent)}% used, ${gib(health.disk.freeBytes)} GiB free of ${gib(health.disk.totalBytes)} GiB.`,
  );
  lines.push(`- Host uptime: ${duration(health.uptimeSeconds)}.`);
  const state = (value: string | null): string => value ?? "unknown (systemd could not be asked)";
  lines.push(
    `- Hephaestus service: ${state(health.hephaestus.service)}, process up ${duration(health.hephaestus.processUptimeSeconds)}.`,
  );
  lines.push(`- Hermes gateway service: ${state(health.hephaestus.hermesGateway)}.`);
  if (health.workers.length === 0) lines.push("- Workers: none set up.");
  else {
    lines.push(
      health.workerLinks === "checked"
        ? "- Workers:"
        : "- Workers (T3 did not answer, so whether each is online is unknown):",
    );
    for (const worker of health.workers) {
      const parts = [
        worker.enabled ? "enabled" : "disabled",
        worker.deployedVersion === null
          ? "no config deployed"
          : `config version ${String(worker.deployedVersion)}`,
        worker.problem === null ? "no problem reported" : `problem: ${worker.problem}`,
      ];
      lines.push(`  - ${worker.label}: ${parts.join(", ")}.`);
      lines.push(`    - Resources: ${resourcesText(worker.resources)}.`);
    }
  }
  if (health.recentErrors.length === 0) {
    lines.push(`- Recent errors: none recorded in the last ${health.errorWindow}.`);
  } else {
    lines.push(`- Recent errors in the last ${health.errorWindow}:`);
    for (const error of health.recentErrors.slice(0, 10)) {
      lines.push(`  - ${error.at} ${error.source}: ${error.message}`);
    }
  }
  return lines.join("\n");
}
