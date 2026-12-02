/** The toolchains every worker reports, with the names the Workers page shows. */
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
  return { at, os: osOf(fields), arch: archOf(fields.machine), tools };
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
