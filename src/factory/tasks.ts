import { createHash } from "node:crypto";
import { installPrefix } from "../config.js";
import type { PolicySettings } from "../config/policy.js";
import type { PrSize } from "./github.js";
import { type Database, transaction } from "../store.js";
import { threadsSettledSql } from "../t3/events.js";
import type { Stage } from "../hermes/board.js";

/** The task event detail when a PR is sent back because it no longer merges cleanly. */
export const MERGE_CONFLICT_DETAIL = "the PR conflicts with its base branch";
/** The task event detail when a PR is sent back because its reviewer asked for changes. */
export const CHANGES_REQUESTED_DETAIL = "the reviewer asked for changes";
/** How an escalation's reason starts when the review rounds ran out; the round count and findings follow. */
export const ROUNDS_RAN_OUT = "the reviewer still asks for changes after";
/** The task event detail when the owner unparks a task and its work goes on with their answer. */
export const UNPARKED_DETAIL = "the owner answered, and the work goes on";

export type Provider = "claude" | "codex";
export type EscalationTarget = "lead" | "owner";

export interface Task {
  id: number;
  repo: string;
  issueNumber: number | null;
  title: string;
  stage: Stage;
  hermesTaskId: string | null;
  brief: string | null;
  workerEnv: string | null;
  projectId: string | null;
  baseBranch: string | null;
  implementer: Provider | null;
  implementThread: string | null;
  reviewThread: string | null;
  /** The last message the pipeline acted on in each thread, so each result is handled once. */
  handled: Record<string, string>;
  prNumber: number | null;
  headSha: string | null;
  /** Review rounds of the current attempt, which the policy's maxReviewRounds caps. */
  rounds: number;
  /**
   * Review rounds `rounds` does not hold: those of attempts before a restart or a revert, and the
   * change request or conflict that escalated the task once its rounds ran out.
   */
  earlierRounds: number;
  /** How many times the lead restarted the work after an escalation. */
  restarts: number;
  escalatedTo: EscalationTarget | null;
  /** Why the task is escalated, or why it was abandoned. */
  reason: string | null;
  /** Why the next thread has not started yet: a cap, a pause, or no ready worker. */
  waiting: string | null;
  mergeSha: string | null;
  revertPr: number | null;
  /** The head commit the owner approved for merging on the dashboard. */
  ownerApprovedSha: string | null;
  /** A message for the implement thread that waits for a cap to free up. */
  pendingMessage: string | null;
  /** What an owner's approval on the dashboard resumes: a merge of the PR, or of the revert PR. */
  ownerAction: "merge" | "revert-merge" | null;
  /** The branch the implement thread works on; only a PR from it counts. */
  branch: string | null;
  /** When the pipeline first saw the current head commit. */
  headAt: string | null;
  /** The checks that ran on the merged head, which the merge commit must run too. */
  expectedChecks: string[] | null;
  /** When the first implement thread started, for cycle time. */
  startedAt: string | null;
  foreignMerge: boolean;
  /** Set from the failed validation that opened a revert PR until that revert merges. */
  reverting: boolean;
  /** The policy the task last ran under, kept so a merge in flight can finish if its project is removed. */
  policy: PolicySettings | null;
  /**
   * When the task's thread stopped on a provider's usage limit: when the pipeline looks at it
   * again, and the T3 run that stopped, so a run T3 resumed on its own is told from it.
   */
  limitUntil: string | null;
  limitRun: string | null;
  /**
   * The models the task's threads stopped on a usage limit on, keyed by `limitKey`, each with
   * when the pipeline counts it as limited until, so a thread does not move to a model that
   * is still out of usage.
   */
  limitedModels: Record<string, string>;
  /** The task's place in the lead's queue, lowest first, while it is Queued. */
  queueOrder: number | null;
  /** Why the lead deferred the admitted task; null when it is not deferred. */
  deferReason: string | null;
  /**
   * When a parked task comes back to the owner. A lead's deferral ends when a task finishes
   * instead, so it has none.
   */
  deferUntil: string | null;
  /** The task whose finish ends the deferral; null ends it when any task finishes. */
  deferAfter: number | null;
  /** The last task event when the task was deferred, so only later finishes end the deferral. */
  deferMark: number | null;
  /**
   * Whether Hephaestus deferred the task itself because issues with unfinished tasks block its
   * issue on GitHub; such a deferral ends only when none does.
   */
  deferBlocked: boolean;
  /** Whether Hephaestus parked the task's board task because a pause holds it; resuming hands it back. */
  pauseParked: boolean;
  /** When the task last went to the lead to be queued or deferred; null means since it was admitted. */
  triageSince: string | null;
  /** Whether the owner was told the task waits too long for the lead, since triageSince. */
  triageAlerted: boolean;
  /**
   * Whether the task's escalation to the owner asks for their answer, from the lead's escalate
   * tool or a hold on the board, rather than a merge to approve or a failure. Only such a task
   * can be parked.
   */
  ownerQuestion: boolean;
  /** The owner holds the task's PR for their merge approval, whatever the project's policy. */
  holdMerge: boolean;
  /**
   * The issue's title and body as kept for the task, which every implement thread gets: the text
   * the owner admitted, or changed text they accepted later. Null until it is kept.
   */
  issueTitle: string | null;
  issueBody: string | null;
  /**
   * The issues above the task's issue in its issue tree, closest parent first, with the text they
   * had when it was admitted, which every implement thread gets as background. Empty for an issue
   * with no parent.
   */
  issueAncestors: IssueAncestor[];
  /** The issue's title and body as intake last read them from GitHub; null until it reads them. */
  githubTitle: string | null;
  githubBody: string | null;
  /**
   * Counts each change to the task's state or its kept text, so a form from an earlier state is
   * refused. The GitHub text a poll records does not count; Accept checks that text by digest.
   */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEvent {
  id: number;
  taskId: number;
  at: string;
  kind: string;
  detail: string;
}

/** One review of a task's PR: the head commit it read, its verdict, and when it ended. */
export interface ReviewResult {
  headSha: string;
  verdict: "approve" | "changes";
  at: string;
}

/** Review findings that do not block, as one review gave them at one head. */
export interface AdvisoryFindings {
  taskId: number;
  headSha: string;
  findings: string;
  at: string;
}

/** The "Found, not fixed" items a task's PR body listed at its latest head. */
export interface NotFixed {
  taskId: number;
  headSha: string;
  items: string[];
  at: string;
}

/** A task's findings left open, with the task they belong to, for a read across tasks. */
type OpenNote<T> = T & { repo: string; title: string };

/** An event with the task it belongs to, as the Activity page lists it. */
export type RecentEvent = TaskEvent & { title: string; repo: string; issueNumber: number | null };

const STAGE_PREFIX = "stage:";

/** The kind of the event that moves a task into a stage. */
export function stageKind(stage: Stage): string {
  return `${STAGE_PREFIX}${stage}`;
}

/** The kinds of the events that move a task into any of the stages, to bind as query parameters. */
export function stageKinds(stages: readonly Stage[]): string[] {
  return stages.map(stageKind);
}

/** The stage an event moved its task into, as stored, or undefined for an event that is no stage change. */
export function kindStage(kind: string): Stage | undefined {
  return kind.startsWith(STAGE_PREFIX) ? (kind.slice(STAGE_PREFIX.length) as Stage) : undefined;
}

/**
 * SQL that holds when the column is a stage change's kind. A range, unlike LIKE, can use the kind
 * index; ';' is the character after ':'.
 */
export function stageEventSql(column: string): string {
  return `${column} >= 'stage:' AND ${column} < 'stage;'`;
}

/** The stages a task never leaves. */
const FINISHED_STAGES = ["Done", "Abandoned"] as const satisfies readonly Stage[];

const FINISHED_LIST = `(${FINISHED_STAGES.map((stage) => `'${stage}'`).join(", ")})`;

/** SQL that holds when the stage in the column is finished. */
export function finishedSql(column = "stage"): string {
  return `${column} IN ${FINISHED_LIST}`;
}

/** SQL that holds when the stage in the column is not finished. */
export function unfinishedSql(column = "stage"): string {
  return `${column} NOT IN ${FINISHED_LIST}`;
}

/** The detail of the stage event that escalates a task to the owner or the lead. */
export function escalationDetail(to: EscalationTarget, reason: string): string {
  return `to the ${to}: ${reason}`;
}

/** Who an escalation's stage event sent the task to, and why; undefined for any other detail. */
export function readEscalation(
  detail: string,
): { to: EscalationTarget; reason: string } | undefined {
  const match = /^to the (owner|lead): ([\s\S]*)$/.exec(detail);
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { to: match[1] as EscalationTarget, reason: match[2] };
}

/** The reason an escalation recorded, from the detail of its stage event. */
export function escalationReason(detail: string): string {
  return readEscalation(detail)?.reason ?? detail;
}

const NO_REVIEW = "; the policy needs no review";

/**
 * The detail of the stage event that takes a task's PR at a head commit to the merge gate: into
 * Reviewing, or straight into Merging when it is not reviewed because the policy needs no review.
 */
export function gateDetail(prNumber: number, headSha: string, reviewed: boolean): string {
  return `PR #${String(prNumber)} at ${headSha}${reviewed ? "" : NO_REVIEW}`;
}

/** The PR and head a stage event's detail names, and whether it skipped review; undefined when it names none. */
export function readGateDetail(
  detail: string,
): { prNumber: number; headSha: string; reviewed: boolean } | undefined {
  const match = /^PR #(\d+) at ([^\s;]+)/.exec(detail);
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : {
        prNumber: Number(match[1]),
        headSha: match[2],
        reviewed: !detail.endsWith(NO_REVIEW),
      };
}

const NO_MERGE_CHECKS = "no checks ran on ";

/** The detail of the stage event that ends validation: the merge commit's checks passed, or it had none. */
export function validatedDetail(mergeSha: string, ran: boolean): string {
  return `${ran ? "checks passed on " : NO_MERGE_CHECKS}${mergeSha}`;
}

/** Whether a Done event's detail says no checks ran on the merge commit. */
export function mergeHadNoChecks(detail: string): boolean {
  return detail.startsWith(NO_MERGE_CHECKS);
}

/**
 * Every stage change the pipeline may make. Tests walk this table, and
 * {@link TaskStore.transition} refuses any change it does not list.
 */
export const TRANSITIONS: Record<Stage, readonly Stage[]> = {
  // Implementing when the lead takes up a task deferred after its work started; Merging and Done
  // only for its PR found merged meanwhile.
  Admitted: ["Queued", "Implementing", "Escalated", "Merging", "Abandoned", "Done"],
  // Implementing only once the implement thread launches; back to Admitted when the lead defers it.
  Queued: ["Implementing", "Admitted", "Escalated", "Abandoned"],
  // Done straight from Implementing, Reviewing, or Merging is a PR merged outside Hephaestus.
  Implementing: ["Implementing", "Reviewing", "Merging", "Escalated", "Abandoned", "Done"],
  Reviewing: ["Reviewing", "Implementing", "Merging", "Escalated", "Abandoned", "Done"],
  // Back to Implementing only when the PR conflicts with its base, so nothing was merged.
  Merging: ["Validating", "Implementing", "Escalated", "Abandoned", "Done"],
  Validating: ["Done", "Reverting", "Escalated"],
  Reverting: ["Implementing", "Escalated"],
  // Queued when the lead restarts a task that never launched a thread; Admitted when the lead
  // defers it; Parked when the owner sets it aside.
  Escalated: [
    "Admitted",
    "Queued",
    "Implementing",
    "Merging",
    "Reverting",
    "Parked",
    "Abandoned",
    "Done",
  ],
  // Escalated again when its re-alert time comes. Unparked, work already started goes on, and a
  // task with none starts again from the queue, or from Admitted without a brief. Merging and Done
  // only for a PR found merged meanwhile.
  Parked: ["Escalated", "Implementing", "Queued", "Admitted", "Merging", "Abandoned", "Done"],
  Done: [],
  Abandoned: [],
};

export class TransitionError extends Error {
  constructor(task: Task, to: Stage) {
    super(`Task ${String(task.id)} cannot move from ${task.stage} to ${to}.`);
  }
}

/**
 * How a task field is stored: text and numbers as they are, a boolean as 0 or 1, and JSON as
 * text that is null when the field is. A record is JSON that reads as empty when its column is null.
 */
type Kind<T> = [T] extends [boolean]
  ? "boolean"
  : [T] extends [string | null]
    ? "text"
    : [T] extends [number | null]
      ? "number"
      : [T] extends [Record<string, string>]
        ? "record"
        : "json";

/** Each task field's column and kind; reads, writes, and the update columns all come from it. */
const FIELDS: { readonly [K in keyof Task]: readonly [column: string, kind: Kind<Task[K]>] } = {
  id: ["id", "number"],
  repo: ["repo", "text"],
  issueNumber: ["issue_number", "number"],
  title: ["title", "text"],
  stage: ["stage", "text"],
  hermesTaskId: ["hermes_task_id", "text"],
  brief: ["brief", "text"],
  workerEnv: ["worker_env", "text"],
  projectId: ["project_id", "text"],
  baseBranch: ["base_branch", "text"],
  implementer: ["implementer", "text"],
  implementThread: ["implement_thread", "text"],
  reviewThread: ["review_thread", "text"],
  handled: ["handled_item", "record"],
  ownerAction: ["owner_action", "text"],
  branch: ["branch", "text"],
  headAt: ["head_at", "text"],
  expectedChecks: ["expected_checks", "json"],
  prNumber: ["pr_number", "number"],
  headSha: ["head_sha", "text"],
  rounds: ["rounds", "number"],
  earlierRounds: ["earlier_rounds", "number"],
  restarts: ["restarts", "number"],
  escalatedTo: ["escalated_to", "text"],
  reason: ["reason", "text"],
  waiting: ["waiting", "text"],
  mergeSha: ["merge_sha", "text"],
  revertPr: ["revert_pr", "number"],
  ownerApprovedSha: ["owner_approved_sha", "text"],
  pendingMessage: ["pending_message", "text"],
  startedAt: ["started_at", "text"],
  foreignMerge: ["foreign_merge", "boolean"],
  reverting: ["reverting", "boolean"],
  policy: ["policy", "json"],
  limitUntil: ["limit_until", "text"],
  limitRun: ["limit_run", "text"],
  limitedModels: ["limited_models", "record"],
  queueOrder: ["queue_order", "number"],
  deferReason: ["defer_reason", "text"],
  deferAfter: ["defer_after", "number"],
  deferUntil: ["defer_until", "text"],
  ownerQuestion: ["owner_question", "boolean"],
  holdMerge: ["hold_merge", "boolean"],
  deferMark: ["defer_mark", "number"],
  deferBlocked: ["defer_blocked", "boolean"],
  pauseParked: ["pause_parked", "boolean"],
  triageSince: ["triage_since", "text"],
  triageAlerted: ["triage_alerted", "boolean"],
  issueTitle: ["issue_title", "text"],
  issueBody: ["issue_body", "text"],
  issueAncestors: ["issue_ancestors", "json"],
  githubTitle: ["github_title", "text"],
  githubBody: ["github_body", "text"],
  version: ["version", "number"],
  createdAt: ["created_at", "text"],
  updatedAt: ["updated_at", "text"],
};

/** The fields `update` and `transition` change; a task's ancestors' text is kept once, at admission. */
export type TaskFields = Partial<
  Omit<Task, "id" | "createdAt" | "updatedAt" | "stage" | "version" | "issueAncestors">
>;

type Column = string | number | null;
type Row = Record<string, Column>;

type AnyKind = "text" | "number" | "boolean" | "json" | "record";

function readColumn(kind: AnyKind, value: Column): unknown {
  switch (kind) {
    case "boolean":
      return value === 1;
    case "record":
      return value === null ? {} : JSON.parse(value as string);
    case "json":
      return value === null ? null : JSON.parse(value as string);
    default:
      return value;
  }
}

function writeColumn(kind: AnyKind, value: unknown): Column {
  switch (kind) {
    case "boolean":
      return value === true ? 1 : 0;
    case "record":
      return JSON.stringify(value ?? {});
    case "json":
      return value === null || value === undefined ? null : JSON.stringify(value);
    default:
      return (value ?? null) as Column;
  }
}

function toTask(row: Row): Task {
  const task: Record<string, unknown> = {};
  for (const [key, [column, kind]] of Object.entries(FIELDS)) {
    task[key] = readColumn(kind, row[column] ?? null);
  }
  return task as unknown as Task;
}

/** Every review round the task had, across restarts and reverts. */
export function totalRounds(task: Pick<Task, "rounds" | "earlierRounds">): number {
  return task.rounds + task.earlierRounds;
}

/** Starts the review rounds over, keeping the ones already had in `earlierRounds`. */
export function freshRounds(
  task: Pick<Task, "rounds" | "earlierRounds">,
): Pick<Task, "rounds" | "earlierRounds"> {
  return { rounds: 0, earlierRounds: totalRounds(task) };
}

/** Ends the task's escalation, whoever it went to. */
export const NOT_ESCALATED = {
  escalatedTo: null,
  reason: null,
  ownerAction: null,
} as const satisfies TaskFields;

/** Ends a lead's deferral, including one Hephaestus made for issues that block the task's issue. */
export const NOT_DEFERRED = {
  deferReason: null,
  deferAfter: null,
  deferMark: null,
  deferBlocked: false,
} as const satisfies TaskFields;

/** Ends the owner's parking, which keeps its note in `deferReason`. */
export const NOT_PARKED = { deferReason: null, deferUntil: null } as const satisfies TaskFields;

/** Starts the wait for the lead to queue or defer the task again from `now`. */
export function triageFrom(now: Date): Pick<Task, "triageSince" | "triageAlerted"> {
  return { triageSince: now.toISOString(), triageAlerted: false };
}

/** An open issue that blocks a task's issue on GitHub, and its unfinished task. */
export interface Blocker {
  taskId: number;
  repo: string;
  number: number;
}

/** Why open issues with unfinished tasks hold a task back. */
export function blockedReason(
  task: Pick<Task, "repo" | "issueNumber">,
  blockers: readonly Blocker[],
): string {
  const named = blockers
    .map((blocker) => `${blocker.repo}#${String(blocker.number)} (task ${String(blocker.taskId)})`)
    .join(", ");
  return `On GitHub, ${task.repo}#${String(task.issueNumber ?? 0)} is blocked by ${named}, which ${blockers.length === 1 ? "is" : "are"} not finished.`;
}

/** The note a deferred task's board task carries, which tells the lead why it waits. */
export function deferralNote(reason: string, after: number | null): string {
  return after === null
    ? `Deferred until a task finishes: ${reason}`
    : `Deferred until task ${String(after)} is finished: ${reason}`;
}

/** An issue's title and body. */
export interface IssueText {
  title: string;
  body: string;
}

/** An issue above a task's issue in its issue tree, with its text. */
export interface IssueAncestor extends IssueText {
  repo: string;
  number: number;
}

/** Issue text as GitHub may hand it back: line endings and the trailing space can change. */
export function sameText(a: string, b: string): boolean {
  const norm = (text: string): string => text.replace(/\r\n/g, "\n").trim();
  return norm(a) === norm(b);
}

/** The issue's text on GitHub when it differs from the text the task keeps for its engineer. */
export function changedIssueText(
  task: Pick<Task, "issueTitle" | "issueBody" | "githubTitle" | "githubBody">,
): IssueText | undefined {
  if (task.issueTitle === null || task.issueBody === null) return undefined;
  if (task.githubTitle === null || task.githubBody === null) return undefined;
  if (sameText(task.issueTitle, task.githubTitle) && sameText(task.issueBody, task.githubBody)) {
    return undefined;
  }
  return { title: task.githubTitle, body: task.githubBody };
}

/** Names one exact title and body, so accepting changed text takes only the text the owner was shown. */
export function issueTextDigest(text: IssueText): string {
  return createHash("sha256")
    .update(JSON.stringify([text.title, text.body]))
    .digest("hex");
}

/** Hephaestus's record of every task: its stage, threads, PR, and a log of what happened. */
export class TaskStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  create(task: {
    repo: string;
    issueNumber: number | null;
    title: string;
    /** The issue's text the task keeps for its engineer. */
    issue?: IssueText;
    /** Holds the task's PR for the owner's merge approval from the start. */
    holdMerge?: boolean;
    /** The issues above it, closest parent first, which the task keeps as they are now. */
    ancestors?: readonly IssueAncestor[];
  }): Task {
    const at = this.now().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO tasks (repo, issue_number, title, stage, issue_title, issue_body, hold_merge,
           issue_ancestors, created_at, updated_at)
         VALUES (?, ?, ?, 'Admitted', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.repo,
        task.issueNumber,
        task.title,
        task.issue?.title ?? null,
        task.issue?.body ?? null,
        task.holdMerge === true ? 1 : 0,
        JSON.stringify(
          (task.ancestors ?? []).map(({ repo, number, title, body }) => ({
            repo,
            number,
            title,
            body,
          })),
        ),
        at,
        at,
      );
    const id = result.lastInsertRowid;
    this.event(
      id,
      "admitted",
      task.issueNumber === null ? task.title : `issue #${String(task.issueNumber)}`,
    );
    if (task.holdMerge === true) this.event(id, "hold-merge", "on");
    return this.get(id);
  }

  get(id: number): Task {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    if (row === undefined) throw new Error(`There is no task ${String(id)}.`);
    return toTask(row);
  }

  find(id: number): Task | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : toTask(row);
  }

  byHermesId(hermesTaskId: string): Task | undefined {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE hermes_task_id = ?")
      .get(hermesTaskId) as Row | undefined;
    return row === undefined ? undefined : toTask(row);
  }

  /** The implement and review threads of every task that is not done or abandoned. */
  activeThreadIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT implement_thread AS i, review_thread AS r FROM tasks
         WHERE ${unfinishedSql()} AND (implement_thread IS NOT NULL OR review_thread IS NOT NULL)`,
      )
      .all() as { i: string | null; r: string | null }[];
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.i !== null) ids.add(row.i);
      if (row.r !== null) ids.add(row.r);
    }
    return ids;
  }

  /**
   * Done or abandoned tasks on the worker whose worktrees are still there, once none of their
   * threads runs or waits to be settled, so no thread loses its worktree. Tasks not tried yet come
   * first, oldest first, then those git failed on, longest ago first, so a lasting failure cannot
   * hold up newer tasks.
   */
  finishedWorktrees(
    environmentId: string,
    limit: number,
  ): { id: number; repo: string; branch: string; headSha: string | null }[] {
    return this.db
      .prepare(
        `SELECT id, repo, branch, head_sha AS headSha FROM tasks t
         WHERE ${finishedSql()} AND worker_env = ? AND branch IS NOT NULL
         AND worktrees_removed_at IS NULL
         AND ${threadsSettledSql("t")}
         ORDER BY worktrees_failed_at IS NOT NULL, worktrees_failed_at, id LIMIT ?`,
      )
      .all(environmentId, limit) as {
      id: number;
      repo: string;
      branch: string;
      headSha: string | null;
    }[];
  }

  /** Records that git failed on the removal of the task's worktrees, and returns how often it has. */
  worktreesFailed(id: number): number {
    return (
      this.db
        .prepare(
          `UPDATE tasks SET worktrees_failed_at = ?, worktrees_failures = worktrees_failures + 1
           WHERE id = ? RETURNING worktrees_failures AS failures`,
        )
        .get(this.now().toISOString(), id) as { failures: number }
    ).failures;
  }

  /** Records that the task's worktrees are gone, or why they were kept, so neither is tried again. */
  worktreesRemoved(id: number, kept: string | null): void {
    this.db
      .prepare("UPDATE tasks SET worktrees_removed_at = ?, worktrees_kept = ? WHERE id = ?")
      .run(this.now().toISOString(), kept, id);
  }

  /** Tasks, newest first, optionally only those in the given stages. */
  list(stages?: readonly Stage[]): Task[] {
    const rows =
      stages === undefined
        ? (this.db.prepare("SELECT * FROM tasks ORDER BY id DESC").all() as Row[])
        : (this.db
            .prepare(
              `SELECT * FROM tasks WHERE stage IN (${stages.map(() => "?").join(", ")}) ORDER BY id DESC`,
            )
            .all(...stages) as Row[]);
    return rows.map(toTask);
  }

  /** The lead's queue: every Queued task, first to launch first. */
  queue(): Task[] {
    return (
      this.db
        .prepare("SELECT * FROM tasks WHERE stage = 'Queued' ORDER BY queue_order, id")
        .all() as Row[]
    ).map(toTask);
  }

  /**
   * Moves the task into the lead's queue, before `before` or at the end, and
   * logs it. Every step runs in one transaction, so the queue's order holds.
   */
  enqueue(id: number, before: number | undefined, detail: string, fields: TaskFields): Task {
    return transaction(this.db, () => {
      let order: number;
      if (before === undefined) {
        const last = this.db
          .prepare("SELECT MAX(queue_order) AS n FROM tasks WHERE stage = 'Queued' AND id != ?")
          .get(id) as { n: number | null };
        order = (last.n ?? 0) + 1;
      } else {
        const target = this.get(before);
        if (target.stage !== "Queued" || target.queueOrder === null || target.id === id) {
          throw new Error(
            `Task ${String(before)} is not queued, so nothing can be queued before it.`,
          );
        }
        order = target.queueOrder;
        this.db
          .prepare(
            "UPDATE tasks SET queue_order = queue_order + 1 WHERE stage = 'Queued' AND queue_order >= ? AND id != ?",
          )
          .run(order, id);
      }
      const task = this.get(id);
      const queue = {
        ...fields,
        queueOrder: order,
        ...NOT_DEFERRED,
      };
      if (task.stage === "Queued") {
        this.update(id, queue);
        this.event(id, "queue:moved", detail);
        return this.get(id);
      }
      return this.transition(id, "Queued", detail, queue);
    });
  }

  /** The id of the newest task event, or 0 when there is none. */
  lastEventId(): number {
    const row = this.db.prepare("SELECT MAX(id) AS n FROM task_events").get() as {
      n: number | null;
    };
    return row.n ?? 0;
  }

  /**
   * The unfinished tasks of the open issues that block a task's issue on GitHub, as intake last
   * read its blocked-by links, in the links' order. A blocker with no task, such as one in a repo
   * that is not a factory project or a container issue, is left out, and so is one whose issue is
   * itself blocked, through other tasks' issues, by this task's issue, since the two tasks would
   * wait for each other forever. {@link blockingLoops} lists those.
   */
  blockers(task: Pick<Task, "id" | "repo" | "issueNumber">): Blocker[] {
    return this.directBlockers(task).filter(
      (blocker) => this.blockPath(blocker.taskId, task.id, new Set()) === undefined,
    );
  }

  /**
   * Defers an admitted task while open issues with unfinished tasks block its issue, until the
   * first of them finishes, and logs it. Returns the note that tells the lead why, or undefined
   * when nothing blocks it.
   */
  deferBlocked(task: Task): string | undefined {
    const blockers = this.blockers(task);
    const first = blockers[0];
    if (first === undefined) return undefined;
    const reason = blockedReason(task, blockers);
    const note = deferralNote(reason, first.taskId);
    transaction(this.db, () => {
      this.update(task.id, {
        deferReason: reason,
        deferAfter: first.taskId,
        deferMark: this.lastEventId(),
        deferBlocked: true,
      });
      this.event(task.id, "deferred", note);
    });
    return note;
  }

  /**
   * Each loop of blocked-by links through a task's issue, as the tasks on it, the task first and
   * then the task whose issue blocks it, and so on round the loop.
   */
  blockingLoops(task: Pick<Task, "id" | "repo" | "issueNumber">): Task[][] {
    const loops: Task[][] = [];
    for (const blocker of this.directBlockers(task)) {
      const path = this.blockPath(blocker.taskId, task.id, new Set());
      if (path === undefined) continue;
      loops.push([task.id, ...path.slice(0, -1)].map((id) => this.get(id)));
    }
    return loops;
  }

  private directBlockers(task: Pick<Task, "id" | "repo" | "issueNumber">): Blocker[] {
    if (task.issueNumber === null) return [];
    const row = this.db
      .prepare("SELECT blocked_by FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?")
      .get(task.repo, task.issueNumber) as { blocked_by: string } | undefined;
    if (row === undefined) return [];
    const links = JSON.parse(row.blocked_by) as { repo: string; number: number; state: string }[];
    const unfinished = this.db.prepare(
      `SELECT id FROM tasks WHERE repo = ? COLLATE NOCASE AND issue_number = ? AND id <> ?
         AND ${unfinishedSql()} ORDER BY id LIMIT 1`,
    );
    const found: Blocker[] = [];
    for (const link of links) {
      if (link.state !== "OPEN") continue;
      const blocker = unfinished.get(link.repo, link.number, task.id) as { id: number } | undefined;
      if (blocker !== undefined) {
        found.push({ taskId: blocker.id, repo: link.repo, number: link.number });
      }
    }
    return found;
  }

  /** The task ids from `from` to `to` along blocked-by links, both included, when there is a way. */
  private blockPath(from: number, to: number, seen: Set<number>): number[] | undefined {
    if (from === to) return [to];
    if (seen.has(from)) return undefined;
    seen.add(from);
    const task = this.find(from);
    if (task === undefined) return undefined;
    for (const blocker of this.directBlockers(task)) {
      const rest = this.blockPath(blocker.taskId, to, seen);
      if (rest !== undefined) return [from, ...rest];
    }
    return undefined;
  }

  /** Whether a task other than `except` reached Done or Abandoned after the event `mark`. */
  finishedSince(mark: number, except: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM task_events WHERE id > ? AND task_id != ?
           AND kind IN (${FINISHED_STAGES.map(() => "?").join(", ")}) LIMIT 1`,
        )
        .get(mark, except, ...stageKinds(FINISHED_STAGES)) !== undefined
    );
  }

  update(id: number, fields: TaskFields): Task {
    const entries = Object.entries(fields) as [keyof TaskFields, unknown][];
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${FIELDS[key][0]} = ?`).join(", ");
      const values = entries.map(([key, value]) => writeColumn(FIELDS[key][1], value));
      this.db
        .prepare(`UPDATE tasks SET ${sets}, updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(...values, this.now().toISOString(), id);
    }
    return this.get(id);
  }

  /**
   * Records the text GitHub lists for open issues on the tasks that keep their issue's text.
   * It changes no version, so a form the owner has open still goes through.
   */
  recordGitHubText(repo: string, issues: readonly (IssueText & { number: number })[]): void {
    const write = this.db.prepare(
      `UPDATE tasks SET github_title = ?, github_body = ?
       WHERE repo = ? COLLATE NOCASE AND issue_number = ? AND ${unfinishedSql()}
         AND issue_body IS NOT NULL
         AND (github_title IS NOT ? OR github_body IS NOT ?)`,
    );
    transaction(this.db, () => {
      for (const issue of issues) {
        write.run(issue.title, issue.body, repo, issue.number, issue.title, issue.body);
      }
    });
  }

  /**
   * The owner's acceptance of the issue's changed text, which threads that start afterwards
   * get. `digest` names the text the owner was shown; text that changed again is refused.
   */
  acceptIssueText(id: number, digest: string): Task {
    return transaction(this.db, () => {
      const changed = changedIssueText(this.get(id));
      if (changed === undefined || issueTextDigest(changed) !== digest) {
        throw new Error(`The issue of task ${String(id)} does not have the text you were shown.`);
      }
      this.update(id, {
        title: changed.title,
        issueTitle: changed.title,
        issueBody: changed.body,
      });
      this.event(id, "issue-text", "the owner accepted the issue's changed text");
      return this.get(id);
    });
  }

  /** Moves a task to `to` if the stage diagram allows it, and logs why. */
  transition(id: number, to: Stage, detail: string, fields: TaskFields = {}): Task {
    return transaction(this.db, () => {
      const task = this.get(id);
      if (!TRANSITIONS[task.stage].includes(to)) throw new TransitionError(task, to);
      this.db
        .prepare("UPDATE tasks SET stage = ?, updated_at = ?, version = version + 1 WHERE id = ?")
        .run(to, this.now().toISOString(), id);
      this.update(id, fields);
      this.event(id, stageKind(to), detail);
      return this.get(id);
    });
  }

  event(taskId: number, kind: string, detail: string): void {
    this.db
      .prepare("INSERT INTO task_events (task_id, at, kind, detail) VALUES (?, ?, ?, ?)")
      .run(taskId, this.now().toISOString(), kind, detail);
  }

  events(taskId: number): TaskEvent[] {
    return this.db
      .prepare(
        "SELECT id, task_id AS taskId, at, kind, detail FROM task_events WHERE task_id = ? ORDER BY id",
      )
      .all(taskId) as TaskEvent[];
  }

  /** A task's newest events of the given kinds, at most limit of them, oldest first. */
  latestEvents(taskId: number, kinds: readonly string[], limit: number): TaskEvent[] {
    if (kinds.length === 0) return [];
    // One bounded index range per kind, so the read never walks the task's other events.
    const each = `SELECT id, taskId, at, kind, detail FROM (SELECT id, task_id AS taskId, at, kind, detail
         FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id DESC LIMIT ?)`;
    const rows = this.db
      .prepare(kinds.map(() => each).join(" UNION ALL "))
      .all(...kinds.flatMap((kind) => [taskId, kind, limit])) as TaskEvent[];
    return rows
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .reverse();
  }

  /** Up to `limit` events of any task after event `id`, oldest first, for the chat feed. */
  eventsAfter(id: number, limit: number): TaskEvent[] {
    return this.db
      .prepare(
        "SELECT id, task_id AS taskId, at, kind, detail FROM task_events WHERE id > ? ORDER BY id LIMIT ?",
      )
      .all(id, limit) as TaskEvent[];
  }

  /**
   * How many times each of the tasks entered review over its life, by task id. Unlike the rounds
   * the policy caps, an approval at the first review counts.
   */
  reviewEntries(taskIds: readonly number[]): Map<number, number> {
    const rows = this.db
      .prepare(
        `SELECT j.value AS taskId, (SELECT COUNT(*) FROM task_events e
           WHERE e.task_id = j.value AND e.kind = ?) AS entries
         FROM json_each(?) j`,
      )
      .all(stageKind("Reviewing"), JSON.stringify(taskIds)) as {
      taskId: number;
      entries: number;
    }[];
    return new Map(rows.map((row) => [row.taskId, row.entries]));
  }

  /** A task's events before event `id` that moved it into one of `stages`, oldest first. */
  stageEventsBefore(taskId: number, id: number, stages: readonly Stage[]): TaskEvent[] {
    if (stages.length === 0) return [];
    return this.db
      .prepare(
        `SELECT id, task_id AS taskId, at, kind, detail FROM task_events
         WHERE task_id = ? AND id < ? AND kind IN (${stages.map(() => "?").join(", ")}) ORDER BY id`,
      )
      .all(taskId, id, ...stageKinds(stages)) as TaskEvent[];
  }

  /**
   * The newest events. `matches` keeps only the events it accepts, and is
   * applied before `limit` so an older match still counts.
   */
  recentEvents(
    limit = 200,
    repo?: string,
    matches?: (event: RecentEvent) => boolean,
  ): RecentEvent[] {
    const statement = this.db.prepare(
      `SELECT e.id, e.task_id AS taskId, e.at, e.kind, e.detail, c.title, c.repo,
              c.issue_number AS issueNumber
       FROM task_events e JOIN tasks c ON c.id = e.task_id
       WHERE @repo IS NULL OR c.repo = @repo ORDER BY e.id DESC${matches === undefined ? " LIMIT @limit" : ""}`,
    );
    if (matches === undefined) {
      return statement.all({ limit, repo: repo ?? null }) as RecentEvent[];
    }
    // The page matches the text it shows, which is built here in code, so the filter cannot be SQL.
    const found: RecentEvent[] = [];
    for (const row of statement.iterate({ repo: repo ?? null }) as Iterable<RecentEvent>) {
      if (found.length >= limit) break;
      if (matches(row)) found.push(row);
    }
    return found;
  }

  recordReview(review: {
    taskId: number;
    headSha: string;
    reviewer: Provider;
    author: Provider;
    verdict: "approve" | "changes";
    threadId: string;
    /** Findings that do not block, or empty. */
    advisory: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO review_results (task_id, head_sha, reviewer, author, verdict, thread_id, advisory, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        review.taskId,
        review.headSha,
        review.reviewer,
        review.author,
        review.verdict,
        review.threadId,
        review.advisory,
        this.now().toISOString(),
      );
  }

  /** Every review a task's PR got, oldest first: the head it read and its verdict. */
  reviews(taskId: number): ReviewResult[] {
    return this.db
      .prepare(
        `SELECT head_sha AS headSha, verdict, at FROM review_results
         WHERE task_id = ? ORDER BY at`,
      )
      .all(taskId) as unknown as ReviewResult[];
  }

  /** Keeps the "Found, not fixed" items a task's PR body lists at a head in place of the list an earlier head gave, even when empty. */
  recordNotFixed(taskId: number, headSha: string, items: string[]): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO not_fixed (task_id, head_sha, items, at) VALUES (?, ?, ?, ?)",
      )
      .run(taskId, headSha, JSON.stringify(items), this.now().toISOString());
  }

  /** A task's advisory review findings, newest first, and the latest "Found, not fixed" list its PR body gave, unless it is empty. */
  openNotes(taskId: number): { advisory: AdvisoryFindings[]; notFixed: NotFixed | undefined } {
    const advisory = this.db
      .prepare(
        `SELECT task_id, head_sha, advisory, at FROM review_results
         WHERE task_id = ? AND advisory <> '' ORDER BY at DESC`,
      )
      .all(taskId) as AdvisoryRow[];
    const notFixed = this.db
      .prepare("SELECT task_id, head_sha, items, at FROM not_fixed WHERE task_id = ?")
      .get(taskId) as NotFixedRow | undefined;
    return {
      advisory: advisory.map(advisoryOf),
      notFixed:
        notFixed === undefined || notFixed.items === "[]" ? undefined : notFixedOf(notFixed),
    };
  }

  /** The latest advisory review findings and tasks' current "Found, not fixed" lists, at most `limit` of each. */
  recentOpenNotes(limit: number): {
    advisory: OpenNote<AdvisoryFindings>[];
    notFixed: OpenNote<NotFixed>[];
  } {
    const advisory = this.db
      .prepare(
        `SELECT r.task_id, t.repo, t.title, r.head_sha, r.advisory, r.at
         FROM review_results r JOIN tasks t ON t.id = r.task_id
         WHERE r.advisory <> '' ORDER BY r.at DESC LIMIT ?`,
      )
      .all(limit) as (AdvisoryRow & TaskNames)[];
    const notFixed = this.db
      .prepare(
        `SELECT n.task_id, t.repo, t.title, n.head_sha, n.items, n.at
         FROM not_fixed n JOIN tasks t ON t.id = n.task_id
         WHERE n.items <> '[]' ORDER BY n.at DESC LIMIT ?`,
      )
      .all(limit) as (NotFixedRow & TaskNames)[];
    return {
      advisory: advisory.map((row) => ({ ...advisoryOf(row), repo: row.repo, title: row.title })),
      notFixed: notFixed.map((row) => ({ ...notFixedOf(row), repo: row.repo, title: row.title })),
    };
  }

  /**
   * Whether a review thread approved exactly this head commit. The Review job may run on the
   * same provider as the author, so a review counts whichever provider gave it.
   */
  approvedAt(taskId: number, headSha: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM review_results WHERE task_id = ? AND head_sha = ? AND verdict = 'approve'
         ORDER BY at DESC LIMIT 1`,
      )
      .get(taskId, headSha);
    return row !== undefined;
  }

  recordMerge(
    repo: string,
    prNumber: number,
    mergeSha: string,
    taskId: number,
    revert: boolean,
    /** Merged by someone else; recorded so a revert still counts, never as Hephaestus's merge. */
    foreign = false,
    /** The PR's title, which the changelog report lists, and its size, which Analytics sums. */
    pr: { title?: string; size?: PrSize | null } = {},
  ): void {
    const size = pr.size ?? null;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO merges (repo, pr_number, merge_sha, task_id, revert, foreign_merge, title,
           additions, deletions, changed_files, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        repo,
        prNumber,
        mergeSha,
        taskId,
        revert ? 1 : 0,
        foreign ? 1 : 0,
        pr.title ?? null,
        size?.additions ?? null,
        size?.deletions ?? null,
        size?.files ?? null,
        this.now().toISOString(),
      );
  }

  /** Revert PRs that merged, by Hephaestus or anyone else, which is when a revert is complete. */
  revertCount(): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM merges WHERE revert = 1").get() as { n: number }
    ).n;
  }

  /** Records a revert PR someone else merged, with its audit event, in one write. */
  recordForeignRevert(repo: string, prNumber: number, mergeSha: string, taskId: number): void {
    transaction(this.db, () => {
      this.recordMerge(repo, prNumber, mergeSha, taskId, true, true);
      this.event(
        taskId,
        "foreign-merge",
        `revert PR #${String(prNumber)} merged outside Hephaestus`,
      );
    });
  }

  /** When the PR's merge was recorded, or null when none is. Unlike a task's update time, a later change does not move it. */
  mergedAt(repo: string, prNumber: number | null): string | null {
    if (prNumber === null) return null;
    const row = this.db
      .prepare("SELECT at FROM merges WHERE repo = ? AND pr_number = ?")
      .get(repo, prNumber) as { at: string } | undefined;
    return row?.at ?? null;
  }

  /** Whether any merge of the PR is recorded, by Hephaestus or anyone else. */
  hasMerge(repo: string, prNumber: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM merges WHERE repo = ? AND pr_number = ?")
        .get(repo, prNumber) !== undefined
    );
  }

  mergedByHephaestus(repo: string, prNumber: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM merges WHERE repo = ? AND pr_number = ? AND foreign_merge = 0")
        .get(repo, prNumber) !== undefined
    );
  }

  /** `kind` is `escalation` for a task handed to the owner, which Home already lists. */
  notify(text: string, taskId: number | null = null, kind: "info" | "escalation" = "info"): void {
    this.db
      .prepare("INSERT INTO notifications (at, task_id, text, kind) VALUES (?, ?, ?, ?)")
      .run(this.now().toISOString(), taskId, text, kind);
  }

  /** Undismissed notifications, newest first. With `repo`, those about no task or one of its tasks. */
  notifications(
    repo?: string,
  ): { id: number; at: string; taskId: number | null; text: string; kind: string }[] {
    return this.db
      .prepare(
        `SELECT id, at, task_id AS taskId, text, kind FROM notifications
         WHERE dismissed = 0
           AND (@repo IS NULL OR task_id IS NULL OR task_id IN (SELECT id FROM tasks WHERE repo = @repo))
         ORDER BY id DESC`,
      )
      .all({ repo: repo ?? null }) as {
      id: number;
      at: string;
      taskId: number | null;
      text: string;
      kind: string;
    }[];
  }

  /**
   * The newest notifications, dismissed or not, for the Activity page. With `repo`, only those
   * about one of that project's tasks; `text` keeps those whose text contains it, ignoring ASCII
   * case.
   */
  recentNotifications(
    limit = 200,
    repo?: string,
    text?: string,
  ): { at: string; taskId: number | null; text: string }[] {
    return this.db
      .prepare(
        `SELECT at, task_id AS taskId, text FROM notifications
           WHERE (@repo IS NULL OR task_id IN (SELECT id FROM tasks WHERE repo = @repo))
             AND (@text IS NULL OR instr(lower(text), lower(@text)) > 0)
           ORDER BY id DESC LIMIT @limit`,
      )
      .all({ limit, repo: repo ?? null, text: text ?? null }) as {
      at: string;
      taskId: number | null;
      text: string;
    }[];
  }

  dismissNotification(id: number): void {
    this.db.prepare("UPDATE notifications SET dismissed = 1 WHERE id = ?").run(id);
  }
}

/**
 * A task's name in refs and branches outside Hephaestus, scoped to this
 * install: task ids restart at 1 after a reinstall, and a bare
 * `factory/task-1` would collide with the last install's branch on GitHub.
 */
export function taskRef(install: string, taskId: number): string {
  return `${installPrefix(install)}-task-${String(taskId)}`;
}

/** The evidence ref a task's engineer is told to push to. */
export function evidenceRef(install: string, taskId: number): string {
  return `hephaestus/evidence/${taskRef(install, taskId)}`;
}

interface AdvisoryRow {
  task_id: number;
  head_sha: string;
  advisory: string;
  at: string;
}

interface NotFixedRow {
  task_id: number;
  head_sha: string;
  items: string;
  at: string;
}

interface TaskNames {
  repo: string;
  title: string;
}

function advisoryOf(row: AdvisoryRow): AdvisoryFindings {
  return { taskId: row.task_id, headSha: row.head_sha, findings: row.advisory, at: row.at };
}

function notFixedOf(row: NotFixedRow): NotFixed {
  return {
    taskId: row.task_id,
    headSha: row.head_sha,
    items: JSON.parse(row.items) as string[],
    at: row.at,
  };
}
