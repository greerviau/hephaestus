import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { repoKey, sameRepo, type FactoryConfig } from "../config/document.js";
import { projectAudits, type AuditSettings } from "../config/audit.js";
import { HermesTimeoutError, type HermesRun } from "../hermes/cli.js";
import { type Database, transaction } from "../store.js";
import { nextRun, parseCron } from "../web/schedule-time.js";
import { titleKey, type Intake } from "./intake.js";
import { hostTimeZone } from "./reports.js";
import { HOTSPOT_COMMITS } from "./hotspots.js";
import type { FactoryPause } from "./pause.js";
import type { FactoryProjects } from "./projects.js";
import { CI_TIMING_COMMITS } from "./pr-tools.js";
import { tool } from "./tool.js";

/** The most tool calls the MCP server answers in one audit run. */
export const AUDIT_CALL_LIMIT = 80;

/** How long an audit run may take before Hephaestus stops it. */
export const AUDIT_TIMEOUT_MS = 20 * 60_000;

const MAX_REASON = 300;

/** A finding's body must hold this heading, with at least one list item under it. */
const CRITERIA =
  /^#{1,6}[ \t]+acceptance criteria[ \t]*:?[ \t]*\r?$\n(?:[ \t]*\r?\n)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/im;

/** A finding's body must hold this heading, with text under it before the next heading. */
const EVIDENCE = /^#{1,6}[ \t]+evidence[ \t]*:?[ \t]*\r?$\n(?:[ \t]*\r?\n)*[ \t]*(?!#)\S/im;

/** A skipped run did not start, since the audit's earlier findings filled its cap. */
type AuditOutcome = "finished" | "failed" | "skipped";

export interface AuditRun {
  id: number;
  repo: string;
  /** The audit's name when the run started. */
  audit: string;
  /**
   * The most issues the run may file: the audit's cap when it started, less its findings the
   * owner had not handled.
   */
  maxIssues: number;
  calls: number;
  /** The numbers of the issues the run filed, in the order it filed them. */
  filed: number[];
  /** Titles whose filing lost its reply, which may have created an issue, so each holds a slot. */
  held: string[];
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outcome: AuditOutcome | null;
  /** Why the run failed or was skipped. */
  error: string | null;
  /** The auditor's summary of the run; null while it has given none, and on a run that ended without one. */
  summary: string | null;
}

interface RunRow {
  id: number;
  repo: string;
  audit: string;
  max_issues: number;
  calls: number;
  filed: string;
  held: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  outcome: AuditOutcome | null;
  error: string | null;
  summary: string | null;
}

const RUN_COLUMNS =
  "id, repo, audit, max_issues, calls, filed, held, started_at, ended_at, duration_ms, outcome, error, summary";

function toRun(row: RunRow): AuditRun {
  return {
    id: row.id,
    repo: row.repo,
    audit: row.audit,
    maxIssues: row.max_issues,
    calls: row.calls,
    filed: JSON.parse(row.filed) as number[],
    held: JSON.parse(row.held) as string[],
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    error: row.error,
    summary: row.summary,
  };
}

/** How many of an audit's runs its page lists, newest first. */
export const RECENT_AUDIT_RUNS = 5;

/** The tool the auditor ends each run with, which Hephaestus answers past the call limit too. */
const SUMMARY_TOOL = "submit_summary";

/** The arguments of file_finding. */
const FINDING = {
  title: z.string().trim().min(1).max(200).describe("a short title that says what is wrong"),
  body: z
    .string()
    .trim()
    .min(1)
    .max(30_000)
    .describe(
      "Markdown with a ## Problem section, an ## Evidence section that meets the audit's evidence bar, a ## Proposed approach section, and a ## Acceptance criteria section that lists each check",
    ),
};

type FindingInput = z.infer<z.ZodObject<typeof FINDING>>;

/** The arguments of submit_summary. */
const SUMMARY = {
  summary: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "what you read, why you filed what you filed or why you filed nothing, and whether the goal could be judged by reading the code",
    ),
};

/** The audits' runs, kept in the database so the MCP server and the scheduler share them. */
export class AuditRuns {
  private readonly db: Database;
  private readonly now: () => Date;
  /** Filings one at a time, so two calls at once cannot both pass the run's cap. */
  private filing: Promise<unknown> = Promise.resolve();

  constructor(options: { db: Database; now?: () => Date }) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  /** Runs are one at a time, so a run still open belongs to a Hephaestus that stopped during it. */
  open(repo: string, audit: string, maxIssues: number): number {
    return transaction(this.db, () => {
      this.recover();
      return this.db
        .prepare("INSERT INTO audit_runs (repo, audit, max_issues, started_at) VALUES (?, ?, ?, ?)")
        .run(repo, audit, maxIssues, this.now().toISOString()).lastInsertRowid;
    });
  }

  /** Records a run that did not start, with the reason. */
  skip(repo: string, audit: string, reason: string): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO audit_runs (repo, audit, max_issues, started_at, ended_at, duration_ms, outcome, error)
         VALUES (?, ?, 0, ?, ?, 0, 'skipped', ?)`,
      )
      .run(repo, audit, at, at, reason);
  }

  /** Ends every open run as failed: at startup, each belongs to a Hephaestus that stopped. */
  recover(): void {
    for (const open of this.openRuns()) {
      this.end(open, "failed", "Hephaestus stopped during the run.");
    }
  }

  /** Ends a run with its outcome, and the reason when it failed. */
  close(id: number, outcome: AuditOutcome, error?: string): void {
    const run = this.run(id);
    if (run === undefined || run.endedAt !== null) return;
    this.end(run, outcome, error ?? null);
  }

  run(id: number): AuditRun | undefined {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS} FROM audit_runs WHERE id = ?`).get(id) as
      RunRow | undefined;
    return row === undefined ? undefined : toRun(row);
  }

  /**
   * The latest ended run of each named audit of the project, by audit name. Each name reads one
   * index entry, so the read stays the same size however many runs the audits have had.
   */
  latest(repo: string, audits: readonly string[]): Map<string, AuditRun> {
    if (audits.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM audit_runs WHERE id IN (
           SELECT (SELECT r.id FROM audit_runs r
                   WHERE r.repo = ? AND r.audit = n.value AND r.ended_at IS NOT NULL
                   ORDER BY r.id DESC LIMIT 1)
           FROM json_each(?) n)`,
      )
      .all(repo, JSON.stringify(audits)) as RunRow[];
    return new Map(rows.map((row) => [row.audit, toRun(row)]));
  }

  /** The audit's last ended runs, newest first, read from one index range. */
  recent(repo: string, audit: string, limit = RECENT_AUDIT_RUNS): AuditRun[] {
    return (
      this.db
        .prepare(
          `SELECT ${RUN_COLUMNS} FROM audit_runs
           WHERE repo = ? AND audit = ? AND ended_at IS NOT NULL ORDER BY id DESC LIMIT ?`,
        )
        .all(repo, audit, limit) as RunRow[]
    ).map(toRun);
  }

  /** The audit the project has a run open for, if any. */
  running(repo: string): string | undefined {
    const row = this.db
      .prepare("SELECT audit FROM audit_runs WHERE ended_at IS NULL AND repo = ?")
      .get(repo) as { audit: string } | undefined;
    return row?.audit;
  }

  /** Called before anything checks a call, so a call refused for its arguments counts too. */
  charge(): void {
    this.db.prepare("UPDATE audit_runs SET calls = calls + 1 WHERE ended_at IS NULL").run();
  }

  /**
   * The auditor reads only within its open run, so a call that names no project gets the run's.
   * The summary is answered past the call limit, since a run cut off there most needs one.
   */
  scope<T extends Record<string, unknown>>(args: T, tool: string): T {
    const run = this.current();
    if (run.calls > AUDIT_CALL_LIMIT && tool !== SUMMARY_TOOL) {
      throw new Error(
        `This run has reached its limit of ${String(AUDIT_CALL_LIMIT)} tool calls. Submit your summary with ${SUMMARY_TOOL} and stop.`,
      );
    }
    const repo = args.repo;
    if (repo !== undefined && (typeof repo !== "string" || !sameRepo(repo, run.repo))) {
      throw new Error(`This run is only about ${run.repo}; no other project can be read.`);
    }
    return { ...args, repo: run.repo };
  }

  /** The open run's project. */
  project(): string {
    return this.current().repo;
  }

  /** A filing whose reply was lost holds its slot of the cap, since GitHub may have created it. */
  file(
    input: FindingInput,
    intake: Pick<Intake, "fileFinding" | "pendingFiling">,
  ): Promise<Record<string, unknown>> {
    const next = this.filing.then(async () => {
      const run = this.current();
      // A retry takes back its held slot, under the held spelling the pending filing was kept by.
      const key = titleKey(input.title);
      const title = run.held.find((each) => titleKey(each) === key) ?? input.title;
      const others = run.held.filter((each) => each !== title);
      if (run.filed.length + others.length >= run.maxIssues) {
        throw new Error(
          `This run has filed its limit of ${String(run.maxIssues)} issues, so nothing was filed. Stop now.`,
        );
      }
      if (!EVIDENCE.test(input.body)) {
        throw new Error(
          "The body needs an ## Evidence section that meets the audit's evidence bar, so nothing was filed.",
        );
      }
      if (!CRITERIA.test(input.body)) {
        throw new Error(
          "The body needs a ## Acceptance criteria section that lists each check, so nothing was filed.",
        );
      }
      let issue;
      try {
        issue = await intake.fileFinding(
          run.repo,
          run.audit,
          title,
          input.body,
          run.held.includes(title),
        );
      } catch (error) {
        if (intake.pendingFiling(run.repo, title) && !run.held.includes(title)) {
          this.db
            .prepare("UPDATE audit_runs SET held = ? WHERE id = ?")
            .run(JSON.stringify([...run.held, title]), run.id);
        }
        throw error;
      }
      const filed = run.filed.includes(issue.number) ? run.filed : [...run.filed, issue.number];
      const held = others;
      this.db
        .prepare("UPDATE audit_runs SET filed = ?, held = ? WHERE id = ?")
        .run(JSON.stringify(filed), JSON.stringify(held), run.id);
      return {
        filed: true,
        issue: issue.number,
        url: `https://github.com/${issue.repo}/issues/${String(issue.number)}`,
        remaining: Math.max(0, run.maxIssues - filed.length - held.length),
      };
    });
    this.filing = next.catch(() => undefined);
    return next;
  }

  /** A later call replaces the summary, so the auditor can correct one it sent before its last call. */
  summarize(summary: string): Record<string, unknown> {
    const run = this.current();
    this.db.prepare("UPDATE audit_runs SET summary = ? WHERE id = ?").run(summary, run.id);
    return { stored: true };
  }

  private current(): AuditRun {
    const run = this.openRuns()[0];
    if (run === undefined) throw new Error("No audit run is open, so Hephaestus answers no call.");
    return run;
  }

  private openRuns(): AuditRun[] {
    return (
      this.db
        .prepare(`SELECT ${RUN_COLUMNS} FROM audit_runs WHERE ended_at IS NULL ORDER BY id DESC`)
        .all() as RunRow[]
    ).map(toRun);
  }

  private end(run: AuditRun, outcome: AuditOutcome, error: string | null): void {
    const ended = this.now();
    this.db
      .prepare(
        "UPDATE audit_runs SET ended_at = ?, duration_ms = ?, outcome = ?, error = ? WHERE id = ?",
      )
      .run(
        ended.toISOString(),
        Math.max(0, ended.getTime() - Date.parse(run.startedAt)),
        outcome,
        error,
        run.id,
      );
  }
}

interface AuditsOptions {
  db: Database;
  runs: AuditRuns;
  /** Counts each audit's findings the owner has not handled, which cut its runs' cap. */
  intake: Pick<Intake, "unhandledFindings">;
  /** The config in force: the deployed version. */
  config: () => FactoryConfig | undefined;
  /** The deployed config's projects, which a project's audit status is read from. */
  projects: FactoryProjects;
  /** Runs hermes against the factory root; undefined while it has no auditor profile. */
  hermes: () => HermesRun | undefined;
  /** The factory's and each project's pause, which skip the audits they hold. */
  pause?: Pick<FactoryPause, "pausedBecause">;
  /** The time zone schedules are read in; the Hephaestus host's by default. */
  timeZone?: () => string;
  now?: () => Date;
  /** How often the schedule rows follow the config while a run holds the pass; a minute by default. */
  syncEveryMs?: number;
}

/** Where one audit stands, for its project's pages. */
export interface AuditStatus {
  /** When the next run starts, as an ISO time; absent while the audit is off. */
  nextRunAt?: string;
  running: boolean;
  /** Whether the owner asked for a run now that has not started yet. */
  queued: boolean;
  last?: AuditRun;
}

/** What asking to run an audit now did: queued it, or nothing, and why. */
export type RunNow = "queued" | "already-queued" | "running" | "unknown";

interface ScheduleRow {
  repo: string;
  audit: string;
  schedule: string;
  next_run_at: string;
}

/** One audit as the config has it now. */
interface Configured {
  repo: string;
  audit: AuditSettings;
}

/** An audit whose turn has come, and whether its schedule is what made it due. */
interface Due extends Configured {
  scheduled: boolean;
}

interface RequestRow {
  repo: string;
  audit: string;
  requested_at: string;
}

const scheduleKey = (repo: string, audit: string): string => `${repoKey(repo)}\n${audit}`;

/** Runs the due audits one at a time across the factory, since each is a long Hermes session. */
export class Audits {
  private readonly now: () => Date;
  private readonly timeZone: () => string;

  constructor(private readonly options: AuditsOptions) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? hostTimeZone;
  }

  /** Ends the runs a stopped Hephaestus left open, so the server answers none of them. */
  recover(): void {
    this.options.runs.recover();
  }

  /**
   * Where each audit configured for repo stands, by audit name, with an entry for every one. An
   * entry has no next run while its audit is off or not yet scheduled on its current schedule,
   * and no last run until a run of it has ended.
   */
  status(repo: string): Map<string, AuditStatus> {
    const project = this.options.projects.project(repo);
    const rows = this.options.db
      .prepare(
        "SELECT repo, audit, schedule, next_run_at FROM audit_schedules WHERE repo = ? COLLATE NOCASE",
      )
      .all(repo) as ScheduleRow[];
    const audits = projectAudits(project);
    const latest = this.options.runs.latest(
      repo,
      audits.map((audit) => audit.name),
    );
    const running = this.options.runs.running(repo);
    const requested = new Set(
      (
        this.options.db
          .prepare("SELECT audit FROM audit_requests WHERE repo = ? COLLATE NOCASE")
          .all(repo) as { audit: string }[]
      ).map((row) => row.audit),
    );
    const statuses = new Map<string, AuditStatus>();
    for (const audit of audits) {
      const row = rows.find((each) => each.audit === audit.name);
      const last = latest.get(audit.name);
      statuses.set(audit.name, {
        ...(audit.enabled && row !== undefined && row.schedule === audit.schedule
          ? { nextRunAt: row.next_run_at }
          : {}),
        running: running === audit.name,
        queued: requested.has(audit.name),
        ...(last === undefined ? {} : { last }),
      });
    }
    return statuses;
  }

  /** The audit's last ended runs, newest first, for its page. */
  recent(repo: string, audit: string): AuditRun[] {
    return this.options.runs.recent(repo, audit);
  }

  /**
   * Queues one run of the audit, on or off, for the next free turn. The run leaves the audit's
   * schedule alone, and a run of it already queued or running makes this add nothing.
   */
  request(repo: string, name: string): RunNow {
    const found = this.configured().get(scheduleKey(repo, name));
    if (found === undefined) return "unknown";
    if (this.options.runs.running(found.repo) === name) return "running";
    const added = this.options.db
      .prepare(
        "INSERT INTO audit_requests (repo, audit, requested_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(found.repo, name, this.now().toISOString()).changes;
    return added === 0 ? "already-queued" : "queued";
  }

  /**
   * A scheduled run's next run, and a requested run's request, are cleared before it starts, so a
   * run a restart cuts off does not run again.
   */
  async tick(): Promise<void> {
    // Settings are read again before each launch, since a run is long and the owner may turn a
    // queued audit off, rename it, remove its project, or change its schedule or cap meanwhile.
    // Each audit runs at most once a pass, so audits that fall due during each other's runs
    // cannot keep a pass, and shutdown, waiting forever.
    const launched = new Set<string>();
    for (;;) {
      const due = this.nextDue(launched);
      if (due === undefined) return;
      const hermes = this.options.hermes();
      if (hermes === undefined) return;
      const { repo, audit, scheduled } = due;
      launched.add(scheduleKey(repo, audit.name));
      const paused = this.options.pause?.pausedBecause(repo);
      if (paused !== undefined) {
        // A paused audit's scheduled run is skipped, so resuming starts no backlog, while a Run
        // now request stays queued for the first pass after resume.
        if (scheduled) {
          this.options.runs.skip(repo, audit.name, paused);
          this.schedule(repo, audit.name, audit.schedule, this.now().getTime());
        }
        continue;
      }
      // A scheduled run answers a request too, so the audit does not run twice in a row.
      this.unrequest(repo, audit.name);
      if (scheduled) this.schedule(repo, audit.name, audit.schedule, this.now().getTime());
      await this.whileSyncing(this.run(repo, audit, hermes));
      // A run longer than the schedule's gap would otherwise leave the next one already due.
      if (scheduled) this.schedule(repo, audit.name, audit.schedule, this.now().getTime());
    }
  }

  /**
   * Brings the schedule rows in line with the deployed config, drops the requests of audits it no
   * longer has, and returns the audit that has waited longest of those due or requested, other
   * than those in skip, with its settings as deployed now.
   */
  private nextDue(skip: ReadonlySet<string>): Due | undefined {
    const now = this.now().getTime();
    const waiting: (Due & { since: string })[] = [];
    for (const { repo, audit, row } of this.sync()) {
      if (
        row !== undefined &&
        !skip.has(scheduleKey(repo, audit.name)) &&
        Date.parse(row.next_run_at) <= now
      ) {
        waiting.push({ repo, audit, scheduled: true, since: row.next_run_at });
      }
    }
    const configured = this.configured();
    const requests = this.options.db
      .prepare("SELECT repo, audit, requested_at FROM audit_requests")
      .all() as RequestRow[];
    for (const request of requests) {
      const key = scheduleKey(request.repo, request.audit);
      const found = configured.get(key);
      if (found === undefined) this.unrequest(request.repo, request.audit);
      else if (
        !skip.has(key) &&
        !waiting.some((each) => scheduleKey(each.repo, each.audit.name) === key)
      ) {
        waiting.push({ ...found, scheduled: false, since: request.requested_at });
      }
    }
    return waiting.sort((a, b) => a.since.localeCompare(b.since))[0];
  }

  /** Every audit of every project in the deployed config, on or off, by its schedule key. */
  private configured(): Map<string, Configured> {
    const found = new Map<string, Configured>();
    for (const [repo, project] of Object.entries(this.options.config()?.projects ?? {})) {
      for (const audit of projectAudits(project)) {
        found.set(scheduleKey(repo, audit.name), { repo, audit });
      }
    }
    return found;
  }

  /**
   * Brings the schedule rows in line with the deployed config: an audit turned on, renamed, or
   * given a new schedule gets its next run from now, and one turned off or removed loses its row.
   * Returns each audit that is on, with the row it had before, or undefined when it was just
   * scheduled.
   */
  private sync(): (Configured & { row: ScheduleRow | undefined })[] {
    const projects = this.options.config()?.projects ?? {};
    const schedules = this.schedules();
    const now = this.now().getTime();
    const on: (Configured & { row: ScheduleRow | undefined })[] = [];
    for (const [repo, project] of Object.entries(projects)) {
      for (const audit of projectAudits(project)) {
        if (!audit.enabled) continue;
        let row = schedules.get(scheduleKey(repo, audit.name));
        if (row === undefined || row.schedule !== audit.schedule) {
          this.schedule(repo, audit.name, audit.schedule, now);
          row = undefined;
        }
        on.push({ repo, audit, row });
      }
    }
    const kept = new Set(on.map(({ repo, audit }) => scheduleKey(repo, audit.name)));
    for (const [key, row] of schedules) {
      if (!kept.has(key)) this.unschedule(row.repo, row.audit);
    }
    return on;
  }

  /**
   * Keeps the schedule rows following the config while run holds the pass, so an audit turned
   * off and on again meanwhile starts from its new time instead of the time it had before.
   */
  private async whileSyncing(run: Promise<void>): Promise<void> {
    const stop = new AbortController();
    const ended = run.finally(() => {
      stop.abort();
    });
    for (;;) {
      const ticked = await Promise.race([
        ended.then(() => false),
        delay(this.options.syncEveryMs ?? 60_000, true, { signal: stop.signal, ref: false }).catch(
          () => false,
        ),
      ]);
      if (!ticked) break;
      this.sync();
    }
    await ended;
  }

  private async run(repo: string, audit: AuditSettings, hermes: HermesRun): Promise<void> {
    const { runs } = this.options;
    const unhandled = this.options.intake.unhandledFindings(repo, audit.name, audit.admission);
    const cap = audit.maxIssues - unhandled;
    if (cap <= 0) {
      runs.skip(repo, audit.name, skipReason(audit.admission, unhandled));
      return;
    }
    const id = runs.open(repo, audit.name, cap);
    let failure: string | undefined;
    try {
      await hermes(["-p", "auditor", "chat", "-q", runPrompt(repo, audit, cap)], {
        timeoutMs: AUDIT_TIMEOUT_MS,
      });
    } catch (error) {
      failure =
        error instanceof HermesTimeoutError
          ? `The run took longer than ${String(AUDIT_TIMEOUT_MS / 60_000)} minutes, so Hephaestus stopped it.`
          : `The run failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON)}`;
    }
    if (failure === undefined) runs.close(id, "finished");
    else runs.close(id, "failed", failure);
  }

  private schedule(repo: string, audit: string, schedule: string, after: number): void {
    const cron = parseCron(schedule);
    const next = cron === undefined ? undefined : nextRun(cron, this.timeZone(), after);
    if (next === undefined) {
      this.unschedule(repo, audit);
      return;
    }
    this.options.db
      .prepare(
        `INSERT INTO audit_schedules (repo, audit, schedule, next_run_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repo, audit) DO UPDATE SET schedule = excluded.schedule,
           next_run_at = excluded.next_run_at`,
      )
      .run(repo, audit, schedule, new Date(next).toISOString());
  }

  private unschedule(repo: string, audit: string): void {
    this.options.db
      .prepare("DELETE FROM audit_schedules WHERE repo = ? AND audit = ?")
      .run(repo, audit);
  }

  private unrequest(repo: string, audit: string): void {
    this.options.db
      .prepare("DELETE FROM audit_requests WHERE repo = ? AND audit = ?")
      .run(repo, audit);
  }

  private schedules(): Map<string, ScheduleRow> {
    const rows = this.options.db
      .prepare("SELECT repo, audit, schedule, next_run_at FROM audit_schedules")
      .all() as ScheduleRow[];
    return new Map(rows.map((row) => [scheduleKey(row.repo, row.audit), row]));
  }
}

/** Why a run did not start: its audit's unhandled findings, by the audit's admission. */
function skipReason(admission: AuditSettings["admission"], unhandled: number): string {
  const one = unhandled === 1;
  return admission === "triage"
    ? `${String(unhandled)} of its findings ${one ? "waits" : "wait"} on Triage`
    : `${String(unhandled)} of its tasks ${one ? "is" : "are"} unfinished`;
}

/** What the auditor is told at the start of a run: its project, the audit, and its cap. */
function runPrompt(repo: string, audit: AuditSettings, cap: number): string {
  const most = `${String(cap)} ${cap === 1 ? "finding" : "findings"}`;
  return `Run the audit "${audit.name}" of ${repo}. File at most ${most}.

Goal:
${audit.goal.trim()}

Evidence bar, which every finding's ## Evidence section must meet:
${audit.evidence.trim()}`;
}

/**
 * The tools only the auditor has: the reads of its project's CI times and change hotspots, filing
 * a finding of its open run, and the run's summary.
 */
export const AUDIT_TOOLS = [
  tool({
    name: "get_change_hotspots",
    description: `Read-only change history of the run's project, from the newest ${String(HOTSPOT_COMMITS)} commits on its default branch: each file's churn, the number of commits that changed it, and the file pairs that changed together in two commits or more, most often first. Merge commits add nothing, since the commits they merge are counted, and a commit that changed very many files counts toward churn but not toward pairs. GitHub lists at most 3000 files of one commit; truncated_commits counts the commits it cut. It is read from GitHub at most once a day, and each call counts as one call of the run.`,
    shape: {},
    roles: ["auditor"],
    readOnly: true,
    run: (_args, context) => context.require("hotspots").read(context.audits.project()),
  }),
  tool({
    name: "read_ci_timings",
    description: `List how long CI took on the newest ${String(CI_TIMING_COMMITS)} commits of the project's default branch: each check run and each GitHub Actions workflow run, with its name, commit, start time, end time, duration in seconds, and conclusion. A run that has not finished has no end time or duration and says it is unfinished. A workflow run's end is GitHub's last update of it. It reads only.`,
    shape: {
      repo: z
        .string()
        .optional()
        .describe("owner/repo of the run's project; leave it out for the run's project"),
    },
    roles: ["auditor"],
    readOnly: true,
    // The auditor's scope always fills in the run's project.
    run: ({ repo }, { pulls }) => pulls.ciTimings(repo ?? ""),
  }),
  tool({
    name: "file_finding",
    description:
      "File one finding of this audit as an issue on the run's project, which waits for the owner to admit or reject it, or is admitted as a task when the audit admits its findings on filing. The body must hold an ## Evidence section that meets the audit's evidence bar, and a ## Acceptance criteria section that lists each check. It refuses a finding after the run's cap, and one whose title an open issue already has; search the open issues with list_issues before you file. It changes no code.",
    shape: FINDING,
    roles: ["auditor"],
    readOnly: false,
    run: (input, { audits, intake }) => audits.file(input, intake),
  }),
  tool({
    name: SUMMARY_TOOL,
    description:
      "Store your summary of this run for the owner, as the run's last call: what you read, why you filed what you filed or why you filed nothing, and whether the goal could be judged by reading the code. A later call replaces the earlier summary. Hephaestus answers it after the call limit too. It changes nothing on GitHub.",
    shape: SUMMARY,
    roles: ["auditor"],
    readOnly: false,
    run: ({ summary }, { audits }) => audits.summarize(summary),
  }),
];
