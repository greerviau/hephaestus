import { parseCron } from "../web/schedule-time.js";

/** Whether a finding waits on Triage for the owner, or is admitted when it is filed. */
export type AuditAdmission = "triage" | "auto";

export const AUDIT_ADMISSIONS: readonly AuditAdmission[] = ["triage", "auto"];

/**
 * One audit of a project, as an entry of `projects.<repo>.audits` holds it: a recurring,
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
  /** A cron expression read on the Hephaestus host's clock, such as `0 3 * * 1`. */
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
export const ONLY_DOTS = /^\.+$/;

/** An audit with its defaults filled in. */
export function auditSettings(audit: AuditConfig): AuditSettings {
  return { ...AUDIT_DEFAULTS, ...audit };
}

/** The project's audits with their defaults filled in, in config order. */
export function projectAudits(project: { audits?: AuditConfig[] } | undefined): AuditSettings[] {
  return (project?.audits ?? []).map(auditSettings);
}

/** Audit names compare in any case, so two audits of a project cannot differ only in case. */
export function sameAuditName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** What is wrong with `value` as the audit list at `path`; empty when nothing is. */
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
    const { name } = audit;
    if (
      typeof name !== "string" ||
      name.trim() === "" ||
      ONLY_DOTS.test(name) ||
      name !== name.trim() ||
      name.length > MAX_AUDIT_NAME
    ) {
      problems.push(
        `${at}.name must be text of 1 to ${String(MAX_AUDIT_NAME)} characters, not only dots, with no space at either end`,
      );
    } else if (names.some((other) => sameAuditName(other, name))) {
      problems.push(`${at}.name ${name} is the name of another audit of the project`);
    } else {
      names.push(name);
    }
    for (const key of ["goal", "evidence"] as const) {
      const text = audit[key];
      if (typeof text !== "string" || text.trim() === "" || text.length > MAX_AUDIT_TEXT) {
        problems.push(`${at}.${key} must be text of 1 to ${String(MAX_AUDIT_TEXT)} characters`);
      }
    }
    if (audit.enabled !== undefined && typeof audit.enabled !== "boolean") {
      problems.push(`${at}.enabled must be true or false`);
    }
    if (
      audit.schedule !== undefined &&
      (typeof audit.schedule !== "string" || parseCron(audit.schedule) === undefined)
    ) {
      problems.push(`${at}.schedule must be a cron expression, such as 0 3 * * 1`);
    }
    const cap = audit.maxIssues;
    if (
      cap !== undefined &&
      (!Number.isInteger(cap) || (cap as number) < 1 || (cap as number) > MAX_AUDIT_ISSUES)
    ) {
      problems.push(`${at}.maxIssues must be a whole number from 1 to ${String(MAX_AUDIT_ISSUES)}`);
    }
    if (
      audit.admission !== undefined &&
      !AUDIT_ADMISSIONS.includes(audit.admission as AuditAdmission)
    ) {
      problems.push(`${at}.admission must be one of ${AUDIT_ADMISSIONS.join(", ")}`);
    }
  });
  return problems;
}

/** Starting text for a new audit, copied into it and never linked back. */
export interface AuditPreset {
  id: string;
  /** How the preset picker names it. */
  label: string;
  name: string;
  goal: string;
  evidence: string;
}

export const AUDIT_PRESETS: readonly AuditPreset[] = [
  {
    id: "design-drift",
    label: "Design drift",
    name: "Design drift",
    goal: `Find design drift: problems that no single pull request shows, because they built up across many of them. Look for:

- One concept, such as a key format, a query, a client, or a parser, written out in several modules instead of owned by one.
- A convention every caller must repeat by hand, such as the same check or cleanup around each call, which one owner could do once.
- Two modules that do the same job in different ways, or a module that no longer owns what its docs say it owns.
- Docs that no longer match the code.

Read the project's README and docs first, with any rules they give for how the code is organized.`,
    evidence: `Name each file and function involved, and every place the pattern occurs, found by searching the code for it. Quote the lines that show the drift from the default branch, and say what the drift costs.`,
  },
  { id: "blank", label: "Blank", name: "", goal: "", evidence: "" },
];
