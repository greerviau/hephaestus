import { z } from "zod";
import type { FactoryConfig } from "../config/document.js";
import { surveySettings } from "../config/survey.js";
import { HermesTimeoutError, type HermesRun } from "../hermes/cli.js";
import { type Database, transaction } from "../store.js";
import { nextRun, parseCron } from "../web/schedule-time.js";
import type { Intake } from "./intake.js";
import { hostTimeZone } from "./reports.js";
import { tool } from "./tool.js";

/** The most tool calls the MCP server answers in one survey run. */
export const SURVEY_CALL_LIMIT = 80;

/** How long a survey run may take before Hephaestus stops it. */
export const SURVEY_TIMEOUT_MS = 20 * 60_000;

const MAX_REASON = 300;

/** A finding's body must hold this heading, with at least one list item under it. */
const CRITERIA =
  /^#{1,6}[ \t]+acceptance criteria[ \t]*:?[ \t]*$\n(?:[ \t]*\n)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/im;

export type SurveyOutcome = "finished" | "failed";

export interface SurveyRun {
  id: number;
  repo: string;
  /** The most issues the run may file, from the project's survey config when it started. */
  maxIssues: number;
  calls: number;
  /** The numbers of the issues the run filed, in the order it filed them. */
  filed: number[];
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outcome: SurveyOutcome | null;
  error: string | null;
}

interface RunRow {
  id: number;
  repo: string;
  max_issues: number;
  calls: number;
  filed: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  outcome: SurveyOutcome | null;
  error: string | null;
}

const RUN_COLUMNS =
  "id, repo, max_issues, calls, filed, started_at, ended_at, duration_ms, outcome, error";

function toRun(row: RunRow): SurveyRun {
  return {
    id: row.id,
    repo: row.repo,
    maxIssues: row.max_issues,
    calls: row.calls,
    filed: JSON.parse(row.filed) as number[],
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    error: row.error,
  };
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The arguments of file_finding. */
const FINDING = {
  title: z.string().trim().min(1).max(200).describe("a short title that says what is wrong"),
  body: z
    .string()
    .trim()
    .min(1)
    .max(30_000)
    .describe(
      "Markdown with a ## Problem section, a ## Proposed approach section, and a ## Acceptance criteria section that lists each check",
    ),
};

export type FindingInput = z.infer<z.ZodObject<typeof FINDING>>;

/**
 * The design survey's runs. Hephaestus opens a run for one project, and the MCP server answers
 * the surveyor only while a run is open, only about that run's project, and only up to
 * {@link SURVEY_CALL_LIMIT} calls. Each run files at most its own cap of issues. Everything is
 * kept in the database, so the MCP server and the process that starts runs share it.
 */
export class SurveyRuns {
  private readonly db: Database;
  private readonly now: () => Date;
  /** Filings one at a time, so two calls at once cannot both pass the run's cap. */
  private filing: Promise<unknown> = Promise.resolve();

  constructor(options: { db: Database; now?: () => Date }) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Opens a run for one project and returns its id. Runs are one at a time, so a run still open
   * belongs to a Hephaestus that stopped during it, and it ends as failed.
   */
  open(repo: string, maxIssues: number): number {
    return transaction(this.db, () => {
      this.recover();
      return this.db
        .prepare("INSERT INTO survey_runs (repo, max_issues, started_at) VALUES (?, ?, ?)")
        .run(repo, maxIssues, this.now().toISOString()).lastInsertRowid;
    });
  }

  /** Ends every open run as failed: at startup, each belongs to a Hephaestus that stopped. */
  recover(): void {
    for (const open of this.openRuns()) {
      this.end(open, "failed", "Hephaestus stopped during the run.");
    }
  }

  /** Ends a run with its outcome, and the reason when it failed. */
  close(id: number, outcome: SurveyOutcome, error?: string): void {
    const run = this.run(id);
    if (run === undefined || run.endedAt !== null) return;
    this.end(run, outcome, error ?? null);
  }

  run(id: number): SurveyRun | undefined {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS} FROM survey_runs WHERE id = ?`).get(id) as
      RunRow | undefined;
    return row === undefined ? undefined : toRun(row);
  }

  /** The project's latest run that has ended. */
  latest(repo: string): SurveyRun | undefined {
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM survey_runs WHERE repo = ? AND ended_at IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(repo) as RunRow | undefined;
    return row === undefined ? undefined : toRun(row);
  }

  /**
   * Counts one surveyor tool call against the open run. The MCP server counts each call before
   * anything else checks it, so a call refused for its arguments or its tool counts too.
   */
  charge(): void {
    this.db.prepare("UPDATE survey_runs SET calls = calls + 1 WHERE ended_at IS NULL").run();
  }

  /**
   * Returns the arguments to run a surveyor call with. It refuses the call when no run is open,
   * after the call limit, or when the call names a project other than the run's. A call that
   * names no project is about the run's.
   */
  scope<T extends Record<string, unknown>>(args: T): T {
    const run = this.current();
    if (run.calls > SURVEY_CALL_LIMIT) {
      throw new Error(
        `This run has reached its limit of ${String(SURVEY_CALL_LIMIT)} tool calls. Stop now.`,
      );
    }
    const repo = args.repo;
    if (repo !== undefined && (typeof repo !== "string" || !same(repo, run.repo))) {
      throw new Error(`This run is only about ${run.repo}; no other project can be read.`);
    }
    return { ...args, repo: run.repo };
  }

  /**
   * Files one finding of the open run as an issue that waits for the owner on Triage. It refuses
   * a finding past the run's cap, one whose body has no acceptance criteria, and one whose title
   * an open issue already has.
   */
  file(input: FindingInput, intake: Pick<Intake, "fileFinding">): Promise<Record<string, unknown>> {
    const next = this.filing.then(async () => {
      const run = this.current();
      if (run.filed.length >= run.maxIssues) {
        throw new Error(
          `This run has filed its limit of ${String(run.maxIssues)} issues, so nothing was filed. Stop now.`,
        );
      }
      if (!CRITERIA.test(input.body)) {
        throw new Error(
          "The body needs a ## Acceptance criteria section that lists each check, so nothing was filed.",
        );
      }
      const issue = await intake.fileFinding(run.repo, input.title, input.body);
      const filed = run.filed.includes(issue.number) ? run.filed : [...run.filed, issue.number];
      this.db
        .prepare("UPDATE survey_runs SET filed = ? WHERE id = ?")
        .run(JSON.stringify(filed), run.id);
      return {
        filed: true,
        issue: issue.number,
        url: `https://github.com/${issue.repo}/issues/${String(issue.number)}`,
        remaining: run.maxIssues - filed.length,
      };
    });
    this.filing = next.catch(() => undefined);
    return next;
  }

  private current(): SurveyRun {
    const run = this.openRuns()[0];
    if (run === undefined) throw new Error("No survey run is open, so Hephaestus answers no call.");
    return run;
  }

  private openRuns(): SurveyRun[] {
    return (
      this.db
        .prepare(`SELECT ${RUN_COLUMNS} FROM survey_runs WHERE ended_at IS NULL ORDER BY id DESC`)
        .all() as RunRow[]
    ).map(toRun);
  }

  private end(run: SurveyRun, outcome: SurveyOutcome, error: string | null): void {
    const ended = this.now();
    this.db
      .prepare(
        "UPDATE survey_runs SET ended_at = ?, duration_ms = ?, outcome = ?, error = ? WHERE id = ?",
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

export interface DesignSurveysOptions {
  db: Database;
  runs: SurveyRuns;
  /** The config in force: the deployed version. */
  config: () => FactoryConfig | undefined;
  /** Runs `hermes` against the factory root; undefined while it has no surveyor profile. */
  hermes: () => HermesRun | undefined;
  /** The time zone schedules are read in; the Hephaestus host's by default. */
  timeZone?: () => string;
  now?: () => Date;
}

/** Where a project's survey stands, for its page. */
export interface SurveyStatus {
  /** When the next run starts, as an ISO time; absent while the survey is off. */
  nextRunAt?: string;
  running: boolean;
  last?: SurveyRun;
}

interface ScheduleRow {
  repo: string;
  schedule: string;
  next_run_at: string;
}

/**
 * Runs each factory project's design survey on its schedule. Each pass reads the projects whose
 * survey is on and runs the ones that are due, one at a time, each a fresh
 * `hermes -p surveyor chat -q` session told only which project to survey and its cap.
 */
export class DesignSurveys {
  private readonly now: () => Date;
  private readonly timeZone: () => string;

  constructor(private readonly options: DesignSurveysOptions) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? hostTimeZone;
  }

  /** Ends the runs a stopped Hephaestus left open, so the server answers none of them. */
  recover(): void {
    this.options.runs.recover();
  }

  /** Where `repo`'s survey stands. */
  status(repo: string): SurveyStatus {
    const row = this.schedules().get(repo.toLowerCase());
    const project = Object.entries(this.options.config()?.projects ?? {}).find(([name]) =>
      same(name, repo),
    )?.[1];
    const settings = surveySettings(project?.survey);
    const last = this.options.runs.latest(repo);
    const running =
      this.options.db
        .prepare("SELECT 1 FROM survey_runs WHERE ended_at IS NULL AND repo = ?")
        .get(repo) !== undefined;
    return {
      ...(settings.enabled && row !== undefined && row.schedule === settings.schedule
        ? { nextRunAt: row.next_run_at }
        : {}),
      running,
      ...(last === undefined ? {} : { last }),
    };
  }

  /**
   * Schedules each project whose survey is on, and runs the ones that are due. A project's next
   * run is set when its survey is turned on or its schedule changes, and again before and after
   * each run, so a run that a restart cuts off is not run again until its next time.
   */
  async tick(): Promise<void> {
    const projects = this.options.config()?.projects ?? {};
    const schedules = this.schedules();
    const on = new Set<string>();
    const due: { repo: string; schedule: string; maxIssues: number }[] = [];
    const now = this.now().getTime();
    for (const [repo, project] of Object.entries(projects)) {
      const settings = surveySettings(project.survey);
      if (!settings.enabled) continue;
      on.add(repo.toLowerCase());
      const row = schedules.get(repo.toLowerCase());
      if (row === undefined || row.schedule !== settings.schedule) {
        this.schedule(repo, settings.schedule, now);
      } else if (Date.parse(row.next_run_at) <= now) {
        due.push({ repo, schedule: settings.schedule, maxIssues: settings.maxIssues });
      }
    }
    for (const repo of schedules.keys()) {
      if (!on.has(repo)) {
        this.options.db.prepare("DELETE FROM survey_schedules WHERE repo = ?").run(repo);
      }
    }
    for (const { repo, schedule, maxIssues } of due) {
      const hermes = this.options.hermes();
      if (hermes === undefined) return;
      this.schedule(repo, schedule, now);
      await this.run(repo, maxIssues, hermes);
      // A run longer than the schedule's gap would otherwise leave the next one already due.
      this.schedule(repo, schedule, this.now().getTime());
    }
  }

  private async run(repo: string, maxIssues: number, hermes: HermesRun): Promise<void> {
    const { runs } = this.options;
    const id = runs.open(repo, maxIssues);
    let failure: string | undefined;
    try {
      await hermes(
        [
          "-p",
          "surveyor",
          "chat",
          "-q",
          `Survey ${repo}. File at most ${String(maxIssues)} ${maxIssues === 1 ? "finding" : "findings"}.`,
        ],
        { timeoutMs: SURVEY_TIMEOUT_MS },
      );
    } catch (error) {
      failure =
        error instanceof HermesTimeoutError
          ? `The run took longer than ${String(SURVEY_TIMEOUT_MS / 60_000)} minutes, so Hephaestus stopped it.`
          : `The run failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON)}`;
    }
    if (failure === undefined) runs.close(id, "finished");
    else runs.close(id, "failed", failure);
  }

  private schedule(repo: string, schedule: string, after: number): void {
    const cron = parseCron(schedule);
    const next = cron === undefined ? undefined : nextRun(cron, this.timeZone(), after);
    if (next === undefined) {
      this.options.db.prepare("DELETE FROM survey_schedules WHERE repo = ?").run(repo);
      return;
    }
    this.options.db
      .prepare(
        `INSERT INTO survey_schedules (repo, schedule, next_run_at) VALUES (?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET schedule = excluded.schedule,
           next_run_at = excluded.next_run_at`,
      )
      .run(repo, schedule, new Date(next).toISOString());
  }

  private schedules(): Map<string, ScheduleRow> {
    const rows = this.options.db
      .prepare("SELECT repo, schedule, next_run_at FROM survey_schedules")
      .all() as ScheduleRow[];
    return new Map(rows.map((row) => [row.repo.toLowerCase(), row]));
  }
}

/** The tool only the surveyor has, which files a finding of its open run. */
export const SURVEY_TOOLS = [
  tool({
    name: "file_finding",
    description:
      "File one finding of this survey as an issue on the run's project, which waits for the owner to admit or reject it. The body must hold a ## Acceptance criteria section that lists each check. It refuses a finding after the run's cap, and one whose title an open issue already has; search the open issues with list_issues before you file. It changes no code.",
    shape: FINDING,
    roles: ["surveyor"],
    readOnly: false,
    run: (input, { survey, intake }) => survey.file(input, intake),
  }),
];
