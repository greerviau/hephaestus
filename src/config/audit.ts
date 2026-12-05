import { parseCron } from "../web/schedule-time.js";

/** Whether a finding waits on Triage for the owner, or is admitted when it is filed. */
export type AuditAdmission = "triage" | "auto";

export const AUDIT_ADMISSIONS: readonly AuditAdmission[] = ["triage", "auto"];

/**
 * One audit of a project, as an entry of projects.<repo>.audits holds it: a recurring,
 * read-only check of the project's default branch against the owner's goal, whose findings must
 * meet its evidence bar.
 */
export interface AuditConfig {
  /** Unique in the project, in any case. */
  name: string;
  /** What the auditor looks for. */
  goal: string;
  /** What each finding must show before it is filed. */
  evidence: string;
  /** A cron expression read on the Hephaestus host's clock, such as 0 3 * * 1. */
  schedule?: string;
  /** The most issues one run files. */
  maxIssues?: number;
  admission?: AuditAdmission;
  /** Absent or false keeps the audit off. */
  enabled?: boolean;
}

export type AuditSettings = Required<AuditConfig>;

/** The settings an audit that leaves them out runs with. */
export const AUDIT_DEFAULTS = {
  schedule: "0 3 * * 1",
  maxIssues: 3,
  admission: "triage",
  enabled: false,
} as const satisfies Omit<AuditSettings, "name" | "goal" | "evidence">;

/** The highest cap on issues per run the config accepts. */
export const MAX_AUDIT_ISSUES = 20;

/** The longest audit name the config accepts. */
export const MAX_AUDIT_NAME = 60;

/** The longest goal or evidence bar the config accepts. */
export const MAX_AUDIT_TEXT = 4000;

const KEYS = new Set(["name", "goal", "evidence", ...Object.keys(AUDIT_DEFAULTS)]);

/** A name of only dots would make the audit's page path resolve to another page. */
const ONLY_DOTS = /^\.+$/;

/** An audit with its defaults filled in. */
export function auditSettings(audit: AuditConfig): AuditSettings {
  return { ...AUDIT_DEFAULTS, ...audit };
}

/** The project's audits with their defaults filled in, in config order. */
export function projectAudits(project: { audits?: AuditConfig[] } | undefined): AuditSettings[] {
  return (project?.audits ?? []).map(auditSettings);
}

/** Audit names compare in any case, so two audits of a project cannot differ only in case. */
function sameAuditName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A setting of one audit that its checks refuse, or a name another audit of the project has. */
export type AuditFault =
  "name" | "duplicate" | "goal" | "evidence" | "enabled" | "schedule" | "maxIssues" | "admission";

/**
 * The checks of one audit's settings, which config validation and the audit form both read.
 * Others are the names of the project's other audits.
 */
export function auditFaults(
  audit: Record<string, unknown>,
  others: readonly string[],
): AuditFault[] {
  const faults: AuditFault[] = [];
  const { name } = audit;
  if (
    typeof name !== "string" ||
    name.trim() === "" ||
    ONLY_DOTS.test(name) ||
    name !== name.trim() ||
    name.length > MAX_AUDIT_NAME
  ) {
    faults.push("name");
  } else if (others.some((other) => sameAuditName(other, name))) {
    faults.push("duplicate");
  }
  for (const key of ["goal", "evidence"] as const) {
    const text = audit[key];
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_AUDIT_TEXT) {
      faults.push(key);
    }
  }
  if (audit.enabled !== undefined && typeof audit.enabled !== "boolean") faults.push("enabled");
  if (
    audit.schedule !== undefined &&
    (typeof audit.schedule !== "string" || parseCron(audit.schedule) === undefined)
  ) {
    faults.push("schedule");
  }
  const cap = audit.maxIssues;
  if (
    cap !== undefined &&
    (!Number.isInteger(cap) || (cap as number) < 1 || (cap as number) > MAX_AUDIT_ISSUES)
  ) {
    faults.push("maxIssues");
  }
  if (
    audit.admission !== undefined &&
    !AUDIT_ADMISSIONS.includes(audit.admission as AuditAdmission)
  ) {
    faults.push("admission");
  }
  return faults;
}

/** How config validation words each fault, after the audit's path. */
const FAULT_PROBLEMS: Record<AuditFault, (audit: Record<string, unknown>) => string> = {
  name: () =>
    `name must be text of 1 to ${String(MAX_AUDIT_NAME)} characters, not only dots, with no space at either end`,
  duplicate: (audit) => `name ${String(audit.name)} is the name of another audit of the project`,
  goal: () => `goal must be text of 1 to ${String(MAX_AUDIT_TEXT)} characters`,
  evidence: () => `evidence must be text of 1 to ${String(MAX_AUDIT_TEXT)} characters`,
  enabled: () => "enabled must be true or false",
  schedule: () => "schedule must be a cron expression, such as 0 3 * * 1",
  maxIssues: () => `maxIssues must be a whole number from 1 to ${String(MAX_AUDIT_ISSUES)}`,
  admission: () => `admission must be one of ${AUDIT_ADMISSIONS.join(", ")}`,
};

/** What is wrong with the audit list at a config path; empty when nothing is. */
export function auditsProblems(path: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [`${path} must be a list`];
  const problems: string[] = [];
  const names: string[] = [];
  value.forEach((entry: unknown, index) => {
    const at = `${path}[${String(index)}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${at} must be an object`);
      return;
    }
    const audit = entry as Record<string, unknown>;
    for (const key of Object.keys(audit)) {
      if (!KEYS.has(key)) problems.push(`${at}.${key} is not an audit setting`);
    }
    const faults = auditFaults(audit, names);
    if (!faults.includes("name") && !faults.includes("duplicate")) names.push(audit.name as string);
    for (const fault of faults) problems.push(`${at}.${FAULT_PROBLEMS[fault](audit)}`);
  });
  return problems;
}

/** Starting text for a new audit, copied into it and never linked back. */
export interface AuditPreset {
  id: string;
  /** How the preset picker names it. */
  label: string;
  /** The line under the label in the preset picker. */
  summary: string;
  name: string;
  goal: string;
  evidence: string;
}

export const AUDIT_PRESETS: readonly AuditPreset[] = [
  {
    id: "design-drift",
    label: "Design drift",
    summary: "One concept written out in several modules, and docs that no longer match the code.",
    name: "Design drift",
    goal: `Find design drift: problems that no single pull request shows, because they built up across many of them. Look for:

- One concept, such as a key format, a query, a client, or a parser, written out in several modules instead of owned by one.
- A convention every caller must repeat by hand, such as the same check or cleanup around each call, which one owner could do once.
- Two modules that do the same job in different ways, or a module that no longer owns what its docs say it owns.
- Docs that no longer match the code.

Read the project's README and docs first, with any rules they give for how the code is organized.`,
    evidence: `Name each file and function involved, and every place the pattern occurs, found by searching the code for it. Quote the lines that show the drift from the default branch, and say what the drift costs.`,
  },
  {
    id: "test-cleanup",
    label: "Test cleanup",
    summary: "Tests that cost upkeep and guard no behavior.",
    name: "Test cleanup",
    goal: `Find tests that cost upkeep and guard no behavior. Look for:

- Tautological tests: a test whose expected value comes from the code under test or copies its logic, or that asserts only what its own setup put there.
- Tests that cannot fail: a test that still passes when the behavior it names breaks, such as one whose assertions never reach that behavior, or one that checks only a mock, a getter, or plain wiring.
- Tests that break on a refactor that keeps behavior: a test that checks how the code works, such as which helper it calls or in what order, instead of what it does.
- Duplicate tests of one behavior: tests that fail together for the same broken behavior and for nothing else.
- Skipped or disabled tests left in, and tests commented out.
- Dead test helpers and fixtures that no test uses.
- Tests that pin incidental output and guard no behavior, such as a check that a string is absent from a page, which proves one change at merge and nothing after it, or a match of a whole page or message when only one part of it matters.

Read the project's README and docs first, with any rules they give for how tests are written.`,
    evidence: `Quote each test by its file and name, and name the behavior it claims to guard. Then show either the other test that covers that behavior, quoted by its file and name, or why the test guards no behavior, from the lines of the test and of the code it calls. Propose deleting or merging a test only on that evidence. A test that is the only guard of a behavior is not a candidate for deletion, however it is written: propose rewriting it instead.`,
  },
  {
    id: "module-deepening",
    label: "Module deepening",
    summary: "Places where callers must know too much, found from the files that change most.",
    name: "Module deepening",
    goal: `Find modules to deepen: places where callers must know too much, because what one module could hide is spread out or repeated. Look for:

- One concept spread over many small modules, each too shallow to hide anything.
- Pass-through wrappers that only rename or forward a call.
- A fact every caller repeats, such as a key format, an order of calls, or a check, which one module could own.
- Files that change together but live apart, so one change touches several places.

Start from get_change_hotspots, which gives each file's churn and the file pairs that change together most often, then read the code behind them.

Apply the deletion test to each candidate: imagine inlining the module into its callers, or merging the files that change together. Keep the candidate only when the deeper module reduces what its callers must know. Drop moves, renames, and style cleanups: they change where code lives, not what callers must know.`,
    evidence: `Give the churn or co-change from get_change_hotspots that shows the friction: the files, and how many of the recent commits changed them or changed them together. Name each caller that repeats the fact, with the lines it repeats, quoted from the default branch, and say what the callers would no longer need to know after the change.`,
  },
  {
    id: "dependency-check",
    label: "Dependency check",
    summary: "Dependencies that cost more than they give.",
    name: "Dependency check",
    goal: `Find dependencies that cost more than they give. Look for:

- Packages the manifest declares that no code imports.
- Two packages that do the same job, such as two HTTP clients or two date libraries.
- A package used for a few lines the code could own.
- A runtime package declared as a dev dependency, or the reverse.
- A lockfile that holds several versions of one package.

Leave version bumps and known vulnerabilities out: Dependabot already covers them on GitHub, and they need registry and advisory data this audit cannot read.

Read the project's README and docs first, with any rules they give for adding dependencies.`,
    evidence: `Name the manifest line that declares each package, quoted with its file. Show the search for its imports: what you searched for, and either that it found none, or every place each overlapping package is used. For a package to replace, quote every line that uses it, so the finding shows how much code would take its place.`,
  },
  {
    id: "dead-code",
    label: "Dead code",
    summary: "Exports, functions, branches, and files nothing runs.",
    name: "Dead code",
    goal: `Find code nothing runs. Look for:

- Exports no other file imports.
- Functions with no callers.
- Branches behind flags or settings that can no longer be set.
- Commented-out blocks.
- Files nothing loads.

Read the project's README and docs first, with how the project starts and what it loads by name.`,
    evidence: `Show the search for every reference to the code, by its name and by any text that could load it, finding none outside its own definition and its own tests. Before calling the code dead, check the entry points, such as the manifest's scripts and the files it names as the program's start, the config, and anything loaded by name, such as routes, plugins, or tools, and say what each check found. Quote the code from the default branch.`,
  },
  {
    id: "blank",
    label: "Blank",
    summary: "Write the goal and evidence bar yourself.",
    name: "",
    goal: "",
    evidence: "",
  },
];
