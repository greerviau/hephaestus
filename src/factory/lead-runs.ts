import type { Database } from "../store.js";
import { ROLE_NAMES } from "../config/document.js";
import { HermesTimeoutError, type HermesRun } from "../hermes/cli.js";
import type { Pipeline } from "./pipeline.js";
import type { FactoryPause } from "./pause.js";
import { stageKind, type Task, type TaskEvent, type TaskStore } from "./tasks.js";

/**
 * The most lead runs in progress at once. Each run reads GitHub through Hephaestus, so an
 * admitted batch of issues run all at once trips GitHub's rate limits.
 */
export const LEAD_RUNS = 3;
/** How long one lead run may take before Hephaestus stops it. */
export const LEAD_RUN_TIMEOUT_MS = 20 * 60_000;
/** Failed runs in a row after which the task goes to the owner. */
const FAILURES_TO_OWNER = 2;
/** The task events the lead's prompt gives, newest last, at most this many. */
const HISTORY_EVENTS = 30;
const MAX_DETAIL = 2000;
const MAX_ERROR = 500;

const STILL_WAITING =
  "The run ended while the task still waited to be queued, deferred, split, or escalated.";
const STOPPED = "Hephaestus stopped during the run.";

type Outcome = "decided" | "failed" | "stopped";

/** How the lead's prompt names each task event it gives, by the event's kind. */
const HISTORY: Record<string, string> = {
  [stageKind("Admitted")]: "Back to planning",
  [stageKind("Queued")]: "Queued",
  "queue:moved": "Moved in the queue",
  deferred: "Deferred",
  undeferred: "No longer deferred",
  [stageKind("Escalated")]: "Escalated",
  "escalated:owner": "Escalated to the owner",
  "escalated:lead": "The owner sent it back to you",
  answered: "The owner answered",
  held: "Put on hold",
};

/** A task the lead has to act on: admitted and not deferred, or escalated to the lead. */
export function waitsOnLead(task: Task): boolean {
  // A deferred task is parked by Hephaestus itself until its deferral ends.
  return (
    (task.stage === "Admitted" && task.deferReason === null) ||
    (task.stage === "Escalated" && task.escalatedTo === "lead")
  );
}

/**
 * The lead's runs. Each pass starts a one-shot hermes -p lead chat -q run for each task that
 * waits on the lead and has none in progress, up to {@link LEAD_RUNS} at once, and records each
 * run's start, end, outcome, and failure reason. A run that ends while its task still waits on
 * the lead failed, and {@link FAILURES_TO_OWNER} failures in a row send the task to the owner.
 */
export class LeadRuns {
  private readonly db: Database;
  private readonly now: () => Date;
  /** The runs in progress, by task id. */
  private readonly running = new Map<number, Promise<void>>();

  constructor(
    private readonly options: {
      db: Database;
      tasks: TaskStore;
      /** Undefined while Hephaestus cannot start the lead. */
      hermes: () => HermesRun | undefined;
      pipeline: Pick<Pipeline, "escalateToOwner">;
      /** The factory's and each project's pause; a held task's run waits for its resume. */
      pause?: Pick<FactoryPause, "check">;
      now?: () => Date;
    },
  ) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  /** Ends every open run as stopped: at startup, each belongs to a Hephaestus that stopped. */
  recover(): void {
    this.db
      .prepare(
        "UPDATE lead_runs SET ended_at = ?, outcome = 'stopped', error = ? WHERE ended_at IS NULL",
      )
      .run(this.now().toISOString(), STOPPED);
  }

  /**
   * Starts a run for each task that waits on the lead and no pause holds, while fewer than
   * LEAD_RUNS are in progress.
   */
  tick(): void {
    if (this.running.size >= LEAD_RUNS) return;
    const hermes = this.options.hermes();
    if (hermes === undefined) return;
    const paused = this.options.pause?.check() ?? (() => undefined);
    const waiting = this.options.tasks
      .list(["Admitted", "Escalated"])
      // A task with a board task is the Hermes board's to run.
      .filter((task) => waitsOnLead(task) && task.hermesTaskId === null)
      .filter((task) => !this.running.has(task.id) && paused(task.repo) === undefined)
      // The lead decides on escalated tasks first, since each holds a thread slot meanwhile.
      .sort(
        (a, b) => Number(b.stage === "Escalated") - Number(a.stage === "Escalated") || a.id - b.id,
      );
    for (const task of waiting.slice(0, LEAD_RUNS - this.running.size)) {
      this.start(task, hermes);
    }
  }

  /** Resolves once every run in progress has ended and been recorded. */
  async idle(): Promise<void> {
    await Promise.all(this.running.values());
  }

  private start(task: Task, hermes: HermesRun): void {
    const prompt = this.prompt(task);
    const id = this.db
      .prepare("INSERT INTO lead_runs (task_id, started_at) VALUES (?, ?)")
      .run(task.id, this.now().toISOString()).lastInsertRowid;
    const run = hermes(["-p", "lead", "chat", "-q", prompt], { timeoutMs: LEAD_RUN_TIMEOUT_MS })
      .then(
        () => undefined,
        (error: unknown) => runError(error),
      )
      .then((error) => this.finish(id, task.id, error))
      .catch((error: unknown) => {
        console.error(`Ending the lead run of task ${String(task.id)} failed`, error);
      })
      .finally(() => {
        this.running.delete(task.id);
      });
    this.running.set(task.id, run);
  }

  // A run whose command failed after the lead decided still did its job, so it counts as decided.
  private async finish(id: number, taskId: number, error: string | undefined): Promise<void> {
    if (!waitsOnLead(this.options.tasks.get(taskId))) {
      this.end(id, "decided", null);
      return;
    }
    const reason = error ?? STILL_WAITING;
    this.end(id, "failed", reason);
    // The task's history keeps the full error; it never reaches chat, unlike the owner's reason.
    this.options.tasks.event(taskId, "lead-run:failed", reason);
    // The failures since the task's last decided run, each read by one seek of the outcome index.
    const failures = this.db
      .prepare(
        `SELECT to_owner AS toOwner FROM lead_runs
         WHERE task_id = ? AND outcome = 'failed' AND id > COALESCE(
           (SELECT MAX(id) FROM lead_runs WHERE task_id = ? AND outcome = 'decided'), 0)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(taskId, taskId, FAILURES_TO_OWNER) as { toOwner: number }[];
    if (failures.length < FAILURES_TO_OWNER || failures.some((run) => run.toOwner === 1)) return;
    // A failure for the owner to look into, not a question for them to answer.
    await this.options.pipeline.escalateToOwner(
      taskId,
      `Planning the task failed ${String(FAILURES_TO_OWNER)} times in a row. The last error: ${withoutRoles(reason)}`,
      false,
    );
    this.db.prepare("UPDATE lead_runs SET to_owner = 1 WHERE id = ?").run(id);
  }

  private end(id: number, outcome: Outcome, error: string | null): void {
    this.db
      .prepare("UPDATE lead_runs SET ended_at = ?, outcome = ?, error = ? WHERE id = ?")
      .run(this.now().toISOString(), outcome, error, id);
  }

  private prompt(task: Task): string {
    const id = String(task.id);
    const issue =
      task.issueNumber === null
        ? ""
        : `, for issue ${task.repo}#${String(task.issueNumber)}: https://github.com/${task.repo}/issues/${String(task.issueNumber)}. Read the issue with read_issue`;
    const ask =
      task.stage === "Escalated"
        ? `It is escalated to you: ${task.reason ?? "no reason was given"}. Restart it with start_work and a sharper brief, defer it with defer_work until another task finishes, drop it with drop_task when the owner decided to drop it, or escalate it to the owner with escalate, with task_id ${id}.`
        : `Queue it with queue_work, defer it with defer_work, split it with file_issue, or escalate it to the owner with escalate, with task_id ${id}.`;
    const parts = [`Plan task ${id} of ${task.repo}${issue}.`, ask];
    if (task.brief !== null) parts.push(`Its last brief:\n${clip(task.brief, MAX_DETAIL)}`);
    const history = this.options.tasks.latestEvents(task.id, Object.keys(HISTORY), HISTORY_EVENTS);
    if (history.length > 0) {
      parts.push(`Its history, oldest first:\n${history.map(historyLine).join("\n")}`);
    }
    const failed = this.db
      .prepare(
        `SELECT error FROM lead_runs WHERE task_id = ? AND outcome = 'failed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id) as { error: string } | undefined;
    if (failed !== undefined) parts.push(`Your last run on this task failed: ${failed.error}`);
    return parts.join("\n\n");
  }
}

function historyLine(event: TaskEvent): string {
  return `- ${event.at} ${HISTORY[event.kind] ?? event.kind}: ${clip(event.detail, MAX_DETAIL)}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/** Why a run's hermes command failed, without the command, which names the role. */
function runError(error: unknown): string {
  if (error instanceof HermesTimeoutError) {
    return `The run took longer than ${String(LEAD_RUN_TIMEOUT_MS / 60_000)} minutes, so Hephaestus stopped it.`;
  }
  const message = (error instanceof Error ? error.message : String(error)).replace(
    /^hermes [^:]* failed: /,
    "",
  );
  return `The run failed: ${clip(message, MAX_ERROR)}`;
}

const ROLE_WORDS = new RegExp(`\\b(${ROLE_NAMES.join("|")})\\b`, "gi");

/** Text for the owner's reason, which chat shows, with each role's name taken out. */
function withoutRoles(text: string): string {
  return text.replace(ROLE_WORDS, "[role]");
}
