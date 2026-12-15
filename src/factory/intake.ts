import { type Database, transaction } from "../store.js";
import { ThreadEvents } from "../t3/events.js";
import {
  projectFor,
  projectKey,
  repoKey,
  sameRepo,
  type FactoryConfig,
} from "../config/document.js";
import { NotAFactoryProjectError } from "./projects.js";
import { pauseParkNote, type FactoryPause } from "./pause.js";
import { resolvePolicy } from "../config/policy.js";
import { projectAudits, type AuditAdmission } from "../config/audit.js";
import type { CreatedTask, FactoryBoard } from "../hermes/board.js";
import {
  deferralNote,
  finishedSql,
  sameText,
  unfinishedSql,
  type IssueAncestor,
  type IssueText,
  type Task,
  type TaskStore,
} from "./tasks.js";
import {
  readAttachments,
  recordAttachments,
  withAttachments,
  type StoredAttachment,
} from "./attachments.js";
import {
  OPEN_ISSUES_LIMIT,
  type GitHub,
  type Issue,
  type IssueLinks,
  type IssueRef,
  type OpenIssue,
  type SubIssue,
} from "./github.js";

/** Issues missing from the open lists that one poll reads on their own, split among the projects; each gets at least one. */
const LOOKUPS_PER_POLL = 10;

/** Deeper than GitHub nests sub-issues, which is 8 levels, so a walk down a tree always ends. */
const MAX_TREE_DEPTH = 10;

/** How long a filing whose outcome is unknown is looked for among the open issues. */
const PENDING_FILING_MS = 7 * 24 * 60 * 60 * 1000;

/** A parent with fewer open sub-issues keeps its task, which still holds the work they leave out. */
const SPLIT_PARTS = 2;

interface PendingRow {
  title: string;
  body: string;
  filed_by: string;
  audit: string | null;
  attachments: string;
  hold_merge: number;
  created_at: string;
  parent: number | null;
}

/** What one stored attachment's upload returned, as a pending filing keeps it. */
interface PendingAttachment {
  path: string;
  name: string;
  commit: string;
  sha256: string;
  bytes: number;
}

interface Candidate {
  number: number;
  state: IssueState;
  closed: number;
  taskId: number | null;
  startedAt: string | null;
  stage: string | null;
  /** 1 when the issue's task is unfinished and keeps its issue's text, which GitHub's text is compared with. */
  keeps: number;
  container: number;
}

/** How the factory names an issue in its maps and sets: GitHub ignores the case of a repo's name. */
export function issueKey(ref: { repo: string; number: number }): string {
  return `${repoKey(ref.repo)}#${String(ref.number)}`;
}

/** How a message names an issue: its repo as given, then its number. */
export function issueLabel(ref: { repo: string; number: number }): string {
  return `${ref.repo}#${String(ref.number)}`;
}

/** An admitted issue's task that no thread has started, which closing the issue abandons. */
function unstarted(row: Pick<Candidate, "taskId" | "startedAt" | "stage">): boolean {
  return (
    row.taskId !== null &&
    row.startedAt === null &&
    ["Admitted", "Queued", "Implementing", "Escalated"].includes(row.stage ?? "")
  );
}

type IssueState = "admitted" | "awaiting-owner" | "rejected";

export interface TrackedIssue {
  repo: string;
  number: number;
  title: string;
  author: string;
  provenance: "factory" | "external";
  filedBy: string | null;
  /** The name of the audit that filed it, for a finding. */
  audit: string | null;
  /** The task admission creates holds its PR for the owner's merge approval. */
  holdMerge: boolean;
  state: IssueState;
  taskId: number | null;
  /** Closed on GitHub while it waited for the owner; it returns to the queue if reopened. */
  closed: boolean;
  /** The body as intake last read it while the issue waited for the owner; null until read. */
  body: string | null;
  /** The issue this one is a sub-issue of, as the open list last gave it. */
  parent: IssueRef | null;
  /** Whether the issue has sub-issues, as the open list last gave it. */
  container: boolean;
  /** The issues that block this one, as the open list last gave them. */
  blockedBy: OpenIssue["blockedBy"];
  createdAt: string;
}

/**
 * An issue a role filed. With a parent, linked says whether it is under that parent yet, and
 * split whether the parent has enough open sub-issues that its own task gives way to them.
 */
type FiledIssue = TrackedIssue & { linked?: boolean; split?: boolean };

/** An issue directly under another: tracked by intake, on its sub-issue list, or both. */
type IssueChild = { tracked: TrackedIssue; sub?: SubIssue } | { sub: SubIssue };

/**
 * Where an issue in a waiting tree stands for Hephaestus: an issue that waits on Triage with it; a
 * factory-filed issue that waits for admission; admitted, rejected, or closed; open in a repo that
 * is not a factory project; open in a factory project that intake has not read; or tracked under a
 * sub-issue in a repo that is not a factory project, which breaks intake's links, so it heads a
 * tree of its own.
 */
export type TreeStatus =
  | "waiting"
  | "filed"
  | "admitted"
  | "rejected"
  | "closed"
  | "not-workable"
  | "not-read"
  | "own-tree";

/** An issue in an issue tree below its top issue, with where it sits and its text. */
export interface IssueTreeMember extends IssueRef {
  parent: IssueRef;
  /** How many levels below the top issue it is: 1 for a direct sub-issue. */
  depth: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  status: TreeStatus;
}

/** A leaf issue in an issue tree, for the Work page's progress of its container issue. */
export interface TreeLeaf extends IssueRef {
  title: string;
  closed: boolean;
  taskId: number | null;
}

/** What a finding's record holds as filedBy: the role that files it. */
const AUDIT_FILER = "auditor";

/** A factory-filed issue an audit filed. */
export function isAuditFinding(issue: Pick<TrackedIssue, "provenance" | "filedBy">): boolean {
  return issue.provenance === "factory" && issue.filedBy === AUDIT_FILER;
}

/**
 * An issue that waits for the owner on Triage: an outside issue or an audit finding. Triage
 * lists these, and the screener reads them.
 */
export function waitsOnTriage(issue: TrackedIssue): boolean {
  return (
    (issue.provenance === "external" || isAuditFinding(issue)) &&
    issue.state === "awaiting-owner" &&
    !issue.closed
  );
}

/** An issue Triage lists: one that waits on Triage in a repo that is a factory project now. */
function onTriage(issue: TrackedIssue, projects: FactoryConfig["projects"] | undefined): boolean {
  return waitsOnTriage(issue) && projectFor(projects, issue.repo) !== undefined;
}

/** {@link waitsOnTriage} as SQL over `issues`, under the alias `table` when one is given. */
function waitsOnTriageSql(table?: string): string {
  const column = (name: string): string => (table === undefined ? name : `${table}.${name}`);
  return `(${column("provenance")} = 'external' OR (${column("provenance")} = 'factory' AND ${column("filed_by")} = '${AUDIT_FILER}')) AND ${column("state")} = 'awaiting-owner' AND ${column("closed")} = 0`;
}

/**
 * The note for a sub-issue's board task when an issue above it has a started task: that task
 * keeps running, so the lead decides how the sub-issues fit with it.
 */
function startedNote(above: IssueRef, taskId: number, under: readonly IssueRef[]): string {
  return `Issue ${issueLabel(above)} gained new sub-issues after task ${String(taskId)} started work on it: ${under.map(issueLabel).join(", ")}. Task ${String(taskId)} keeps running, and each new sub-issue without sub-issues of its own gets its own task. Decide how this one fits with it.`;
}

/** A title as filing compares it with open issues: in lower case, with its spacing collapsed. */
export function titleKey(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

/** {@link waitsOnTriage} as SQL on the issues table, for queries that pick those issues in the database. */
export const WAITING_SQL = waitsOnTriageSql();

/**
 * An issue that heads a waiting issue tree, as SQL on the issues table: its parent does not wait
 * on Triage too. {@link treeTops} of the issues that wait gives the same issues.
 */
export const WAITING_TOP_SQL = `${WAITING_SQL} AND NOT EXISTS (SELECT 1 FROM issues p
  WHERE p.repo = issues.parent_repo COLLATE NOCASE AND p.number = issues.parent_number
    AND ${waitsOnTriageSql("p")})`;

/**
 * The issues of a set that head a tree within it: those whose parent is not itself in the set.
 * Triage lists each waiting tree once, under its top issue, and Work each container tree.
 */
export function treeTops<T extends TrackedIssue>(issues: readonly T[]): T[] {
  const keys = new Set(issues.map(issueKey));
  return issues.filter((issue) => issue.parent === null || !keys.has(issueKey(issue.parent)));
}

/**
 * The top of the tree an issue is in, going up its parent links while `find` gives the parent:
 * the issue itself when `find` gives none.
 */
export function topOf(
  issue: TrackedIssue,
  find: (parent: IssueRef) => TrackedIssue | undefined,
): TrackedIssue {
  let top = issue;
  for (let depth = 0; depth < MAX_TREE_DEPTH && top.parent !== null; depth++) {
    const above = find(top.parent);
    if (above === undefined) break;
    top = above;
  }
  return top;
}

/** One issue a walk down a tree reaches, with the issues under it, read only when asked for. */
interface TreeNode {
  ref: IssueRef;
  /** The issue above, as the walk reached it; undefined under the issue the walk starts from. */
  above: TreeNode | undefined;
  depth: number;
  tracked: TrackedIssue | undefined;
  sub: SubIssue | undefined;
  /** The title intake last read: from the sub-issue list that holds it when one does. */
  title: string;
  children: () => IssueChild[];
}

/** What admission does on the Hermes board; absent when the factory Hermes root is not set up. */
type Board = Pick<FactoryBoard, "createTasks" | "park" | "holdWaiting">;

/** An admitted task that needs its board task, and the notes that task carries. */
interface Boarding {
  taskId: number;
  issue: IssueRef & { title: string };
  /** Added to the board task's body. */
  note: string | undefined;
  /** Why the task is deferred; its board task is created parked with this note. */
  park: string | undefined;
  /** Whether `park` is a pause's, which the pipeline ends when the pause does. */
  pauseParked?: boolean;
}

interface IntakeOptions {
  db: Database;
  tasks: TaskStore;
  github: Pick<
    GitHub,
    | "createIssue"
    | "commentOnIssue"
    | "openIssues"
    | "issue"
    | "issueBatch"
    | "storeAttachments"
    | "setIssueState"
    | "subIssueLists"
    | "checkParent"
    | "addSubIssue"
  >;
  /** The config in force: the deployed version. */
  config: () => FactoryConfig | undefined;
  board?: () => Board | undefined;
  /** The factory's and each project's pause; a held task's board task is created parked. */
  pause?: Pick<FactoryPause, "check">;
  /** Abandons a task through the pipeline, so it cannot race a launch for the same task. */
  abandon?: (taskId: number, reason: string) => Promise<unknown>;
  now?: () => Date;
}

/** What the owner asks for on GitHub when rejecting an issue. Hephaestus writes nothing unless asked. */
interface RejectOptions {
  reason?: string;
  /** Posts the reason as a comment on the issue; only a reason with text is posted. */
  comment?: boolean;
  /** Closes the issue on GitHub as not planned. */
  close?: boolean;
}

/** The rejection is recorded, but a comment or close the owner asked for failed on GitHub. */
export class RejectedWithoutGitHubError extends Error {
  constructor(
    repo: string,
    number: number,
    readonly failed: readonly ("comment" | "close")[],
  ) {
    super(
      `${issueLabel({ repo, number })} is rejected, but GitHub refused the ${failed.join(" and the ")}.`,
    );
  }
}

interface Row {
  repo: string;
  number: number;
  title: string;
  author: string;
  provenance: "factory" | "external";
  filed_by: string | null;
  audit: string | null;
  hold_merge: number;
  state: IssueState;
  task_id: number | null;
  closed: number;
  body: string | null;
  parent_repo: string | null;
  parent_number: number | null;
  container: number;
  blocked_by: string;
  created_at: string;
}

function toIssue(row: Row): TrackedIssue {
  return {
    repo: row.repo,
    number: row.number,
    title: row.title,
    author: row.author,
    provenance: row.provenance,
    filedBy: row.filed_by,
    audit: row.audit,
    holdMerge: row.hold_merge === 1,
    state: row.state,
    taskId: row.task_id,
    closed: row.closed === 1,
    body: row.body,
    parent:
      row.parent_repo === null || row.parent_number === null
        ? null
        : { repo: row.parent_repo, number: row.parent_number },
    container: row.container === 1,
    blockedBy: JSON.parse(row.blocked_by) as OpenIssue["blockedBy"],
    createdAt: row.created_at,
  };
}

/** The issue intake tracks under a repo, in any case, and number. */
export function trackedIssue(db: Database, repo: string, number: number): TrackedIssue | undefined {
  const row = db
    .prepare("SELECT * FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?")
    .get(repo, number) as Row | undefined;
  return row === undefined ? undefined : toIssue(row);
}

/**
 * Decides which GitHub issues the factory may work on. An issue Hephaestus
 * filed through `file_issue` is admitted when it is filed; any other issue
 * waits for the owner. Every admitted issue gets a task.
 */
export class Intake {
  private readonly now: () => Date;
  /** Serializes filing and polling, so a poll never records a just-filed issue as external. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: IntakeOptions) {
    this.now = options.now ?? (() => new Date());
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private get db(): Database {
    return this.options.db;
  }

  issue(repo: string, number: number): TrackedIssue | undefined {
    return trackedIssue(this.db, repo, number);
  }

  issues(states?: readonly IssueState[]): TrackedIssue[] {
    const rows =
      states === undefined
        ? (this.db.prepare("SELECT * FROM issues ORDER BY created_at DESC").all() as Row[])
        : (this.db
            .prepare(
              `SELECT * FROM issues WHERE state IN (${states.map(() => "?").join(", ")}) AND closed = 0
               ORDER BY created_at DESC`,
            )
            .all(...states) as Row[]);
    return rows.map(toIssue);
  }

  /**
   * The issues that wait on Triage, in repos that are factory projects now. A removed project's
   * issues stay recorded, so they wait again once the project is added back.
   */
  waiting(): TrackedIssue[] {
    const projects = this.options.config()?.projects;
    return this.issues(["awaiting-owner"]).filter((issue) => onTriage(issue, projects));
  }

  private policy(repo: string): ReturnType<typeof resolvePolicy> {
    const project = projectFor(this.options.config()?.projects, repo);
    if (project === undefined) throw new NotAFactoryProjectError(repo);
    return resolvePolicy(project.policy);
  }

  /**
   * Files an issue for a factory role and admits it.
   * Attachments are paths of files in the role's chat cache: every one is checked before anything is
   * written, then committed to the repo's attachments branch, and the issue
   * body links them. A failure leaves no issue. With `parent`, an issue of the same repo checked
   * before anything is written, the filed issue is put under it as a sub-issue before it is
   * admitted; a link that fails is tried again on each poll.
   */
  fileIssue(
    role: string,
    repo: string,
    title: string,
    body: string,
    attachments: readonly string[] = [],
    /** The only folders attachments may come from: the calling role's chat media caches. */
    attachmentRoots: readonly string[] = [],
    /** Holds the PR of the issue's task for the owner's merge approval. */
    holdMerge = false,
    parent?: number,
  ): Promise<FiledIssue> {
    return this.serial(() =>
      this.file(role, repo, title, body, attachments, attachmentRoots, holdMerge, parent),
    );
  }

  /**
   * Files a finding of the audit named audit, which waits for the owner on Triage unless the
   * audit admits its findings when they are filed. A retry of a filing whose reply was lost
   * returns the issue that filing created. Otherwise it refuses a title that an open issue of the
   * project already has, in any case or spacing.
   */
  fileFinding(
    repo: string,
    audit: string,
    title: string,
    body: string,
    /** The run lost the reply of an earlier filing of this title. */
    retry = false,
  ): Promise<TrackedIssue> {
    return this.serial(async () => {
      repo = projectKey(this.options.config()?.projects, repo) ?? repo;
      this.policy(repo);
      const issues = await this.options.github.openIssues(repo);
      // Before the title check, which would refuse the issue the lost filing created.
      if (this.pendingTitle(repo, title)) {
        const { found } = await this.settlePending(repo, issues, title);
        const earlier = found === undefined ? undefined : this.issue(repo, found);
        if (earlier !== undefined) return earlier;
      }
      const key = titleKey(title);
      const open = issues.find((issue) => titleKey(issue.title) === key);
      // A poll may already have recorded what the lost filing created.
      const recorded = open === undefined ? undefined : this.issue(repo, open.number);
      if (retry && recorded !== undefined && isAuditFinding(recorded) && recorded.title === title) {
        return recorded;
      }
      if (open !== undefined) {
        throw new Error(
          `Open issue #${String(open.number)} already has this title, so nothing was filed.`,
        );
      }
      return this.file(AUDIT_FILER, repo, title, body, [], [], false, undefined, issues, audit);
    });
  }

  private async file(
    role: string,
    repo: string,
    title: string,
    body: string,
    attachments: readonly string[] = [],
    attachmentRoots: readonly string[] = [],
    holdMerge = false,
    parent?: number,
    /** The open issues, when the caller has just listed them. */
    listed?: readonly OpenIssue[],
    /** The audit that files a finding. */
    audit?: string,
  ): Promise<FiledIssue> {
    // The config's spelling, so the same repo under another casing shares its record.
    repo = projectKey(this.options.config()?.projects, repo) ?? repo;
    this.policy(repo);
    if (parent !== undefined) await this.options.github.checkParent(repo, parent);
    let stored: StoredAttachment[] = [];
    if (attachments.length > 0) {
      const files = await readAttachments(attachments, attachmentRoots);
      const commits = await this.options.github.storeAttachments(repo, files);
      stored = files.map((attachment, index) => ({ attachment, commit: commits[index] ?? "" }));
      body = withAttachments(repo, body, stored);
    }
    // An earlier filing of this title whose reply was lost may have created the issue already.
    if (this.pendingTitle(repo, title)) {
      const open = listed ?? (await this.options.github.openIssues(repo));
      const { found, parts } = await this.settlePending(repo, open, title);
      const earlier = found === undefined ? undefined : this.issue(repo, found);
      if (earlier !== undefined) {
        if (parent === undefined) return earlier;
        const above = { repo, number: parent };
        if (earlier.parent === null || issueKey(earlier.parent) !== issueKey(above)) {
          return { ...earlier, linked: false };
        }
        const count =
          parts.get(issueKey(above)) ?? (await this.applySplits([above])).get(issueKey(above));
        return { ...earlier, linked: true, split: (count ?? 0) >= SPLIT_PARTS };
      }
    }
    // Kept until the issue is recorded, so one GitHub creates though its reply is lost is
    // still found as factory-filed on the next poll.
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pending_issues (repo, title, body, filed_by, audit, attachments, hold_merge, created_at, parent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        repo,
        title,
        body,
        role,
        audit ?? null,
        JSON.stringify(
          stored.map(({ attachment, commit }): PendingAttachment => ({
            path: attachment.path,
            name: attachment.name,
            commit,
            sha256: attachment.sha256,
            bytes: attachment.data.length,
          })),
        ),
        holdMerge ? 1 : 0,
        this.now().toISOString(),
        parent ?? null,
      );
    const number = await this.options.github.createIssue(repo, title, body);
    transaction(this.db, () => {
      this.record({
        repo,
        number,
        title,
        author: "hephaestus",
        provenance: "factory",
        filedBy: role,
        audit: audit ?? null,
        holdMerge,
      });
      // Before admission gives the issue a task, so no engineer starts without them.
      recordAttachments(this.db, repo, number, stored);
      this.keepParentToLink(repo, number, parent ?? null);
      this.dropPending(repo, title);
    });
    // Before admission, so the task gets the parent's text.
    const linkedTo = await this.linkParent(repo, number);
    const parts =
      linkedTo === undefined
        ? undefined
        : (await this.applySplits([{ repo, number: linkedTo }])).get(
            issueKey({ repo, number: linkedTo }),
          );
    await this.admitFiled(repo, number, { title, body });
    const issue = this.issue(repo, number);
    if (issue === undefined) throw new Error(`Issue ${repo}#${String(number)} was not recorded.`);
    if (parent === undefined) return issue;
    return parts === undefined
      ? { ...issue, linked: false }
      : { ...issue, linked: true, split: parts >= SPLIT_PARTS };
  }

  /**
   * Comments on an existing issue of a factory project and returns the comment's URL. It only
   * posts: it records no issue and makes no task, so it skips the admission path and the
   * queue that filing uses.
   */
  async commentOnIssue(repo: string, number: number, body: string): Promise<string> {
    repo = projectKey(this.options.config()?.projects, repo) ?? repo;
    this.policy(repo);
    if (body.trim() === "") throw new Error("A comment needs text; the body is empty.");
    return this.options.github.commentOnIssue(repo, number, body);
  }

  /**
   * Records open issues nobody has seen, settles the trees they form, and tries again the board
   * tasks that could not be created.
   */
  poll(): Promise<void> {
    return this.serial(async () => {
      const repos = Object.keys(this.options.config()?.projects ?? {});
      // Projects run side by side, so a slow list or read in one delays nothing in another,
      // and each has its own share of the reads, so none goes without.
      const share = Math.max(1, Math.floor(LOOKUPS_PER_POLL / Math.max(1, repos.length)));
      await Promise.all(
        repos.map(async (repo) => {
          try {
            await this.pollRepo(repo, share);
          } catch (error) {
            console.error(`Polling the issues of ${repo} failed`, error);
          }
        }),
      );
      await this.linkParents();
      await this.settleTrees();
      await this.retryBoardTasks();
      await this.closeFinishedContainers(await this.readSubIssueLists());
    });
  }

  private async pollRepo(repo: string, reads: number): Promise<void> {
    const open = await this.options.github.openIssues(repo);
    // Before anything is recorded as external, so a filing whose reply was lost is found as ours.
    const linked = new Set<number>();
    await this.settlePending(repo, open, undefined, linked);
    for (const issue of open) {
      if (this.issue(repo, issue.number) !== undefined) continue;
      this.record({
        repo,
        number: issue.number,
        title: issue.title,
        author: issue.author,
        provenance: "external",
        filedBy: null,
        audit: null,
        holdMerge: false,
      });
    }
    // The list was read before those links were made, so it would undo them.
    this.recordLinks(
      repo,
      open.filter((issue) => !linked.has(issue.number)),
    );
    this.recordWaitingText(repo, open);
    this.options.tasks.recordGitHubText(repo, open);
    await this.reconcile(repo, new Set(open.map((issue) => issue.number)), reads);
  }

  /**
   * Keeps each listed issue's parent, container flag, and blockers as GitHub has them now. A repo
   * that is a factory project takes the config's spelling, so its issues are found by either.
   */
  private recordLinks(repo: string, open: readonly (IssueLinks & { number: number })[]): void {
    const projects = this.options.config()?.projects;
    const spelled = (ref: IssueRef): IssueRef => ({
      ...ref,
      repo: projectKey(projects, ref.repo) ?? ref.repo,
    });
    const write = this.db.prepare(
      `UPDATE issues SET parent_repo = ?, parent_number = ?, container = ?, blocked_by = ?
       WHERE repo = ? COLLATE NOCASE AND number = ?`,
    );
    transaction(this.db, () => {
      for (const issue of open) {
        const parent = issue.parent === null ? null : spelled(issue.parent);
        write.run(
          parent?.repo ?? null,
          parent?.number ?? null,
          issue.container ? 1 : 0,
          JSON.stringify(issue.blockedBy.map((blocker) => ({ ...blocker, ...spelled(blocker) }))),
          repo,
          issue.number,
        );
      }
    });
  }

  /**
   * Keeps the text of each issue that waits for the owner current, for the Triage page, and
   * when GitHub last changed it, which tells the screener's runs to read it again. An admitted
   * container issue's text is kept current too, since a leaf issue admitted under it later keeps
   * the text of the issues above it as they are then; the links are recorded first, so an issue
   * that just gained sub-issues counts.
   */
  private recordWaitingText(repo: string, open: readonly Issue[]): void {
    const write = this.db.prepare(
      `UPDATE issues SET title = ?, body = ?, github_updated_at = coalesce(?, github_updated_at)
       WHERE repo = ? COLLATE NOCASE AND number = ? AND state = 'awaiting-owner'`,
    );
    const writeContainer = this.db.prepare(
      `UPDATE issues SET title = ?, body = ?
       WHERE repo = ? COLLATE NOCASE AND number = ? AND state = 'admitted' AND container = 1`,
    );
    transaction(this.db, () => {
      for (const issue of open) {
        write.run(issue.title, issue.body, issue.updatedAt ?? null, repo, issue.number);
        writeContainer.run(issue.title, issue.body, repo, issue.number);
      }
    });
  }

  private keepParentToLink(repo: string, number: number, parent: number | null): void {
    if (parent === null) return;
    this.db
      .prepare("UPDATE issues SET link_parent = ? WHERE repo = ? COLLATE NOCASE AND number = ?")
      .run(parent, repo, number);
  }

  /**
   * Puts a filed issue under the parent its filing named, and records the link and the parent as
   * a container issue at once, as the next poll would read them. An issue that already has a
   * parent is left as it is, since GitHub gives an issue one parent. A failure is logged and
   * tried again on the next poll. Returns the parent's number when it linked the issue; the
   * caller passes it to {@link applySplits}.
   */
  private async linkParent(repo: string, number: number): Promise<number | undefined> {
    const row = this.db
      .prepare(
        `SELECT link_parent AS link, parent_number AS current FROM issues
         WHERE repo = ? COLLATE NOCASE AND number = ?`,
      )
      .get(repo, number) as { link: number | null; current: number | null } | undefined;
    if (row?.link === null || row?.link === undefined) return undefined;
    const done = this.db.prepare(
      "UPDATE issues SET link_parent = NULL WHERE repo = ? COLLATE NOCASE AND number = ?",
    );
    if (row.current !== null) {
      done.run(repo, number);
      return undefined;
    }
    try {
      await this.options.github.addSubIssue(repo, row.link, number);
    } catch (error) {
      console.error(
        `Putting ${repo}#${String(number)} under #${String(row.link)} failed; the next poll tries again`,
        error,
      );
      return undefined;
    }
    const parent = row.link;
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE issues SET parent_repo = ?, parent_number = ?, link_parent = NULL
           WHERE repo = ? COLLATE NOCASE AND number = ?`,
        )
        .run(repo, parent, repo, number);
      this.db
        .prepare("UPDATE issues SET container = 1 WHERE repo = ? COLLATE NOCASE AND number = ?")
        .run(repo, parent);
    });
    return parent;
  }

  /**
   * Abandons the unstarted task of each parent that has {@link SPLIT_PARTS} open sub-issues in
   * factory projects, as one read of their sub-issue lists on GitHub counts them, so the task cannot launch before the
   * next poll. When GitHub cannot list them, the open sub-issues intake recorded count instead.
   * Returns each parent's count by its issue key.
   */
  private async applySplits(parents: readonly IssueRef[]): Promise<Map<string, number>> {
    const unique = [...new Map(parents.map((ref) => [issueKey(ref), ref])).values()];
    const counts = new Map<string, number>();
    if (unique.length === 0) return counts;
    try {
      const lists = await this.options.github.subIssueLists(unique);
      const projects = this.options.config()?.projects;
      for (const [key, list] of lists) {
        counts.set(
          key,
          list.filter((sub) => sub.state === "OPEN" && projectFor(projects, sub.repo) !== undefined)
            .length,
        );
      }
    } catch (error) {
      console.error("Listing the sub-issues of split parents failed", error);
    }
    const unread = unique.filter((ref) => !counts.has(issueKey(ref)));
    if (unread.length > 0) {
      const rows = this.db
        .prepare(
          `SELECT i.parent_repo AS repo, i.parent_number AS number
           FROM json_each(?) p JOIN issues i
             ON i.parent_repo = p.value ->> '$.repo' COLLATE NOCASE
             AND i.parent_number = p.value ->> '$.number'
           WHERE i.closed = 0`,
        )
        .all(JSON.stringify(unread)) as IssueRef[];
      for (const ref of unread) counts.set(issueKey(ref), 0);
      for (const row of rows) counts.set(issueKey(row), (counts.get(issueKey(row)) ?? 0) + 1);
    }
    for (const ref of unique) {
      if ((counts.get(issueKey(ref)) ?? 0) < SPLIT_PARTS) continue;
      const above = this.issue(ref.repo, ref.number);
      if (above?.state !== "admitted" || above.taskId === null) continue;
      try {
        await this.abandonUnstarted(
          above.taskId,
          "the issue gained sub-issues before work started, and each sub-issue gets its own task",
        );
      } catch (error) {
        // settleTrees tries again on the next poll.
        console.error(`Abandoning the task of ${ref.repo}#${String(ref.number)} failed`, error);
      }
    }
    return counts;
  }

  /**
   * Tries again each link to a parent that failed when its issue was filed, in a repo that is
   * still a factory project. A link still not made a week after the filing is given up, like a
   * pending filing, since GitHub keeps refusing it.
   */
  private async linkParents(): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT repo, number, created_at AS createdAt FROM issues WHERE link_parent IS NOT NULL
         ORDER BY read_order`,
      )
      .all() as (IssueRef & { createdAt: string })[];
    const projects = this.options.config()?.projects;
    const parents: IssueRef[] = [];
    for (const row of rows) {
      if (projectFor(projects, row.repo) === undefined) continue;
      if (this.now().getTime() - Date.parse(row.createdAt) > PENDING_FILING_MS) {
        console.error(
          `Gave up putting ${row.repo}#${String(row.number)} under its parent a week after filing`,
        );
        this.db
          .prepare(
            "UPDATE issues SET link_parent = NULL WHERE repo = ? COLLATE NOCASE AND number = ?",
          )
          .run(row.repo, row.number);
        continue;
      }
      const parent = await this.linkParent(row.repo, row.number);
      if (parent !== undefined) parents.push({ repo: row.repo, number: parent });
    }
    await this.applySplits(parents);
  }

  /**
   * For each filing, the factory issues `filedBy` filed on its repo with its title and the body
   * their task keeps, oldest first, so a caller whose filing lost its reply can find the issue a
   * poll recorded and admitted for it.
   */
  filedMatching(
    filedBy: string,
    filings: readonly { repo: string; title: string; body: string }[],
  ): TrackedIssue[][] {
    if (filings.length === 0) return [];
    const titles = [...new Set(filings.map((filing) => filing.title))];
    const rows = this.db
      .prepare(
        `SELECT i.repo, i.number, i.title, i.author, i.provenance, i.filed_by, i.hold_merge, i.state,
           i.task_id, i.closed, i.body, i.parent_repo, i.parent_number, i.container, i.blocked_by,
           i.created_at, t.issue_body AS kept_body
         FROM issues i LEFT JOIN tasks t ON t.id = i.task_id
         WHERE i.filed_by = ? AND i.provenance = 'factory'
           AND i.title IN (${titles.map(() => "?").join(", ")})`,
      )
      .all(filedBy, ...titles) as (Row & { kept_body: string | null })[];
    rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.number - b.number);
    return filings.map((filing) =>
      rows
        .filter(
          (row) =>
            sameRepo(row.repo, filing.repo) &&
            row.title === filing.title &&
            row.kept_body !== null &&
            sameText(row.kept_body, filing.body),
        )
        .map(toIssue),
    );
  }

  /**
   * Whether a filing of this title waits to be found on GitHub, as one does whose reply was
   * lost, so GitHub may hold an issue for it.
   */
  pendingFiling(repo: string, title: string): boolean {
    return this.pendingTitle(repo, title);
  }

  private pendingTitle(repo: string, title: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM pending_issues WHERE repo = ? COLLATE NOCASE AND title = ?")
        .get(repo, title) !== undefined
    );
  }

  private dropPending(repo: string, title: string): void {
    this.db
      .prepare("DELETE FROM pending_issues WHERE repo = ? COLLATE NOCASE AND title = ?")
      .run(repo, title);
  }

  /**
   * Records as factory-filed each open issue that matches a pending filing by title and
   * body, the oldest such issue first, and admits it as filing would have. A filing that
   * stays unmatched for a week is dropped. Returns the issue found for title, if any, and the
   * open sub-issue count of each parent an issue was put under, from {@link applySplits}.
   */
  private async settlePending(
    repo: string,
    open: readonly OpenIssue[],
    title?: string,
    /** Gets each issue put under its parent here, and that parent. */
    linked = new Set<number>(),
  ): Promise<{ found: number | undefined; parts: Map<string, number> }> {
    const rows = this.db
      .prepare("SELECT * FROM pending_issues WHERE repo = ? COLLATE NOCASE")
      .all(repo) as PendingRow[];
    let found: number | undefined;
    const parents: IssueRef[] = [];
    for (const row of rows) {
      const match = open
        .filter(
          (issue) =>
            issue.title === row.title &&
            sameText(issue.body, row.body) &&
            this.issue(repo, issue.number) === undefined,
        )
        .sort((a, b) => a.number - b.number)[0];
      if (match === undefined) {
        if (this.now().getTime() - Date.parse(row.created_at) > PENDING_FILING_MS) {
          this.dropPending(repo, row.title);
        }
        continue;
      }
      const attachments = JSON.parse(row.attachments) as PendingAttachment[];
      transaction(this.db, () => {
        this.record({
          repo,
          number: match.number,
          title: row.title,
          author: "hephaestus",
          provenance: "factory",
          filedBy: row.filed_by,
          audit: row.audit,
          holdMerge: row.hold_merge === 1,
        });
        const insert = this.db.prepare(
          `INSERT OR IGNORE INTO issue_attachments (repo, number, path, name, commit_sha, sha256, bytes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const file of attachments) {
          insert.run(
            repo,
            match.number,
            file.path,
            file.name,
            file.commit,
            file.sha256,
            file.bytes,
          );
        }
        this.keepParentToLink(repo, match.number, row.parent);
        this.dropPending(repo, row.title);
        // The links as GitHub has them, so a link made before the reply was lost is not made again.
        this.recordLinks(repo, [match]);
      });
      const parent = await this.linkParent(repo, match.number);
      if (parent !== undefined) {
        linked.add(match.number);
        linked.add(parent);
        parents.push({ repo, number: parent });
      }
      await this.admitFiled(repo, match.number, { title: row.title, body: row.body });
      if (row.title === title) found = match.number;
    }
    return { found, parts: await this.applySplits(parents) };
  }

  /**
   * Follows issues the open list leaves out. An admitted issue closed before
   * any thread started has its task abandoned. An issue waiting for the owner leaves the queue while it is closed,
   * and comes back if reopened. A full list may leave out open issues, so
   * missing issues are read on their own, along with every unlisted issue of an unfinished task
   * whose text is compared, closed ones included: a few per poll, in the order they joined the line, to stay well inside
   * GitHub's rate limit.
   */
  private async reconcile(repo: string, open: Set<number>, reads: number): Promise<void> {
    const mark = this.db.prepare(
      "UPDATE issues SET closed = ? WHERE repo = ? COLLATE NOCASE AND number = ?",
    );
    const complete = open.size < OPEN_ISSUES_LIMIT;
    const rows = this.db
      .prepare(
        `SELECT i.number, i.state, i.closed, i.task_id AS taskId, c.started_at AS startedAt, c.stage,
           (c.issue_body IS NOT NULL AND ${unfinishedSql("c.stage")}) AS keeps, i.container
         FROM issues i LEFT JOIN tasks c ON c.id = i.task_id WHERE i.repo = ? COLLATE NOCASE
         AND i.state IN ('admitted', 'awaiting-owner') ORDER BY i.read_order`,
      )
      .all(repo) as Candidate[];
    const candidates: Candidate[] = [];
    for (const row of rows) {
      if (row.state === "admitted") {
        if (open.has(row.number)) {
          // A container issue reopened on GitHub admits what is attached under it again.
          if (row.container === 1 && row.closed === 1) mark.run(0, repo, row.number);
        } else if (
          // An issue the list leaves out, open past its limit or closed, can still be edited while its task runs.
          unstarted(row) ||
          row.keeps === 1 ||
          // Closing a container issue abandons the unstarted tasks under it.
          (row.container === 1 && (row.closed === 0 || !complete))
        ) {
          candidates.push(row);
        }
      } else if (open.has(row.number)) {
        if (row.closed === 1) mark.run(0, repo, row.number);
      } else if (row.closed === 0 || !complete) {
        // From a complete list, an issue already marked closed is settled.
        candidates.push(row);
      }
    }
    const chosen = candidates.slice(0, reads);
    const found = await this.lookup(
      repo,
      chosen.map((candidate) => candidate.number),
    );
    for (const candidate of chosen) {
      try {
        const issue = found.get(issueKey({ repo, number: candidate.number }));
        const state = issue?.state;
        // The open list leaves this issue out, so its own read keeps its links current.
        if (issue !== undefined) this.recordLinks(repo, [issue]);
        if (issue !== undefined && candidate.keeps === 1) {
          this.options.tasks.recordGitHubText(repo, [issue]);
        }
        if (candidate.state !== "admitted") {
          if (issue !== undefined && state === "OPEN") this.recordWaitingText(repo, [issue]);
          if (state === "OPEN" && candidate.closed === 1) mark.run(0, repo, candidate.number);
          if (state === "CLOSED" && candidate.closed === 0) mark.run(1, repo, candidate.number);
        } else if (candidate.container === 1) {
          if (state === "OPEN" && candidate.closed === 1) mark.run(0, repo, candidate.number);
          // A container issue whose own task started may have been closed by that task's PR, so
          // the tasks under it keep going; settleTrees abandons under any other.
          if (state === "CLOSED" && candidate.closed === 0) mark.run(1, repo, candidate.number);
        }
        if (candidate.state === "admitted" && state === "CLOSED" && candidate.taskId !== null) {
          await this.abandonUnstarted(candidate.taskId);
        }
      } catch (error) {
        console.error(`Settling ${repo}#${String(candidate.number)} failed`, error);
      }
    }
  }

  private async abandonUnstarted(
    taskId: number,
    why = "the issue was closed before work started",
  ): Promise<void> {
    // The task may have moved while its issue was read.
    const task = this.options.tasks.get(taskId);
    if (!unstarted({ taskId, startedAt: task.startedAt, stage: task.stage })) return;
    if (new ThreadEvents(this.db).launchPending(taskId)) return;
    if (this.options.abandon !== undefined) {
      await this.options.abandon(taskId, why);
    } else {
      this.options.tasks.transition(taskId, "Abandoned", why, { reason: why });
    }
  }

  /** Abandons each task under a closed container issue that no thread has started. */
  private async abandonUnder(repo: string, number: number): Promise<void> {
    for (const issue of this.descendants(repo, number)) {
      if (issue.taskId === null) continue;
      try {
        await this.abandonUnstarted(
          issue.taskId,
          `container issue ${repo}#${String(number)} was closed before work started`,
        );
      } catch (error) {
        console.error(`Abandoning the task of ${issue.repo}#${String(issue.number)} failed`, error);
      }
    }
  }

  /**
   * The issues under an issue, at any depth, as the parent links intake keeps say: only issues
   * of factory projects, since intake reads no others. The issue itself is left out.
   */
  descendants(repo: string, number: number): TrackedIssue[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree (repo, number, depth) AS (
           SELECT repo, number, 0 FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?
           UNION
           SELECT i.repo, i.number, t.depth + 1 FROM issues i JOIN tree t
             ON i.parent_repo = t.repo COLLATE NOCASE AND i.parent_number = t.number
           WHERE t.depth < ?
         )
         SELECT DISTINCT i.* FROM issues i JOIN tree t ON i.repo = t.repo AND i.number = t.number
         WHERE t.depth > 0 ORDER BY i.created_at, i.repo, i.number`,
      )
      .all(repo, number, MAX_TREE_DEPTH) as Row[];
    return rows.map(toIssue);
  }

  /**
   * Settles the issue trees after a poll. An admitted issue that gained {@link SPLIT_PARTS} open
   * sub-issues intake tracks, before any thread started, has its task abandoned, since each
   * sub-issue gets its own; with one, its task keeps the scope the sub-issue leaves out.
   * Each closed admitted container issue whose own task never started has the unstarted tasks under
   * it abandoned, again on each poll, so one whose launch was pending is abandoned once it is not.
   * Then every issue waiting for the owner under an open admitted container issue is admitted.
   */
  private async settleTrees(): Promise<void> {
    const grown = this.db
      .prepare(
        `SELECT i.repo, i.number, i.task_id AS taskId FROM issues i JOIN tasks c ON c.id = i.task_id
         WHERE i.state = 'admitted' AND i.container = 1 AND c.started_at IS NULL
           AND ${unfinishedSql("c.stage")}
           AND (SELECT COUNT(*) FROM issues s
             WHERE s.parent_repo = i.repo COLLATE NOCASE AND s.parent_number = i.number
               AND s.closed = 0 AND s.state IN ('awaiting-owner', 'admitted')) >= ?`,
      )
      .all(SPLIT_PARTS) as { repo: string; number: number; taskId: number }[];
    for (const row of grown) {
      try {
        await this.abandonUnstarted(
          row.taskId,
          "the issue gained sub-issues before work started, and each sub-issue gets its own task",
        );
      } catch (error) {
        console.error(`Abandoning the task of ${row.repo}#${String(row.number)} failed`, error);
      }
    }
    const closed = this.db
      .prepare(
        `SELECT i.repo, i.number FROM issues i LEFT JOIN tasks c ON c.id = i.task_id
         WHERE i.state = 'admitted' AND i.container = 1 AND i.closed = 1 AND c.started_at IS NULL`,
      )
      .all() as { repo: string; number: number }[];
    for (const row of closed) await this.abandonUnder(row.repo, row.number);
    await this.admitUnderContainers();
  }

  /**
   * Admits each issue that waits for the owner under an open admitted container issue, and gives
   * each admitted leaf issue there that has no task yet its task, until no more are found. Then
   * it defers each new task whose issue open issues with unfinished tasks block, and gives every
   * new task its board task in one board call, each deferred one already parked. A sub-issue
   * whose repo is not a factory project is never admitted, nor one under a closed container issue
   * at any depth, nor one whose parent's own task may still start, which is abandoned first. One
   * that fails is tried again on the next poll.
   */
  private async admitUnderContainers(): Promise<void> {
    const created: Omit<Boarding, "park">[] = [];
    // Each issue admitted in this call, so a note can name every new sub-issue of an issue.
    const admitted: TrackedIssue[] = [];
    levels: for (let level = 0; level <= MAX_TREE_DEPTH; level++) {
      const rows = this.db
        .prepare(
          `SELECT c.* FROM issues c JOIN issues p
             ON c.parent_repo = p.repo COLLATE NOCASE AND c.parent_number = p.number
           LEFT JOIN tasks t ON t.id = p.task_id
           WHERE c.closed = 0
             AND (c.state = 'awaiting-owner' OR (c.state = 'admitted' AND c.task_id IS NULL AND c.container = 0))
             AND p.state = 'admitted' AND p.container = 1 AND p.closed = 0
             AND NOT (t.id IS NOT NULL AND t.started_at IS NULL AND ${unfinishedSql("t.stage")})
           ORDER BY c.created_at, c.number`,
        )
        .all() as Row[];
      const admitting = rows
        .map(toIssue)
        .filter(
          (issue) =>
            projectFor(this.options.config()?.projects, issue.repo) !== undefined &&
            !this.ancestors(issue.repo, issue.number).some(
              (above) => above.container && above.closed,
            ),
        );
      if (admitting.length === 0) break;
      admitted.push(...admitting);
      for (const issue of admitting) {
        try {
          if (issue.container) {
            this.setState(issue.repo, issue.number, "admitted");
            continue;
          }
          const task = this.taskFor(
            issue,
            issue.body === null ? undefined : { title: issue.title, body: issue.body },
          );
          created.push({ taskId: task.id, issue, note: this.startedAncestorNote(issue, admitted) });
        } catch (error) {
          console.error(`Admitting ${issue.repo}#${String(issue.number)} failed`, error);
          break levels;
        }
      }
    }
    // Read only once every task in the tree exists, so a sub-issue blocked by a later one counts.
    await this.boardAdmitted(
      created.map((each) => ({
        ...each,
        park: this.options.tasks.deferBlocked(this.options.tasks.get(each.taskId)),
      })),
    );
  }

  /**
   * Reads the sub-issue list of each open container issue that waits for the owner or is
   * admitted, and then of each sub-issue on those lists that has sub-issues of its own, open or
   * closed, level by level, and keeps them for the pages. A list that could not be
   * read keeps what the last read found. Returns the keys of the issues whose list it read.
   */
  private async readSubIssueLists(): Promise<Set<string>> {
    const projects = this.options.config()?.projects;
    let parents: IssueRef[] = (
      this.db
        .prepare(
          `SELECT repo, number FROM issues WHERE container = 1 AND closed = 0
           AND state IN ('awaiting-owner', 'admitted') ORDER BY read_order`,
        )
        .all() as IssueRef[]
    ).filter((issue) => projectFor(projects, issue.repo) !== undefined);
    const read = new Set<string>();
    const fresh = new Set<string>();
    const replace = this.db.prepare(
      "DELETE FROM sub_issues WHERE parent_repo = ? COLLATE NOCASE AND parent_number = ?",
    );
    const insert = this.db.prepare(
      `INSERT INTO sub_issues (parent_repo, parent_number, position, repo, number, title, body,
         state, state_reason, container) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let level = 0; level <= MAX_TREE_DEPTH && parents.length > 0; level++) {
      for (const parent of parents) read.add(issueKey(parent));
      let lists: Map<string, SubIssue[]>;
      try {
        lists = await this.options.github.subIssueLists(parents);
      } catch (error) {
        console.error("Reading the sub-issue lists failed", error);
        return fresh;
      }
      const next: IssueRef[] = [];
      transaction(this.db, () => {
        for (const parent of parents) {
          const list = lists.get(issueKey(parent));
          if (list === undefined) continue;
          fresh.add(issueKey(parent));
          replace.run(parent.repo, parent.number);
          list.forEach((sub, position) => {
            const repo = projectKey(projects, sub.repo) ?? sub.repo;
            insert.run(
              parent.repo,
              parent.number,
              position,
              repo,
              sub.number,
              sub.title,
              sub.body,
              sub.state,
              sub.stateReason,
              sub.container ? 1 : 0,
            );
            // Closed ones too, so a tree keeps the leaf issues of a part that is finished.
            if (sub.container && !read.has(issueKey({ repo, number: sub.number }))) {
              next.push({ repo, number: sub.number });
            }
          });
        }
      });
      parents = next;
    }
    // A list nothing read this time belongs to an issue that is no longer an open container
    // issue under a waiting or admitted tree, so it is dropped rather than shown stale.
    const kept = this.db
      .prepare("SELECT DISTINCT parent_repo AS repo, parent_number AS number FROM sub_issues")
      .all() as IssueRef[];
    const drop = this.db.prepare(
      "DELETE FROM sub_issues WHERE parent_repo = ? COLLATE NOCASE AND parent_number = ?",
    );
    transaction(this.db, () => {
      for (const parent of kept)
        if (!read.has(issueKey(parent))) drop.run(parent.repo, parent.number);
    });
    return fresh;
  }

  /**
   * Closes each open admitted container issue of a factory project whose sub-issues are all
   * closed, as the list read this poll gives them: as completed when any was completed, otherwise
   * as not planned. GitHub's sub-issue counts lag behind writes, so only the lists decide, and a
   * list that could not be read this poll closes nothing. The list is read again just before the
   * close, so a sub-issue reopened or attached meanwhile keeps it open. A container issue whose
   * own task is unfinished stays open, since that task's PR may still need it, and so does one
   * the owner reopened after Hephaestus closed it, until its sub-issues change. A close can finish
   * the container issue's parent, so the check runs again up the tree in the same poll, and each
   * container issue is tried once a poll. One intake already saw closed gets no call.
   */
  private async closeFinishedContainers(fresh: ReadonlySet<string>): Promise<void> {
    const projects = this.options.config()?.projects;
    const tried = new Set<string>();
    const markClosed = this.db.prepare(
      "UPDATE issues SET closed = 1, closed_list = ? WHERE repo = ? COLLATE NOCASE AND number = ?",
    );
    // The parent's list was read before this close, so it still shows the issue open.
    const markListed = this.db.prepare(
      `UPDATE sub_issues SET state = 'CLOSED', state_reason = ?
       WHERE repo = ? COLLATE NOCASE AND number = ?`,
    );
    const finished = (subs: readonly SubIssue[]): boolean =>
      subs.length > 0 && subs.every((sub) => sub.state === "CLOSED");
    const listKey = (subs: readonly SubIssue[]): string =>
      JSON.stringify(subs.map((sub) => [issueKey(sub), sub.state, sub.stateReason]));
    for (let round = 0; round <= MAX_TREE_DEPTH; round++) {
      const open = (
        this.db
          .prepare(
            `SELECT i.repo, i.number, i.closed_list AS closedList FROM issues i
             LEFT JOIN tasks c ON c.id = i.task_id
             WHERE i.state = 'admitted' AND i.container = 1 AND i.closed = 0
               AND (c.id IS NULL OR ${finishedSql("c.stage")})
             ORDER BY i.read_order`,
          )
          .all() as (IssueRef & { closedList: string | null })[]
      ).filter(
        (issue) =>
          fresh.has(issueKey(issue)) &&
          !tried.has(issueKey(issue)) &&
          projectFor(projects, issue.repo) !== undefined,
      );
      let closed = 0;
      for (const container of open) {
        const listed = this.subIssues(container.repo, container.number);
        if (!finished(listed) || listKey(listed) === container.closedList) continue;
        tried.add(issueKey(container));
        const label = `${container.repo}#${String(container.number)}`;
        let subs: SubIssue[];
        let changed: boolean;
        try {
          subs =
            (await this.options.github.subIssueLists([container])).get(issueKey(container)) ?? [];
          if (!finished(subs)) continue;
          const reason = subs.some((sub) => sub.stateReason === "COMPLETED")
            ? "completed"
            : "not_planned";
          ({ changed } = await this.options.github.setIssueState(
            container.repo,
            container.number,
            "closed",
            reason,
          ));
          if (changed) {
            console.log(
              `Closed container issue ${label} as ${reason}: its sub-issues are all closed`,
            );
          } else {
            console.log(`Container issue ${label} was already closed on GitHub`);
          }
          transaction(this.db, () => {
            markClosed.run(listKey(subs), container.repo, container.number);
            // Closed by someone else, its reason is not known until its parent's list is read.
            if (changed) markListed.run(reason.toUpperCase(), container.repo, container.number);
          });
        } catch (error) {
          console.error(`Closing container issue ${label} failed`, error);
          continue;
        }
        if (changed) closed += 1;
      }
      if (closed === 0) return;
    }
  }

  /**
   * The sub-issues of an issue as intake last read its list, in GitHub's order, those in repos
   * that are not factory projects included; empty until a poll reads the list.
   */
  subIssues(repo: string, number: number): SubIssue[] {
    const rows = this.db
      .prepare(
        `SELECT repo, number, title, body, state, state_reason, container FROM sub_issues
         WHERE parent_repo = ? COLLATE NOCASE AND parent_number = ? ORDER BY position`,
      )
      .all(repo, number) as {
      repo: string;
      number: number;
      title: string;
      body: string;
      state: "OPEN" | "CLOSED";
      state_reason: string | null;
      container: number;
    }[];
    return rows.map((row) => ({
      repo: row.repo,
      number: row.number,
      title: row.title,
      body: row.body,
      state: row.state,
      stateReason: row.state_reason,
      container: row.container === 1,
    }));
  }

  /**
   * The issues directly under an issue: those on its sub-issue list as intake last read it, in
   * GitHub's order, then tracked issues whose parent link names it that the list does not. A
   * listed issue intake tracks with a newer parent link elsewhere is left to that parent.
   */
  children(repo: string, number: number): IssueChild[] {
    const parent = { repo, number };
    const found: IssueChild[] = [];
    const used = new Set<string>();
    for (const sub of this.subIssues(repo, number)) {
      const tracked = this.issue(sub.repo, sub.number);
      if (tracked === undefined) {
        found.push({ sub });
      } else if (tracked.parent !== null && issueKey(tracked.parent) === issueKey(parent)) {
        found.push({ tracked, sub });
        used.add(issueKey(tracked));
      }
    }
    const rest = (
      this.db
        .prepare(
          `SELECT * FROM issues WHERE parent_repo = ? COLLATE NOCASE AND parent_number = ?
           ORDER BY number`,
        )
        .all(repo, number) as Row[]
    )
      .map(toIssue)
      .filter((issue) => !used.has(issueKey(issue)));
    return [...found, ...rest.map((tracked) => ({ tracked }))];
  }

  /**
   * The issue tree under a waiting issue, depth first in the order {@link children} gives, as
   * Triage shows it and the screener reads it. The walk goes on below an issue that waits on Triage
   * and below a sub-issue in a repo that is not a factory project, and stops at any other issue.
   * Each issue has the title and body intake last read: from its sub-issue list when one holds
   * it, which stays current for issues intake does not track. The issue itself is left out.
   */
  tree(repo: string, number: number): IssueTreeMember[] {
    const projects = this.options.config()?.projects;
    const members: IssueTreeMember[] = [];
    this.walk(repo, number, ({ ref, above, depth, tracked, sub, title }) => {
      let status: TreeStatus;
      if (tracked !== undefined) {
        // The walk goes below an issue outside the factory's projects only when it is a container,
        // and intake breaks its tree there, so a tracked issue under it heads a tree of its own.
        status =
          above !== undefined &&
          (above.tracked === undefined || projectFor(projects, above.ref.repo) === undefined)
            ? "own-tree"
            : onTriage(tracked, projects)
              ? "waiting"
              : tracked.closed
                ? "closed"
                : projectFor(projects, tracked.repo) === undefined
                  ? "not-workable"
                  : tracked.state === "awaiting-owner"
                    ? "filed"
                    : tracked.state;
      } else {
        status =
          sub?.state === "CLOSED"
            ? "closed"
            : projectFor(projects, ref.repo) === undefined
              ? "not-workable"
              : "not-read";
      }
      const open = sub !== undefined ? sub.state === "OPEN" : !tracked?.closed;
      members.push({
        repo: ref.repo,
        number: ref.number,
        parent: { ...(above?.ref ?? { repo, number }) },
        depth,
        title,
        body: sub?.body ?? tracked?.body ?? "",
        state: open ? "OPEN" : "CLOSED",
        status,
      });
      return status === "waiting" || (status === "not-workable" && sub?.container === true);
    });
    return members;
  }

  /**
   * The issues above an issue, closest parent first, with the title and body intake last read for
   * each. An issue intake does not track, in a repo that is not a factory project, is found on the
   * sub-issue list that holds it, which also names its parent; the walk stops at an issue it finds
   * on neither.
   */
  private ancestorText(repo: string, number: number): IssueAncestor[] {
    const found: IssueAncestor[] = [];
    const seen = new Set([issueKey({ repo, number })]);
    const listed = this.db.prepare(
      `SELECT parent_repo, parent_number, title, body FROM sub_issues
       WHERE repo = ? COLLATE NOCASE AND number = ? LIMIT 1`,
    );
    let parent = this.issue(repo, number)?.parent ?? null;
    while (parent !== null && found.length < MAX_TREE_DEPTH && !seen.has(issueKey(parent))) {
      seen.add(issueKey(parent));
      const tracked = this.issue(parent.repo, parent.number);
      const row = listed.get(parent.repo, parent.number) as
        { parent_repo: string; parent_number: number; title: string; body: string } | undefined;
      if (tracked === undefined && row === undefined) break;
      found.push({
        repo: tracked?.repo ?? parent.repo,
        number: parent.number,
        title: tracked?.title ?? row?.title ?? "",
        body: tracked?.body ?? row?.body ?? "",
      });
      parent =
        tracked !== undefined
          ? tracked.parent
          : row === undefined
            ? null
            : { repo: row.parent_repo, number: row.parent_number };
    }
    return found;
  }

  /**
   * The leaf issues under an issue at every depth, in the order {@link children} gives: those
   * with no issue under them as intake knows the tree, with whether each is closed and the task
   * of each one intake tracks.
   */
  leaves(repo: string, number: number): TreeLeaf[] {
    const found: TreeLeaf[] = [];
    this.walk(repo, number, ({ ref, tracked, sub, title, children }) => {
      if (children().length > 0) return true;
      found.push({
        repo: ref.repo,
        number: ref.number,
        title,
        closed: sub !== undefined ? sub.state === "CLOSED" : (tracked?.closed ?? false),
        taskId: tracked?.taskId ?? null,
      });
      return false;
    });
    return found;
  }

  /**
   * Walks the tree under an issue depth first, in the order {@link children} gives, reaching each
   * issue once and no deeper than {@link MAX_TREE_DEPTH}. The walk goes below an issue when
   * `visit` returns true for it, and reads each issue's children at most once.
   */
  private walk(repo: string, number: number, visit: (node: TreeNode) => boolean): void {
    const seen = new Set([issueKey({ repo, number })]);
    const down = (above: TreeNode | undefined, children: IssueChild[], depth: number): void => {
      for (const child of children) {
        const tracked = "tracked" in child ? child.tracked : undefined;
        const ref = "tracked" in child ? child.tracked : child.sub;
        if (seen.has(issueKey(ref))) continue;
        seen.add(issueKey(ref));
        let below: IssueChild[] | undefined;
        const node: TreeNode = {
          ref: { repo: ref.repo, number: ref.number },
          above,
          depth,
          tracked,
          sub: child.sub,
          title: child.sub?.title ?? ref.title,
          children: () => (below ??= this.children(ref.repo, ref.number)),
        };
        if (visit(node) && depth < MAX_TREE_DEPTH) down(node, node.children(), depth + 1);
      }
    };
    down(undefined, this.children(repo, number), 1);
  }

  /**
   * The top issue of the waiting tree an issue is in, going up through issues that wait on Triage:
   * the issue itself when its parent is not one.
   */
  waitingTop(repo: string, number: number): IssueRef {
    const issue = this.issue(repo, number);
    if (issue === undefined) return { repo, number };
    const top = topOf(issue, (parent) => {
      const above = this.issue(parent.repo, parent.number);
      return above !== undefined && waitsOnTriage(above) ? above : undefined;
    });
    return { repo: top.repo, number: top.number };
  }

  /** The issues above an issue, closest parent first, as the parent links intake keeps say. */
  ancestors(repo: string, number: number): TrackedIssue[] {
    const found: TrackedIssue[] = [];
    let current = this.issue(repo, number);
    while (current?.parent !== null && current?.parent !== undefined) {
      if (found.length >= MAX_TREE_DEPTH) break;
      const parent = this.issue(current.parent.repo, current.parent.number);
      if (parent === undefined) break;
      found.push(parent);
      current = parent;
    }
    return found;
  }

  /**
   * For a sub-issue admitted under an issue whose own task already has a thread, at any depth, a
   * note for the new task's board task that names that issue, its task, and the sub-issues
   * admitted under it with this one: that task keeps running, so the lead decides how they fit.
   */
  private startedAncestorNote(
    issue: TrackedIssue,
    admitted: readonly TrackedIssue[],
  ): string | undefined {
    for (const above of this.ancestors(issue.repo, issue.number)) {
      if (above.taskId === null) continue;
      const task = this.options.tasks.find(above.taskId);
      if (task === undefined || task.startedAt === null) continue;
      if (task.stage === "Done" || task.stage === "Abandoned") continue;
      const under = admitted.filter((each) =>
        this.ancestors(each.repo, each.number).some(
          (other) => sameRepo(other.repo, above.repo) && other.number === above.number,
        ),
      );
      return startedNote(above, task.id, under);
    }
    return undefined;
  }

  /**
   * The issues as GitHub has them, read in one batch, by `repo#number` in lower case. An issue
   * that could not be read is left out. Either way each goes to the back of the line, in order.
   */
  private async lookup(
    repo: string,
    numbers: readonly number[],
  ): Promise<Map<string, Issue & IssueLinks>> {
    const mark = this.db.prepare(
      `UPDATE issues SET read_order = (SELECT COALESCE(MAX(read_order), 0) + 1 FROM issues)
       WHERE repo = ? COLLATE NOCASE AND number = ?`,
    );
    for (const number of numbers) mark.run(repo, number);
    if (numbers.length === 0) return new Map();
    try {
      return await this.options.github.issueBatch(numbers.map((number) => ({ repo, number })));
    } catch (error) {
      console.error(`Reading ${String(numbers.length)} issues of ${repo} failed`, error);
      return new Map();
    }
  }

  /**
   * The owner's approval on Triage, which returns the tasks it made or found. A leaf issue gets
   * one task. A container issue gets none: it and every container issue under it are admitted,
   * and each leaf issue under them gets a task, now and whenever one is attached later.
   */
  approve(repo: string, number: number): Promise<Task[]> {
    return this.serial(async () => {
      const issue = this.issue(repo, number);
      if (issue === undefined)
        throw new Error(`Hephaestus has not seen ${repo}#${String(number)}.`);
      if (issue.container && issue.state === "admitted") {
        await this.admitUnderContainers();
        return this.treeTasks(issue);
      }
      if (issue.state === "admitted" && issue.taskId !== null) {
        // A reopened issue whose task was abandoned gets a new task.
        const task = this.options.tasks.get(issue.taskId);
        if (task.stage !== "Abandoned") return [task];
      } else if (issue.state !== "awaiting-owner") {
        // A stale form must not undo a rejection.
        throw new Error(`${repo}#${String(number)} is ${issue.state}, not waiting for you.`);
      }
      const current = await this.options.github.issue(repo, number);
      if (current.state !== "OPEN") throw new Error(`${repo}#${String(number)} is closed.`);
      // The fresh read says whether it has sub-issues now, which the last poll may not have seen.
      this.recordLinks(issue.repo, [current]);
      issue.container = current.container;
      if (issue.container) {
        this.admitTree(issue);
        await this.admitUnderContainers();
        return this.treeTasks(issue);
      }
      return [await this.admit(issue, { title: current.title, body: current.body })];
    });
  }

  /**
   * Marks a container issue and every open issue that waits under it in a factory project,
   * through open container issues that wait or are admitted, as admitted in one write, so none of
   * them waits on Triage or heads a tree the screener reads while the leaf issues' tasks are made
   * one at a time.
   */
  private admitTree(top: TrackedIssue): void {
    const projects = this.options.config()?.projects;
    const under = new Map<string, TrackedIssue[]>();
    for (const issue of this.descendants(top.repo, top.number)) {
      if (issue.parent === null) continue;
      const key = issueKey(issue.parent);
      under.set(key, [...(under.get(key) ?? []), issue]);
    }
    const marked: TrackedIssue[] = [top];
    for (const parent of marked) {
      if (!parent.container) continue;
      for (const child of under.get(issueKey(parent)) ?? []) {
        const reached =
          child.state === "awaiting-owner" || (child.state === "admitted" && child.container);
        if (reached && !child.closed && projectFor(projects, child.repo) !== undefined) {
          marked.push(child);
        }
      }
    }
    const write = this.db.prepare(
      `UPDATE issues SET state = 'admitted', updated_at = ?
       WHERE repo = ? COLLATE NOCASE AND number = ? AND state = 'awaiting-owner'`,
    );
    const at = this.now().toISOString();
    transaction(this.db, () => {
      for (const issue of marked) write.run(at, issue.repo, issue.number);
    });
  }

  /** The tasks of the leaf issues under a container issue that are admitted. */
  private treeTasks(issue: TrackedIssue): Task[] {
    return this.descendants(issue.repo, issue.number).flatMap((each) =>
      each.state === "admitted" && each.taskId !== null && !each.container
        ? [this.options.tasks.get(each.taskId)]
        : [],
    );
  }

  /**
   * The owner's rejection; it runs in turn with admissions, and only an issue waiting for the
   * owner changes. Rejecting a container issue rejects every issue under it that waits for the
   * owner too. Only then, and only when asked, the reason is posted and the issue closed on
   * GitHub, on the rejected issue alone. A write GitHub refuses leaves the rejection in place and
   * throws `RejectedWithoutGitHubError`.
   */
  async reject(repo: string, number: number, options: RejectOptions = {}): Promise<void> {
    await this.serial(() => {
      const write = this.db.prepare(
        `UPDATE issues SET state = 'rejected', updated_at = ? WHERE repo = ? COLLATE NOCASE AND number = ?
         AND state = 'awaiting-owner'`,
      );
      const at = this.now().toISOString();
      transaction(this.db, () => {
        if (write.run(at, repo, number).changes === 0) {
          throw new Error(`${repo}#${String(number)} is not waiting for you.`);
        }
        for (const issue of this.descendants(repo, number)) write.run(at, issue.repo, issue.number);
      });
      return Promise.resolve();
    });
    const failed: ("comment" | "close")[] = [];
    const reason = options.reason?.trim() ?? "";
    if (options.comment === true && reason !== "") {
      try {
        await this.options.github.commentOnIssue(repo, number, reason);
      } catch (error) {
        console.error(`Posting the rejection reason on ${repo}#${String(number)} failed`, error);
        failed.push("comment");
      }
    }
    if (options.close === true) {
      try {
        await this.options.github.setIssueState(repo, number, "closed", "not_planned");
      } catch (error) {
        console.error(`Closing ${repo}#${String(number)} failed`, error);
        failed.push("close");
      }
    }
    if (failed.length > 0) throw new RejectedWithoutGitHubError(repo, number, failed);
  }

  /** Factory-filed issues admitted and awaiting work, whose task has no thread yet. */
  awaitingWork(repo: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM issues i JOIN tasks c ON c.id = i.task_id
           WHERE i.repo = ? COLLATE NOCASE AND i.provenance = 'factory' AND c.started_at IS NULL
           AND c.stage IN ('Admitted', 'Queued', 'Implementing', 'Escalated')`,
        )
        .get(repo) as { n: number }
    ).n;
  }

  /**
   * The findings of the project's audit named audit the owner has not handled: for an audit
   * whose findings wait on Triage, those still waiting; for one that admits them, those whose
   * task is unfinished.
   */
  unhandledFindings(repo: string, audit: string, admission: AuditAdmission): number {
    const sql =
      admission === "triage"
        ? `SELECT COUNT(*) AS n FROM issues
           WHERE repo = ? COLLATE NOCASE AND audit = ? AND ${WAITING_SQL}`
        : `SELECT COUNT(*) AS n FROM issues i JOIN tasks c ON c.id = i.task_id
           WHERE i.repo = ? COLLATE NOCASE AND i.audit = ? AND i.provenance = 'factory'
             AND i.filed_by = '${AUDIT_FILER}' AND ${unfinishedSql("c.stage")}`;
    return (this.db.prepare(sql).get(repo, audit) as { n: number }).n;
  }

  /** A finding waits on Triage unless the audit that filed it admits its findings. */
  private async admitFiled(repo: string, number: number, text: IssueText): Promise<void> {
    const issue = this.issue(repo, number);
    if (issue === undefined || issue.provenance !== "factory") return;
    if (issue.state !== "awaiting-owner") return;
    // The project was removed while GitHub filed the issue; it waits for the owner instead.
    const project = projectFor(this.options.config()?.projects, repo);
    if (project === undefined) return;
    if (
      isAuditFinding(issue) &&
      !projectAudits(project).some(
        (audit) => audit.name === issue.audit && audit.admission === "auto",
      )
    ) {
      return;
    }
    await this.admit(issue, text);
  }

  /**
   * Gives the issue a task that keeps `text` for its engineer, so a later edit on GitHub does not
   * reach the engineer unless the owner accepts it. Without text, the task keeps its next launch's.
   */
  private async admit(issue: TrackedIssue, text?: IssueText): Promise<Task> {
    const task = this.taskFor(issue, text);
    await this.boardAdmitted([{ taskId: task.id, issue, note: undefined, park: undefined }]);
    return this.options.tasks.get(task.id);
  }

  /** Creates the issue's task and marks the issue admitted with it. */
  private taskFor(issue: TrackedIssue, text?: IssueText): Task {
    const task = this.options.tasks.create({
      repo: issue.repo,
      issueNumber: issue.number,
      title: text?.title ?? issue.title,
      ...(text === undefined ? {} : { issue: text }),
      holdMerge: issue.holdMerge,
      ancestors: this.ancestorText(issue.repo, issue.number),
    });
    this.db
      .prepare(
        "UPDATE issues SET state = 'admitted', task_id = ?, updated_at = ? WHERE repo = ? COLLATE NOCASE AND number = ?",
      )
      .run(task.id, this.now().toISOString(), issue.repo, issue.number);
    return task;
  }

  /** Gives newly admitted tasks their board tasks; each one whose board task failed logs it. */
  private async boardAdmitted(boarding: readonly Boarding[]): Promise<void> {
    if (await this.createBoardTasks(boarding)) return;
    transaction(this.db, () => {
      for (const { taskId } of boarding) {
        this.options.tasks.event(taskId, "hermes", "the Hermes task could not be created");
      }
    });
  }

  /**
   * Gives admitted tasks their tasks on the Hermes board in one board call, each under a key that
   * makes a repeat of a call whose reply was lost find the same board task. Says whether they have
   * them now. A deferred task's board task that the key finds still with the lead is parked then.
   */
  private async createBoardTasks(requested: readonly Boarding[]): Promise<boolean> {
    const board = this.options.board?.();
    if (board === undefined || requested.length === 0) return true;
    // A held task is parked from the start, so the board's dispatcher never gives it to the lead.
    const paused = this.options.pause?.check() ?? (() => undefined);
    const boarding = requested.map((each) => {
      const held = each.park === undefined ? paused(each.issue.repo) : undefined;
      return held === undefined ? each : { ...each, park: pauseParkNote(held), pauseParked: true };
    });
    let created: CreatedTask[];
    try {
      created = await board.createTasks(
        boarding.map(({ taskId, issue, note, park }) => ({
          title: `[task ${String(taskId)}] ${issue.title}`,
          body: `Hephaestus task ${String(taskId)} for https://github.com/${issue.repo}/issues/${String(issue.number)}. Queue it with queue_work and task_id ${String(taskId)}, or defer it with defer_work.${note === undefined ? "" : `\n\n${note}`}`,
          idempotencyKey: `hephaestus-task-${String(taskId)}`,
          ...(park === undefined ? {} : { park }),
        })),
      );
    } catch (error) {
      const ids = boarding.map(({ taskId }) => String(taskId)).join(", ");
      console.error(`Creating the Hermes tasks for tasks ${ids} failed`, error);
      return false;
    }
    transaction(this.db, () => {
      boarding.forEach(({ taskId, pauseParked }, index) => {
        const made = created[index];
        if (made !== undefined) {
          this.options.tasks.update(taskId, {
            hermesTaskId: made.id,
            pauseParked: pauseParked === true && made.status === "scheduled",
          });
        }
      });
    });
    // Asked again after the board call, so a pause that landed during it parks the new tasks too.
    const pausedNow = this.options.pause?.check() ?? (() => undefined);
    for (const [index, { taskId, issue, park, pauseParked }] of boarding.entries()) {
      const made = created[index];
      if (made === undefined || made.status === "scheduled") continue;
      const reason = park === undefined ? pausedNow(issue.repo) : undefined;
      const held =
        pauseParked === true ? park : reason === undefined ? undefined : pauseParkNote(reason);
      try {
        if (held !== undefined) {
          // A pause parks only a task no worker claimed; a claimed run goes on, and the
          // pipeline parks the task once it waits again.
          if (await board.holdWaiting(made.id, held)) {
            this.options.tasks.update(taskId, { pauseParked: true });
          }
        } else if (park !== undefined) {
          await board.park(made.id, park);
        }
      } catch (error) {
        console.error(`Parking the Hermes task of task ${String(taskId)} failed`, error);
      }
    }
    return true;
  }

  /**
   * Tries again the board task of each admitted issue's task that is still Admitted without one,
   * as after a board call that failed. Only the lead queues an Admitted task, from its board task.
   */
  private async retryBoardTasks(): Promise<void> {
    if (this.options.board?.() === undefined) return;
    const pending = this.db
      .prepare(
        `SELECT tasks.id AS taskId, tasks.defer_reason AS deferReason, tasks.defer_after AS deferAfter,
           issues.repo, issues.number, issues.title FROM tasks JOIN issues
           ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
             AND issues.task_id = tasks.id
         WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL`,
      )
      .all() as (IssueRef & {
      taskId: number;
      title: string;
      deferReason: string | null;
      deferAfter: number | null;
    })[];
    if (pending.length === 0) return;
    // The issues above each one, at any depth, whose own task has started and is unfinished. The
    // CROSS JOIN keeps the walk the outer loop, so SQLite reads tasks by key instead of scanning it.
    const started = this.db
      .prepare(
        `WITH RECURSIVE up (task_id, repo, number, above_task, parent_repo, parent_number, depth) AS (
           SELECT tasks.id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, 1
           FROM tasks JOIN issues
             ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
               AND issues.task_id = tasks.id
           JOIN issues parent
             ON parent.repo = issues.parent_repo COLLATE NOCASE AND parent.number = issues.parent_number
           WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL
           UNION ALL
           SELECT up.task_id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, up.depth + 1
           FROM up JOIN issues parent
             ON parent.repo = up.parent_repo COLLATE NOCASE AND parent.number = up.parent_number
           WHERE up.depth < ?
         )
         SELECT up.task_id AS taskId, up.depth, up.repo, up.number, t.id AS aboveTask
         FROM up CROSS JOIN tasks t ON t.id = up.above_task
         WHERE t.started_at IS NOT NULL AND ${unfinishedSql("t.stage")}`,
      )
      .all(MAX_TREE_DEPTH) as (IssueRef & { taskId: number; depth: number; aboveTask: number })[];
    const closest = new Map<number, (typeof started)[number]>();
    for (const above of started) {
      const known = closest.get(above.taskId);
      if (known === undefined || above.depth < known.depth) closest.set(above.taskId, above);
    }
    await this.createBoardTasks(
      pending.map((issue) => {
        const above = closest.get(issue.taskId);
        return {
          taskId: issue.taskId,
          issue,
          note: above === undefined ? undefined : startedNote(above, above.aboveTask, [issue]),
          park:
            issue.deferReason === null
              ? undefined
              : deferralNote(issue.deferReason, issue.deferAfter),
        };
      }),
    );
  }

  private record(
    issue: Omit<
      TrackedIssue,
      "state" | "taskId" | "closed" | "body" | "parent" | "container" | "blockedBy" | "createdAt"
    >,
  ): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, audit, hold_merge, state, created_at, updated_at, read_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting-owner', ?, ?, (SELECT COALESCE(MAX(read_order), 0) + 1 FROM issues))
         ON CONFLICT (repo, number) DO NOTHING`,
      )
      .run(
        issue.repo,
        issue.number,
        issue.title,
        issue.author,
        issue.provenance,
        issue.filedBy,
        issue.audit,
        issue.holdMerge ? 1 : 0,
        at,
        at,
      );
  }

  private setState(repo: string, number: number, state: IssueState): void {
    this.db
      .prepare(
        "UPDATE issues SET state = ?, updated_at = ? WHERE repo = ? COLLATE NOCASE AND number = ?",
      )
      .run(state, this.now().toISOString(), repo, number);
  }
}
