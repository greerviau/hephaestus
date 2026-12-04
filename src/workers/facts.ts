import { isIP } from "node:net";

/** The toolchains every worker reports, with the names the Machines page shows. */
export const TOOLS = {
  xcode: "Xcode",
  msvc: "MSVC",
  docker: "Docker",
  node: "Node.js",
  python: "Python",
  git: "git",
} as const;

export type ToolName = keyof typeof TOOLS;

export type ToolFact = { present: true; version: string | null } | { present: false };

/**
 * What a worker last reported about its machine. A null fact, or a tool missing from `tools`, is
 * one the worker could not read.
 */
export interface WorkerFacts {
  at: string;
  os: { name: string | null; version: string | null };
  arch: string | null;
  tools: Partial<Record<ToolName, ToolFact>>;
  /** Missing from facts reported before workers reported their resource use. */
  resources?: ResourceFacts;
  /** The addresses machineAddresses keeps; missing when the worker did not report them. */
  addresses?: string[];
}

const MAX_LABEL = 40;
const MAX_LABELS = 20;

/** The owner's labels for a worker: trimmed, non-empty, and unique ignoring case. */
export function normalizeLabels(labels: readonly string[]): string[] {
  const kept: string[] = [];
  for (const label of labels) {
    const text = label.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
    if (text === "" || kept.some((each) => each.toLowerCase() === text.toLowerCase())) continue;
    kept.push(text);
  }
  return kept.slice(0, MAX_LABELS);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** The first dotted version number in a tool's output, such as 27.3.1 in "Docker version 27.3.1, build ce12230". */
function versionIn(output: string): string | null {
  return /\d+(?:\.\d+)+/.exec(output)?.[0] ?? /\d+/.exec(output)?.[0] ?? null;
}

/** An IPv6 address in its shortest lowercase form, so one address written two ways compares equal. */
function canonicalIpv6(address: string): string {
  return new URL(`http://[${address}]/`).hostname.slice(1, -1);
}

/**
 * 127.0.0.0/8, ::1, 169.254.0.0/16, and fe80::/10, which no other machine can reach, also as
 * IPv4-mapped IPv6 addresses. An IPv6 address must be canonical.
 */
function localOnly(address: string, family: number): boolean {
  if (family === 4) return address.startsWith("127.") || address.startsWith("169.254.");
  return (
    address === "::1" ||
    /^fe[89ab][0-9a-f]:/.test(address) ||
    /^::ffff:(7f[0-9a-f]{2}|a9fe):/.test(address)
  );
}

/**
 * The IP addresses a machine lists that another machine could reach it on, IPv4 first, each
 * once, with IPv6 addresses in canonical form and without a zone such as %eth0.
 */
export function machineAddresses(listed: readonly unknown[]): string[] {
  const kept: { address: string; family: number }[] = [];
  for (const value of listed) {
    if (typeof value !== "string") continue;
    const written = value.trim().replace(/%.*$/, "");
    const family = isIP(written);
    if (family === 0) continue;
    const address = family === 6 ? canonicalIpv6(written) : written;
    if (localOnly(address, family)) continue;
    if (kept.some((each) => each.address === address)) continue;
    kept.push({ address, family });
  }
  return [
    ...kept.filter((each) => each.family === 4),
    ...kept.filter((each) => each.family === 6),
  ].map((each) => each.address);
}

function osRelease(contents: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of contents.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] === undefined) continue;
    fields[match[1]] = (match[2] ?? "").replace(/^["']|["']$/g, "");
  }
  return fields;
}

function windowsOs(raw: Record<string, unknown>): WorkerFacts["os"] {
  const version = /\d+\.\d+\.\d+(?:\.\d+)?/.exec(text(raw.windows) ?? "")?.[0] ?? null;
  const build = Number(version?.split(".")[2] ?? Number.NaN);
  // Windows 11 still calls itself 10.0; only its build number tells it apart.
  const name = Number.isFinite(build) ? (build >= 22000 ? "Windows 11" : "Windows 10") : "Windows";
  return { name, version };
}

function osOf(raw: Record<string, unknown>): WorkerFacts["os"] {
  const system = text(raw.system);
  if (system === null) return { name: null, version: null };
  if (system === "Darwin") return { name: "macOS", version: text(raw.mac) };
  // A Python from Git Bash, MSYS2, or Cygwin names the Windows layer it runs under.
  if (system === "Windows" || /^(MSYS|MINGW|CYGWIN)/i.test(system)) return windowsOs(raw);
  if (system === "Linux") {
    const release = text(raw.linux);
    if (release === null) return { name: "Linux", version: text(raw.release) };
    const fields = osRelease(release);
    return {
      name: text(fields.NAME) ?? "Linux",
      version: text(fields.VERSION_ID) ?? null,
    };
  }
  return { name: system, version: text(raw.release) };
}

function archOf(machine: unknown): string | null {
  const name = text(machine)?.toLowerCase() ?? null;
  if (name === "amd64" || name === "x64") return "x86_64";
  if (name === "aarch64") return "arm64";
  return name;
}

/**
 * The machine facts in the `FACTS` line that the deploy and usage read scripts print, or
 * undefined when the output has no readable one.
 */
export function parseFacts(output: string, at: string): WorkerFacts | undefined {
  const line = /^\s*FACTS (.+)$/m.exec(output)?.[1];
  if (line === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const fields = raw as Record<string, unknown>;
  const reported =
    typeof fields.tools === "object" && fields.tools !== null
      ? (fields.tools as Record<string, unknown>)
      : {};
  const tools: Partial<Record<ToolName, ToolFact>> = {};
  for (const name of Object.keys(TOOLS) as ToolName[]) {
    const value = reported[name];
    if (value === null) tools[name] = { present: false };
    else if (typeof value === "string") tools[name] = { present: true, version: versionIn(value) };
  }
  return {
    at,
    os: osOf(fields),
    arch: archOf(fields.machine),
    tools,
    resources: resourcesOf(fields.resources),
    ...(Array.isArray(fields.addresses) ? { addresses: machineAddresses(fields.addresses) } : {}),
  };
}

const NOT_REPORTED = "not reported";

/** A worker's facts and labels as the factory's agents read them, with every gap named. */
export function factsSummary(
  environmentId: string,
  name: string,
  facts: WorkerFacts | null,
  labels: readonly string[],
): Record<string, unknown> {
  const os = [facts?.os.name ?? null, facts?.os.version ?? null]
    .filter((part) => part !== null)
    .join(" ");
  const state = (fact: ToolFact | undefined): string =>
    fact === undefined
      ? NOT_REPORTED
      : !fact.present
        ? "absent"
        : (fact.version ?? "present, version unknown");
  return {
    environment_id: environmentId,
    name,
    os: os === "" ? NOT_REPORTED : os,
    arch: facts?.arch ?? NOT_REPORTED,
    tools:
      facts === null
        ? NOT_REPORTED
        : Object.fromEntries(
            (Object.keys(TOOLS) as ToolName[]).map((tool) => [
              TOOLS[tool],
              state(facts.tools[tool]),
            ]),
          ),
    labels: [...labels],
    reported_at: facts?.at ?? null,
  };
}

/** The CPU, memory, and disk use in one report; a null reading is one the worker could not take. */
interface ResourceFacts {
  cpu: {
    load: { oneMinute: number; fiveMinutes: number; fifteenMinutes: number };
    cores: number | null;
  } | null;
  memory: { totalBytes: number; availableBytes: number } | null;
  /** The disk that holds the worker's home folder, where its project clones live. */
  disk: { totalBytes: number; freeBytes: number } | null;
  /**
   * The percent of the last minute in which all non-idle tasks were stalled on IO at the same
   * time, null where the machine has no Linux pressure stall information. Absent from facts whose
   * report has no IO pressure field.
   */
  ioPressure?: number | null;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function cpuOf(load: unknown, cores: unknown): ResourceFacts["cpu"] {
  if (!Array.isArray(load) || load.length !== 3) return null;
  const [one, five, fifteen] = load.map(count);
  if (one === undefined || five === undefined || fifteen === undefined) return null;
  const cpus = count(cores);
  return {
    load: { oneMinute: one, fiveMinutes: five, fifteenMinutes: fifteen },
    cores: cpus !== undefined && Number.isInteger(cpus) && cpus > 0 ? cpus : null,
  };
}

function percentOf(value: unknown): number | null {
  const share = count(value);
  return share === undefined || share > 100 ? null : share;
}

/** A total and the part of it still free, or null when they do not fit together. */
function space(value: unknown, part: string): { total: number; free: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const fields = value as Record<string, unknown>;
  const total = count(fields.total);
  const free = count(fields[part]);
  return total === undefined || free === undefined || total === 0 || free > total
    ? null
    : { total, free };
}

function resourcesOf(value: unknown): ResourceFacts {
  const fields =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const memory = space(fields.memory, "available");
  const disk = space(fields.disk, "free");
  return {
    cpu: cpuOf(fields.load, fields.cpus),
    memory: memory === null ? null : { totalBytes: memory.total, availableBytes: memory.free },
    disk: disk === null ? null : { totalBytes: disk.total, freeBytes: disk.free },
    ioPressure: percentOf(fields.io_pressure),
  };
}

/** Reports older than this count as unavailable: the worker has missed two 30-minute reads. */
export const RESOURCES_STALE_MS = 90 * 60 * 1000;

/** Why a reading is unavailable: the worker is offline, never reported it, stopped reporting, or could not read it. */
type Unavailable = "offline" | "never" | "stale" | "failed";

export type Reading<T> =
  | { available: true; at: string; value: T }
  | { available: false; reason: Unavailable; lastReportAt: string | null };

interface CpuReading {
  load: { oneMinute: number; fiveMinutes: number; fifteenMinutes: number };
  cores: number | null;
}

interface MemoryReading {
  usedPercent: number;
  totalBytes: number;
  availableBytes: number;
}

interface DiskReading {
  usedPercent: number;
  totalBytes: number;
  freeBytes: number;
}

export interface ResourceReadings {
  cpu: Reading<CpuReading>;
  memory: Reading<MemoryReading>;
  disk: Reading<DiskReading>;
  /** The percent of the last minute in which all non-idle tasks were stalled on IO at the same time. */
  ioPressure: Reading<number>;
}

/** The share of `total` not `free`, in percent to one decimal; 0 for a total of nothing. */
export function usedPercent(free: number, total: number): number {
  return total <= 0 ? 0 : Math.round(((total - free) / total) * 1000) / 10;
}

/**
 * A worker's CPU, memory, and disk use as the owner may rely on it: a value only from a fresh
 * report while the worker is online, and otherwise why there is none.
 */
export function resourceReadings(
  facts: WorkerFacts | null,
  now: number,
  options: { offline?: boolean } = {},
): ResourceReadings {
  const at = facts?.resources === undefined ? null : facts.at;
  const reason: Unavailable | undefined =
    options.offline === true
      ? "offline"
      : at === null
        ? "never"
        : now - Date.parse(at) > RESOURCES_STALE_MS
          ? "stale"
          : undefined;
  const reading = <T>(value: T | null): Reading<T> =>
    reason !== undefined || at === null
      ? { available: false, reason: reason ?? "never", lastReportAt: at }
      : value === null
        ? { available: false, reason: "failed", lastReportAt: at }
        : { available: true, at, value };
  const resources = facts?.resources;
  const memory = resources?.memory ?? null;
  const disk = resources?.disk ?? null;
  return {
    cpu: reading(resources?.cpu ?? null),
    memory: reading(
      memory === null
        ? null
        : { ...memory, usedPercent: usedPercent(memory.availableBytes, memory.totalBytes) },
    ),
    disk: reading(
      disk === null ? null : { ...disk, usedPercent: usedPercent(disk.freeBytes, disk.totalBytes) },
    ),
    ioPressure: reading(resources?.ioPressure ?? null),
  };
}

/** Bytes in GiB to one decimal, such as "12.5 GiB". */
export function gibText(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function cpuText(cpu: CpuReading): string {
  const { load } = cpu;
  const cores =
    cpu.cores === null ? "" : ` on ${String(cpu.cores)} ${cpu.cores === 1 ? "core" : "cores"}`;
  return `${load.oneMinute.toFixed(2)} (1 min), ${load.fiveMinutes.toFixed(2)} (5 min), ${load.fifteenMinutes.toFixed(2)} (15 min)${cores}`;
}

function memoryText(memory: MemoryReading): string {
  return `${String(memory.usedPercent)}% used, ${gibText(memory.availableBytes)} available of ${gibText(memory.totalBytes)}`;
}

function diskText(disk: DiskReading): string {
  return `${String(disk.usedPercent)}% used, ${gibText(disk.freeBytes)} free of ${gibText(disk.totalBytes)}`;
}

/** Why a reading is unavailable, with `time` writing the last report's time. */
export function unavailableText(
  reason: Unavailable,
  lastReportAt: string | null,
  time: (iso: string) => string = (iso) => iso,
): string {
  if (reason === "offline") return "the worker is offline";
  if (reason === "never" || lastReportAt === null) return "not reported yet";
  if (reason === "stale") return `no report since ${time(lastReportAt)}`;
  return `the worker could not read it in its report at ${time(lastReportAt)}`;
}

/** The worker's load average, memory, and disk use for a chat, each with when it was reported. */
export function resourcesText(readings: ResourceReadings): string {
  const part = <T>(name: string, reading: Reading<T>, text: (value: T) => string): string =>
    reading.available
      ? `${name} ${text(reading.value)} (reported ${reading.at})`
      : `${name} unavailable (${unavailableText(reading.reason, reading.lastReportAt)})`;
  return [
    part("load average", readings.cpu, cpuText),
    part("memory", readings.memory, memoryText),
    part("disk", readings.disk, diskText),
  ].join("; ");
}
