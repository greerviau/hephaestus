import { commandRunner, type CommandRun } from "../exec.js";
import { ATTACHMENT_BRANCH, blobSha, type Attachment } from "./attachments.js";
import { issueKey } from "./intake.js";
import {
  MAX_FILE_BYTES,
  type CodeContents,
  type CodeEntry,
  type CodeMatch,
} from "./project-code.js";
import type { CommitChange } from "./hotspots.js";

export type CheckState = "success" | "pending" | "failure" | "none";

/** GitHub may have merged the PR, and Hephaestus could not read back whether it did. */
/** The part of a PR that says whether and how it merged. */
export type MergeState = Pick<PullRequest, "number" | "state" | "headSha" | "mergeSha">;

/** How long an intake read may run before it is killed, so a stalled read cannot hold up the poll. */
export const INTAKE_READ_TIMEOUT_MS = 30_000;

/**
 * How long any other gh call may run, writes included, so one that never returns
 * cannot hold up the pipeline pass or the intake queue. A write killed by it may
 * still have happened on GitHub, so each write's caller reads back what it did.
 */
export const GH_TIMEOUT_MS = 120_000;

/** The most open issues one read lists; an issue missing from a full list may still be open. */
export const OPEN_ISSUES_LIMIT = 200;

export class MergeOutcomeUnknownError extends Error {
  constructor(
    readonly number: number,
    options?: ErrorOptions,
  ) {
    super(`Could not tell whether PR #${String(number)} merged.`, options);
  }
}

/**
 * The most gh calls that run at once. Hermes runs, the pipeline, and intake share one client, and
 * many parallel calls trip GitHub's rate limits, code search's 10 a minute first.
 */
export const GH_CONCURRENCY = 4;

/**
 * The waits before each retry of a call GitHub refused for its rate limit. gh does not show the
 * reset time, and code search's limit and the secondary limits clear within a minute or so.
 */
export const RATE_LIMIT_BACKOFF_MS: readonly number[] = [10_000, 30_000, 60_000];

const RATE_LIMIT_TEXT = /rate limit|abuse detection|\(HTTP 429\)/i;

/**
 * Text only GitHub's rate-limit refusals carry: Hephaestus's own error after every retry, and gh's
 * wording for the primary and secondary limits. Another service's limit, such as a model
 * provider's, says none of it.
 */
export const GITHUB_RATE_LIMIT_TEXT =
  /GitHub's API rate limit|API rate limit exceeded for|secondary rate limit/i;

/** GitHub kept refusing a call for its rate limit after every retry. */
export class GitHubRateLimitError extends Error {
  constructor(
    /** gh's own message, on one line and short enough to show. */
    readonly githubMessage: string,
    options?: ErrorOptions,
  ) {
    super(
      `GitHub's API rate limit was reached, and the call still failed after ${String(RATE_LIMIT_BACKOFF_MS.length)} retries over ${String(RATE_LIMIT_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0) / 1000)} seconds: ${githubMessage}`,
      options,
    );
  }
}

/** Whether the error, or an error it wraps, is GitHub's rate limit after every retry. */
export function isRateLimited(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof GitHubRateLimitError) return true;
  }
  return false;
}

/**
 * gh's own stderr from a command runner failure, on one line. The runner's message also holds
 * every argument, which can be any text, such as an issue title that names a rate limit.
 */
function ghStderr(error: unknown): string {
  const stderr = (error as { cause?: { stderr?: unknown } } | undefined)?.cause?.stderr;
  const message = typeof stderr === "string" ? stderr.replace(/\s+/g, " ").trim() : "";
  return message.length > MESSAGE_LIMIT ? `${message.slice(0, MESSAGE_LIMIT - 3)}...` : message;
}

/** Lets one caller at a time take each of a fixed number of slots, in the order they asked. */
class Slots {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(count: number) {
    this.free = count;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      // A waiting caller takes the slot over, so the count of running calls never goes above it.
      const next = this.waiting.shift();
      if (next === undefined) this.free += 1;
      else next();
    }
  }
}

async function retry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await work();
    } catch (error) {
      last = error;
      // gh already waited out the rate limit; another round would only wait again.
      if (isRateLimited(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * (i + 1)));
    }
  }
  throw last;
}

/** GitHub refused the merge because the PR conflicts with its base branch. */
export class MergeConflictError extends Error {
  constructor(
    readonly number: number,
    options?: ErrorOptions,
  ) {
    super(`PR #${String(number)} has merge conflicts with its base branch.`, options);
  }
}

/**
 * GitHub answered the merge with a 405 or 409 that is not a conflict: a branch
 * that must be up to date, a required review, a merge queue. The same head will
 * be refused again until someone changes the rule or the branch.
 */
export class MergeRefusedError extends Error {
  constructor(
    readonly number: number,
    readonly status: number,
    /** GitHub's message, on one line and short enough to show. */
    readonly githubMessage: string,
    options?: ErrorOptions,
  ) {
    super(
      `GitHub refused to merge PR #${String(number)} (HTTP ${String(status)}): ${githubMessage}`,
      options,
    );
  }
}

const REFUSAL_STATUS = /\(HTTP (405|409)\)/;
const MESSAGE_LIMIT = 200;

/** The status and message of a 405 or 409 reply in gh's error text, or undefined for any other failure. */
function parseRefusal(error: unknown): { status: number; message: string } | undefined {
  const text = error instanceof Error ? error.message : String(error);
  const status = REFUSAL_STATUS.exec(text)?.[1];
  if (status === undefined) return undefined;
  // The command runner prefixes "<command> failed: "; gh's own line reads "gh: <message> (HTTP 405)".
  const stderr = /\sfailed:\s([\s\S]*)$/.exec(text)?.[1] ?? text;
  let message = stderr
    .replace(REFUSAL_STATUS, " ")
    .replace(/^\s*gh:\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (message === "") message = "no reason given";
  if (message.length > MESSAGE_LIMIT) message = `${message.slice(0, MESSAGE_LIMIT - 3)}...`;
  return { status: Number(status), message };
}

/** GitHub answers a commit list of a repo with no commits with a 409. */
function isEmptyRepo(error: unknown): boolean {
  return /HTTP 409/.test(error instanceof Error ? error.message : String(error));
}

/** How many commits' files one history read fetches at once, so it leaves gh's other slots free. */
const COMMIT_READS = 2;

/** GitHub lists a commit's files 300 to a page, and no more than 3000 of them. */
const COMMIT_FILES_PAGE = 300;
const COMMIT_FILE_PAGES = 10;

/** Whether gh failed because GitHub answered 404. */
function isNotFound(error: unknown): boolean {
  return /HTTP 404|Not Found/i.test(error instanceof Error ? error.message : String(error));
}

/** The PR was merged, but not by this merge call. */
export class AlreadyMergedError extends Error {
  constructor(
    readonly number: number,
    readonly mergeSha: string | null,
    /** The head that merged, when it was read: someone may have pushed a newer one and merged that. */
    readonly headSha?: string,
  ) {
    super(`PR #${String(number)} was already merged.`);
  }
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  author: string;
  state: "OPEN" | "CLOSED";
  /** When GitHub last changed the issue, as the open-issue list gives it. */
  updatedAt?: string;
}

/** An issue named by its repo and number; a sub-issue can be in another repo of the same owner. */
export interface IssueRef {
  repo: string;
  number: number;
}

/** An issue's links to other issues, as GitHub's GraphQL API gives them. */
export interface IssueLinks {
  /** The issue this one is a sub-issue of, or null. */
  parent: IssueRef | null;
  /**
   * Whether the issue has sub-issues, by GitHub's summary count. The count lags a few seconds
   * behind writes, so a poll can see a new container one poll late.
   */
  container: boolean;
  /** The first issues that block this one, at most {@link BLOCKERS_READ}, open or closed. */
  blockedBy: (IssueRef & { state: "OPEN" | "CLOSED" })[];
}

/** An open issue as intake lists it, with its links to other issues. */
export interface OpenIssue extends Issue, IssueLinks {}

/** One sub-issue of an issue, as the sub-issue list gives it. */
export interface SubIssue extends IssueRef {
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  /** Why it was closed, such as COMPLETED or NOT_PLANNED; null while open. */
  stateReason: string | null;
  /** Whether it has sub-issues of its own, by GitHub's summary count. */
  container: boolean;
}

/** An issue linked to another as its parent or one of its sub-issues. */
export interface LinkedIssue extends IssueRef {
  title: string;
  state: "OPEN" | "CLOSED";
}

/** How many issues one aliased GraphQL call reads. */
const ISSUES_PER_CALL = 20;

/** The most sub-issues GitHub lets one issue hold, which one read gets in full. */
const SUB_ISSUES_PER_ISSUE = 100;

const NAME_PART = /^[A-Za-z0-9_.-]+$/;

/** The most blockers one read gives for each open issue. */
const BLOCKERS_READ = 10;

/** Open issues one GraphQL page holds, the most GitHub serves. */
const OPEN_ISSUES_PAGE = 100;

/** The fields of an issue that intake reads, its links included. */
const ISSUE_FIELDS = `number title body state updatedAt
  author { login }
  parent { number repository { nameWithOwner } }
  subIssuesSummary { total }
  blockedBy(first: ${String(BLOCKERS_READ)}) { nodes { number state repository { nameWithOwner } } }`;

const OPEN_ISSUES_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: ${String(OPEN_ISSUES_PAGE)}, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} }
    }
  }
}`;

const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { ${ISSUE_FIELDS} } }
}`;

interface GraphQLIssueRef {
  number: number;
  repository: { nameWithOwner: string };
}

interface GraphQLIssue {
  number: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  updatedAt: string;
  author: { login: string } | null;
  parent: GraphQLIssueRef | null;
  subIssuesSummary: { total: number } | null;
  blockedBy: { nodes: ((GraphQLIssueRef & { state: "OPEN" | "CLOSED" }) | null)[] } | null;
}

interface OpenIssuesPage {
  rateLimit?: { cost: number; remaining: number } | null;
  repository: {
    issues: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: (GraphQLIssue | null)[];
    };
  } | null;
}

function fromGraphQL(node: GraphQLIssue): Issue & IssueLinks {
  return {
    number: node.number,
    title: node.title,
    body: node.body,
    author: node.author?.login ?? "",
    state: node.state,
    updatedAt: node.updatedAt,
    parent: node.parent === null ? null : toRef(node.parent),
    container: (node.subIssuesSummary?.total ?? 0) > 0,
    // GitHub's schema lets a list hold null, such as for an issue the account cannot see.
    blockedBy: (node.blockedBy?.nodes ?? []).flatMap((blocker) =>
      blocker === null ? [] : [{ ...toRef(blocker), state: blocker.state }],
    ),
  };
}

/** Splits `owner/name`. */
function ownerAndName(repo: string): [string, string] {
  const [owner = "", name = ""] = repo.split("/");
  return [owner, name];
}

function toRef(ref: GraphQLIssueRef): IssueRef {
  return { repo: ref.repository.nameWithOwner, number: ref.number };
}

type GraphQLLinkedIssue = GraphQLIssueRef & { title: string; state: "OPEN" | "CLOSED" };

function toLinked(node: GraphQLLinkedIssue): LinkedIssue {
  return { ...toRef(node), title: node.title, state: node.state };
}

const LINKED_FIELDS = "number title state repository { nameWithOwner }";

/** The most items one list, search, or comments read asks GitHub for. */
const LIST_PAGE = 100;

/** The fields of an issue that {@link IssueSummary} holds, but its comment count. */
const SUMMARY_FIELDS = `number title state url updatedAt
  author { __typename login }
  labels(first: ${String(LIST_PAGE)}) { nodes { name } }`;

const LIST_ISSUES_QUERY = `query($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: $first, orderBy: {field: CREATED_AT, direction: DESC}) {
      totalCount
      nodes { ${SUMMARY_FIELDS} comments { totalCount } }
    }
  }
}`;

/** A pull request's number answers as one, so it is told apart from an issue's. */
const READ_ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) {
    __typename
    ... on Issue {
      ${SUMMARY_FIELDS} body stateReason
      comments(first: ${String(LIST_PAGE)}) {
        totalCount
        nodes { author { __typename login } body url createdAt }
      }
      parent { ${LINKED_FIELDS} }
      subIssues(first: ${String(LIST_PAGE)}) { nodes { ${LINKED_FIELDS} } }
    }
  } }
}`;

type GraphQLAuthor = { __typename: string; login: string } | null;

/** An author's login as the REST API spells it, which gives an app's login a [bot] suffix. */
function restLogin(author: GraphQLAuthor): string {
  if (author === null) return "";
  return author.__typename === "Bot" ? `${author.login}[bot]` : author.login;
}

interface GraphQLSummary {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  updatedAt: string;
  author: GraphQLAuthor;
  labels: { nodes: ({ name: string } | null)[] } | null;
  comments: { totalCount: number };
}

function summarizeGraphQL(issue: GraphQLSummary): IssueSummary {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state === "OPEN" ? "open" : "closed",
    labels: (issue.labels?.nodes ?? []).flatMap((label) => (label === null ? [] : [label.name])),
    author: restLogin(issue.author),
    url: issue.url,
    commentCount: issue.comments.totalCount,
    updatedAt: issue.updatedAt,
  };
}

/** An issue as the REST API gives it; `pull_request` is set when the number belongs to a PR. */
interface RestIssue {
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  labels?: { name: string }[];
  user?: { login: string } | null;
  html_url: string;
  comments: number;
  updated_at: string;
  pull_request?: unknown;
  repository_url?: string;
}

interface RestComment {
  body?: string | null;
  user?: { login: string } | null;
  html_url: string;
  created_at: string;
}

export interface IssueSummary {
  number: number;
  title: string;
  state: "open" | "closed";
  labels: string[];
  author: string;
  url: string;
  commentCount: number;
  updatedAt: string;
}

export interface IssueDetail extends IssueSummary {
  body: string;
  stateReason: string | null;
  comments: { author: string; body: string; url: string; createdAt: string }[];
  /** The issue this one is a sub-issue of, or null. */
  parent: LinkedIssue | null;
  /** The first 100 sub-issues. */
  subIssues: LinkedIssue[];
}

function summarize(issue: RestIssue): IssueSummary {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    labels: (issue.labels ?? []).map((label) => label.name),
    author: issue.user?.login ?? "",
    url: issue.html_url,
    commentCount: issue.comments,
    updatedAt: issue.updated_at,
  };
}

export interface PullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headSha: string;
  headBranch: string;
  baseBranch: string;
  /** Whether the PR comes from another repository. */
  fromFork: boolean;
  mergeSha: string | null;
  title: string;
  /** GitHub's view of whether the PR merges cleanly; it reads UNKNOWN for a while after the base moves. */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Every changed file, with the old name of a renamed one. */
  files: string[];
  /** False when GitHub could not list every file, so the escalation paths cannot be checked. */
  filesComplete: boolean;
  checks: CheckState;
  /** Names of checks that failed, for the escalation reason. */
  failedChecks: string[];
  /** Names of every check on the head commit, which the merge commit is expected to run too. */
  checkNames: string[];
  /** The PR's description as its author wrote it, in Markdown. */
  body: string;
  /** Lines added and deleted and files changed, as GitHub counts them; null when it gave none. */
  size: PrSize | null;
}

export interface PrSize {
  additions: number;
  deletions: number;
  files: number;
}

interface RollupEntry {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
}

const PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** The most check suites ciTimings reads of one commit. */
const CI_SUITES_PER_COMMIT = 20;

/** The most check runs ciTimings reads of one check suite. */
const CI_RUNS_PER_SUITE = 50;

/** A check run on a default-branch commit; GitHub's status is upper case, such as COMPLETED. */
interface CiCheckRun {
  name: string;
  commit: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

/** A GitHub Actions workflow run; its status is lower case, such as completed. */
interface CiWorkflowRun {
  name: string | null;
  commit: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** The CI runs of the default branch's newest commits, newest commit first. */
export interface CiTimings {
  branch: string;
  commits: { sha: string; committedAt: string }[];
  checkRuns: CiCheckRun[];
  /** Check runs past the bound of a check suite the read lists. */
  omittedCheckRuns: number;
  /** Check suites past the bound of a commit; how many check runs they hold is not read. */
  omittedCheckSuites: number;
  workflowRuns: CiWorkflowRun[];
}

/** Folds GitHub check runs and commit statuses into one state. No checks at all is `none`. */
export interface CheckSummary {
  state: CheckState;
  failed: string[];
  /** Every check's name, finished or not. */
  names: string[];
  /** Names of checks that have finished. */
  finished: string[];
}

function isStatus(entry: RollupEntry): boolean {
  return entry.__typename === "StatusContext" || entry.state !== undefined;
}

/** A check's identity: a check run and a commit status of the same name are different checks. */
function checkId(entry: RollupEntry): string {
  return `${isStatus(entry) ? "status" : "check"}:${entry.name ?? entry.context ?? "check"}`;
}

export function foldChecks(entries: RollupEntry[]): CheckSummary {
  const names = [...new Set(entries.map(checkId))];
  const finished: string[] = [];
  if (entries.length === 0) return { state: "none", failed: [], names, finished };
  const failed: string[] = [];
  let pending = false;
  for (const entry of entries) {
    const name = checkId(entry);
    if (isStatus(entry)) {
      const state = (entry.state ?? "").toUpperCase();
      if (state === "PENDING" || state === "EXPECTED") pending = true;
      else {
        finished.push(name);
        if (state !== "SUCCESS") failed.push(name);
      }
      continue;
    }
    if ((entry.status ?? "").toUpperCase() !== "COMPLETED") {
      pending = true;
      continue;
    }
    finished.push(name);
    if (!PASSING.has((entry.conclusion ?? "").toUpperCase())) failed.push(name);
  }
  if (failed.length > 0) return { state: "failure", failed, names, finished };
  return { state: pending ? "pending" : "success", failed, names, finished };
}

/** A pull request as the chat tools read it, without its files or comments. */
interface PullRequestDetail {
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string;
  headSha: string;
  headBranch: string;
  baseBranch: string;
  /** GitHub's mergeable_state, such as clean, blocked, dirty, or unknown. */
  mergeState: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  checks: CheckSummary;
}

/** A submitted review; `commitId` is the head it was given on. */
export interface PullRequestReview {
  author: string;
  state: string;
  commitId: string;
  submittedAt: string;
  body: string;
  url: string;
}

export interface PullRequestFile {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  /** The file's unified diff hunks; GitHub gives none for a binary file or a very large one. */
  patch: string | null;
}

interface PullRequestComments {
  reviews: PullRequestReview[];
  /** Comments on lines of the diff. */
  inline: {
    author: string;
    path: string;
    line: number | null;
    commitId: string;
    body: string;
    url: string;
    createdAt: string;
  }[];
  /** Comments on the PR's conversation. */
  conversation: { author: string; body: string; url: string; createdAt: string }[];
}

interface RestPull {
  number: number;
  html_url: string;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  user?: { login: string } | null;
  head: { sha: string; ref: string };
  base: { ref: string };
  mergeable_state?: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  created_at: string;
  updated_at: string;
}

/**
 * GitHub through the `gh` CLI on the Hephaestus host, signed in as the owner.
 * Hephaestus reads checks itself, so the merge gate works without branch protection.
 */
export class GitHub {
  private readonly slots = new Slots(GH_CONCURRENCY);
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private lastRateLimit: Date | undefined;

  constructor(
    private readonly ghPath: string,
    private readonly exec: CommandRun = commandRunner,
    options: { sleep?: (ms: number) => Promise<void>; now?: () => Date } = {},
  ) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date());
  }

  /** The gh account's login, read once. */
  private viewer: Promise<string> | undefined;

  /** When GitHub last refused a call for its rate limit, or undefined when it has not since start. */
  rateLimitedAt(): Date | undefined {
    return this.lastRateLimit;
  }

  /**
   * A rate-limited call is retried, writes too, since GitHub refuses it before acting on it; the
   * waits release their slot, so a limit on one call never stalls the others.
   */
  private async gh(args: string[], timeoutMs = GH_TIMEOUT_MS, input?: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.slots.run(() =>
          this.exec(this.ghPath, args, undefined, timeoutMs, input),
        );
      } catch (error) {
        const stderr = ghStderr(error);
        if (!RATE_LIMIT_TEXT.test(stderr)) throw error;
        this.lastRateLimit = this.now();
        const wait = RATE_LIMIT_BACKOFF_MS[attempt];
        if (wait === undefined) throw new GitHubRateLimitError(stderr, { cause: error });
        console.error(
          `GitHub's API rate limit refused a gh call; trying again in ${String(wait / 1000)}s`,
        );
        await this.sleep(wait);
      }
    }
  }

  private async json<T>(args: string[], timeoutMs?: number): Promise<T> {
    return JSON.parse(await this.gh(args, timeoutMs)) as T;
  }

  async createIssue(repo: string, title: string, body: string): Promise<number> {
    const url = await this.gh(["issue", "create", "-R", repo, "--title", title, "--body", body]);
    const number = /\/issues\/(\d+)/.exec(url)?.[1];
    if (number === undefined) throw new Error(`gh issue create printed no issue URL: ${url}`);
    return Number(number);
  }

  /**
   * Commits each attachment to the attachments branch, creating the branch
   * from the default branch when it is missing, and returns the commit that
   * holds each file, in order. A path is named by its content hash, so a file
   * already on the branch is found and not committed again, but only after
   * the commit it would be linked at is read back and holds exactly those
   * bytes: a file deleted or replaced since is committed again.
   */
  async storeAttachments(repo: string, files: readonly Attachment[]): Promise<string[]> {
    await this.ensureAttachmentBranch(repo);
    const commits: string[] = [];
    // Commits to one branch must go one at a time.
    for (const file of files) {
      const wanted = blobSha(file.data);
      const onBranch = await this.blobAt(repo, file.path, ATTACHMENT_BRANCH);
      if (onBranch === wanted) {
        const last = (
          await this.gh([
            "api",
            `repos/${repo}/commits?sha=${ATTACHMENT_BRANCH}&path=${file.path}&per_page=1`,
            "--jq",
            ".[0].sha // empty",
          ])
        ).trim();
        if (last !== "" && (await this.blobAt(repo, file.path, last)) === wanted) {
          commits.push(last);
          continue;
        }
        throw new Error(
          `${file.path} is on ${ATTACHMENT_BRANCH}, but no commit that holds it could be found.`,
        );
      }
      const sha = (
        await this.gh(
          [
            "api",
            "-X",
            "PUT",
            `repos/${repo}/contents/${file.path}`,
            "--input",
            "-",
            "--jq",
            ".commit.sha",
          ],
          undefined,
          JSON.stringify({
            message: `Attach ${file.name}`,
            content: file.data.toString("base64"),
            branch: ATTACHMENT_BRANCH,
            // A different file at this path is replaced, which GitHub allows only with its current id.
            ...(onBranch === undefined ? {} : { sha: onBranch }),
          }),
        )
      ).trim();
      if (sha === "") throw new Error(`GitHub returned no commit for ${file.path}.`);
      commits.push(sha);
    }
    return commits;
  }

  /** The git blob id of a file at a ref, or undefined when the file is not there. */
  private async blobAt(repo: string, path: string, ref: string): Promise<string | undefined> {
    try {
      const id = (
        await this.gh(["api", `repos/${repo}/contents/${path}?ref=${ref}`, "--jq", ".sha"])
      ).trim();
      return id === "" ? undefined : id;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private async ensureAttachmentBranch(repo: string): Promise<void> {
    try {
      await this.gh(["api", `repos/${repo}/git/ref/heads/${ATTACHMENT_BRANCH}`]);
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const base = await this.defaultBranch(repo);
    const sha = (
      await this.gh(["api", `repos/${repo}/git/ref/heads/${base}`, "--jq", ".object.sha"])
    ).trim();
    try {
      await this.gh([
        "api",
        "-X",
        "POST",
        `repos/${repo}/git/refs`,
        "-f",
        `ref=refs/heads/${ATTACHMENT_BRANCH}`,
        "-f",
        `sha=${sha}`,
      ]);
    } catch (error) {
      // Another call created it first.
      if (!/already exists/i.test(String(error))) throw error;
    }
  }

  /**
   * The newest open issues, at most {@link OPEN_ISSUES_LIMIT}, with each one's parent, whether it
   * has sub-issues, and its blockers. GraphQL lists issues without pull requests, one page of 100
   * per call, and the log gets each page's rate-limit cost.
   */
  async openIssues(repo: string): Promise<OpenIssue[]> {
    const [owner, name] = ownerAndName(repo);
    const issues: OpenIssue[] = [];
    // The pages share one time limit, so a read of several pages is bounded like a read of one.
    const deadline = Date.now() + INTAKE_READ_TIMEOUT_MS;
    let cursor: string | null = null;
    for (let page = 1; issues.length < OPEN_ISSUES_LIMIT; page++) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Reading the open issues of ${repo} took too long.`);
      const data: OpenIssuesPage = await this.graphql<OpenIssuesPage>(
        OPEN_ISSUES_QUERY,
        { owner, name, ...(cursor === null ? {} : { cursor }) },
        left,
      );
      const connection = data.repository?.issues;
      if (connection === undefined) throw new Error(`GitHub returned no issues for ${repo}.`);
      const cost = data.rateLimit?.cost;
      console.log(
        `Read the open issues of ${repo}, page ${String(page)}: GraphQL cost ${cost === undefined ? "unknown" : String(cost)}`,
      );
      for (const node of connection.nodes) {
        if (node !== null) issues.push({ ...fromGraphQL(node), state: "OPEN" });
      }
      if (!connection.pageInfo.hasNextPage) break;
      const next = connection.pageInfo.endCursor;
      // A list that cannot go on is not taken as complete, which would read as issues closed.
      if (next === null || next === cursor) {
        throw new Error(
          `GitHub gave no way to read past page ${String(page)} of ${repo}'s issues.`,
        );
      }
      cursor = next;
    }
    return issues.slice(0, OPEN_ISSUES_LIMIT);
  }

  /**
   * The sub-issues of each issue, in GitHub's order, by `repo#number` in lower case, read
   * {@link ISSUES_PER_CALL} issues to a GraphQL call. An issue GitHub does not find, or whose
   * repo is not `owner/name`, is left out. The log gets each call's rate-limit cost.
   */
  async subIssueLists(issues: readonly IssueRef[]): Promise<Map<string, SubIssue[]>> {
    const found = await this.aliasedIssues<{
      subIssues: {
        nodes: (GraphQLIssueRef & {
          title: string;
          body: string | null;
          state: "OPEN" | "CLOSED";
          stateReason: string | null;
          subIssuesSummary: { total: number } | null;
        })[];
      };
    }>(
      issues,
      `subIssues(first: ${String(SUB_ISSUES_PER_ISSUE)}) { nodes { number title body state stateReason repository { nameWithOwner } subIssuesSummary { total } } }`,
      "sub-issues",
    );
    const lists = new Map<string, SubIssue[]>();
    for (const [key, issue] of found) {
      lists.set(
        key,
        issue.subIssues.nodes.map((node) => ({
          ...toRef(node),
          title: node.title,
          body: node.body ?? "",
          state: node.state,
          stateReason: node.stateReason,
          container: (node.subIssuesSummary?.total ?? 0) > 0,
        })),
      );
    }
    return lists;
  }

  /**
   * Each issue with its links, by `repo#number` in lower case, read {@link ISSUES_PER_CALL}
   * issues to a GraphQL call, so intake can settle many issues in one read. An issue GitHub does
   * not find, or whose repo is not `owner/name`, is left out.
   */
  async issueBatch(issues: readonly IssueRef[]): Promise<Map<string, Issue & IssueLinks>> {
    const found = await this.aliasedIssues<GraphQLIssue>(issues, ISSUE_FIELDS, "issues");
    return new Map([...found].map(([key, issue]) => [key, fromGraphQL(issue)]));
  }

  /**
   * The `fields` of each issue GitHub finds, by `repo#number` in lower case, with
   * {@link ISSUES_PER_CALL} issues aliased into each GraphQL call. The log gets each call's
   * rate-limit cost, under `what`.
   */
  private async aliasedIssues<T>(
    issues: readonly IssueRef[],
    fields: string,
    what: string,
  ): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    const valid = issues.filter((issue) => {
      const [owner, name] = ownerAndName(issue.repo);
      return NAME_PART.test(owner) && NAME_PART.test(name) && Number.isInteger(issue.number);
    });
    for (let start = 0; start < valid.length; start += ISSUES_PER_CALL) {
      const chunk = valid.slice(start, start + ISSUES_PER_CALL);
      // Owner and name passed the check above, so they are safe inside the query's strings.
      const parts = chunk.map((issue, index) => {
        const [owner, name] = ownerAndName(issue.repo);
        return `i${String(index)}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { issue(number: ${String(issue.number)}) { ${fields} } }`;
      });
      const data = await this.graphql<
        Record<string, { issue: T | null } | null | undefined> & {
          rateLimit?: { cost: number } | null;
        }
      >(`query { rateLimit { cost } ${parts.join(" ")} }`, {}, INTAKE_READ_TIMEOUT_MS);
      console.log(
        `Read the ${what} of ${String(chunk.length)} issues: GraphQL cost ${String(data.rateLimit?.cost ?? "unknown")}`,
      );
      chunk.forEach((issue, index) => {
        const answer = data[`i${String(index)}`]?.issue;
        if (answer !== undefined && answer !== null) {
          found.set(issueKey(issue), answer);
        }
      });
    }
    return found;
  }

  /**
   * A GraphQL call's data. gh exits with an error when the answer holds errors, even beside data,
   * such as a blocker in a repo the account cannot read; that data is still taken, and the
   * errors go to the log. Without data, the call fails with GitHub's message, not the query.
   */
  private async graphql<T>(
    query: string,
    variables: Record<string, string | number>,
    timeoutMs?: number,
  ): Promise<T> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) {
      // -F sends a number as a GraphQL Int; -f always sends a string.
      args.push(typeof value === "number" ? "-F" : "-f", `${key}=${String(value)}`);
    }
    let output: string;
    let failure: unknown;
    try {
      output = await this.gh(args, timeoutMs);
    } catch (error) {
      // GitHub answered nothing to read, and the error already says why.
      if (isRateLimited(error)) throw error;
      failure = error;
      output = (error as { cause?: { stdout?: unknown } }).cause?.stdout as string;
    }
    let result: { data?: T | null; errors?: { message: string }[] } | undefined;
    try {
      result =
        typeof output === "string" && output !== ""
          ? (JSON.parse(output) as { data?: T | null; errors?: { message: string }[] })
          : undefined;
    } catch {
      result = undefined;
    }
    const messages = (result?.errors ?? []).map((error) => error.message).join("; ");
    if (result?.data === undefined || result.data === null) {
      const stderr = (failure as { cause?: { stderr?: unknown } } | undefined)?.cause?.stderr;
      const reason =
        messages !== ""
          ? messages
          : typeof stderr === "string" && stderr.trim() !== ""
            ? stderr.trim()
            : "no answer";
      throw new Error(`GitHub's GraphQL API failed: ${reason}`, { cause: failure });
    }
    if (messages !== "") console.error(`GitHub's GraphQL API answered with errors: ${messages}`);
    return result.data;
  }

  /** One issue with its links; intake passes a timeout, so a stalled read cannot hold up its poll. */
  async issue(repo: string, number: number, timeoutMs?: number): Promise<Issue & IssueLinks> {
    const [owner, name] = ownerAndName(repo);
    const data = await this.graphql<{ repository: { issue: GraphQLIssue | null } | null }>(
      ISSUE_QUERY,
      { owner, name, number },
      timeoutMs,
    );
    const issue = data.repository?.issue;
    if (issue === undefined || issue === null) {
      throw new Error(`Issue ${repo}#${String(number)} does not exist.`);
    }
    return fromGraphQL(issue);
  }

  /**
   * Refuses an issue number that cannot take sub-issues filed in `repo`: one that does not exist,
   * a pull request's, or one GitHub answers from another repo, as for a transferred issue.
   */
  async checkParent(repo: string, number: number): Promise<void> {
    const [owner, name] = ownerAndName(repo);
    const data = await this.graphql<{
      repository: {
        issueOrPullRequest: {
          __typename: string;
          repository: { nameWithOwner: string };
        } | null;
      } | null;
    }>(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) {
          __typename ... on Issue { repository { nameWithOwner } }
          ... on PullRequest { repository { nameWithOwner } }
        } }
      }`,
      { owner, name, number },
      INTAKE_READ_TIMEOUT_MS,
    );
    const label = `${repo}#${String(number)}`;
    const found = data.repository?.issueOrPullRequest;
    if (found === undefined || found === null) throw new Error(`Issue ${label} does not exist.`);
    if (found.__typename !== "Issue") {
      throw new Error(`${label} is a pull request, not an issue, so it cannot be a parent.`);
    }
    const answered = found.repository.nameWithOwner;
    if (answered.toLowerCase() !== repo.toLowerCase()) {
      throw new Error(
        `${label} answers from ${answered}; a parent must be an issue of the same project.`,
      );
    }
  }

  /** Puts `child` under `parent` as a sub-issue; both are issues of `repo`. */
  async addSubIssue(repo: string, parent: number, child: number): Promise<void> {
    const [owner, name] = ownerAndName(repo);
    const ids = await this.graphql<{
      repository: { parent: { id: string } | null; child: { id: string } | null } | null;
    }>(
      `query($owner: String!, $name: String!, $parent: Int!, $child: Int!) {
        repository(owner: $owner, name: $name) {
          parent: issue(number: $parent) { id }
          child: issue(number: $child) { id }
        }
      }`,
      { owner, name, parent, child },
    );
    const parentId = ids.repository?.parent?.id;
    const childId = ids.repository?.child?.id;
    if (parentId === undefined || childId === undefined) {
      throw new Error(
        `Issue ${repo}#${String(parentId === undefined ? parent : child)} does not exist.`,
      );
    }
    const linked = await this.graphql<{ addSubIssue: { issue: { number: number } | null } | null }>(
      "mutation($issue: ID!, $sub: ID!) { addSubIssue(input: {issueId: $issue, subIssueId: $sub}) { issue { number } } }",
      { issue: parentId, sub: childId },
    );
    // GitHub answers a refused link with errors beside a null payload, which still counts as data.
    if (linked.addSubIssue?.issue == null) {
      throw new Error(
        `GitHub did not put ${repo}#${String(child)} under #${String(parent)}; the service log has its answer.`,
      );
    }
  }

  /**
   * Posts a comment on an existing issue and returns the comment's URL. The issues API also
   * answers for a pull request's number, so the number is read first and a PR is refused.
   * Nothing is posted when the issue does not exist or is a PR.
   */
  async commentOnIssue(repo: string, number: number, body: string): Promise<string> {
    const label = `${repo}#${String(number)}`;
    await this.issueOnly(
      repo,
      number,
      `${label} is a pull request, not an issue. Comment on it as a pull request instead.`,
    );
    return this.postComment(repo, number, body, "issue");
  }

  /** Posts a comment on an issue's or a pull request's conversation and returns its URL. */
  private async postComment(
    repo: string,
    number: number,
    body: string,
    kind: "issue" | "pull request",
  ): Promise<string> {
    // The body goes on stdin, so its text never reaches a command line.
    const url = await this.gh(
      [
        "api",
        "--method",
        "POST",
        `repos/${repo}/issues/${String(number)}/comments`,
        "--input",
        "-",
        "--jq",
        ".html_url",
      ],
      undefined,
      JSON.stringify({ body }),
    ).catch((error: unknown) => {
      // A call that timed out or lost its reply may have posted, and posting again would repeat it.
      throw new Error(
        `Posting the comment on ${repo}#${String(number)} failed, but GitHub may have posted it; check the ${kind} before posting again.`,
        { cause: error },
      );
    });
    return url.trim();
  }

  /**
   * One issue as the REST API gives it. The issues API also answers for a pull request's
   * number, so a PR is refused with `pullRequestRefusal`, and a missing number with its own error.
   */
  private async issueOnly(
    repo: string,
    number: number,
    pullRequestRefusal = `${repo}#${String(number)} is a pull request, not an issue. These tools work on issues only.`,
  ): Promise<RestIssue> {
    let found: RestIssue;
    try {
      found = await this.json<RestIssue>(
        ["api", `repos/${repo}/issues/${String(number)}`],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (isNotFound(error)) {
        throw new Error(`Issue ${repo}#${String(number)} does not exist.`, { cause: error });
      }
      throw error;
    }
    if (found.pull_request !== undefined) throw new Error(pullRequestRefusal);
    return found;
  }

  /**
   * Open issues, newest first, never pull requests. With a search term or labels the search API
   * finds them, every label required; without, the issues list does. `more` says some were left out.
   */
  async listIssues(
    repo: string,
    filter: { search?: string; labels?: readonly string[]; limit: number },
  ): Promise<{ issues: IssueSummary[]; more: boolean }> {
    const labels = filter.labels ?? [];
    const search = filter.search?.trim() ?? "";
    if (search === "" && labels.length === 0) {
      const [owner, name] = ownerAndName(repo);
      const data = await this.graphql<{
        repository: { issues: { totalCount: number; nodes: (GraphQLSummary | null)[] } } | null;
      }>(LIST_ISSUES_QUERY, { owner, name, first: filter.limit }, INTAKE_READ_TIMEOUT_MS);
      const listed = data.repository?.issues;
      if (listed === undefined) throw new Error(`GitHub returned no issues for ${repo}.`);
      const issues = listed.nodes.flatMap((node) =>
        node === null ? [] : [summarizeGraphQL(node)],
      );
      return { issues, more: listed.totalCount > issues.length };
    }
    const query = [
      `repo:${repo}`,
      "is:issue",
      "is:open",
      ...labels.map((name) => `label:"${name}"`),
      search,
    ]
      .filter((part) => part !== "")
      .join(" ");
    const result = await this.json<{ total_count: number; items: RestIssue[] }>(
      [
        "api",
        "-X",
        "GET",
        "search/issues",
        "-f",
        `q=${query}`,
        "-f",
        "sort=created",
        "-f",
        "order=desc",
        "-f",
        `per_page=${String(LIST_PAGE)}`,
      ],
      INTAKE_READ_TIMEOUT_MS,
    );
    const own = `/repos/${repo.toLowerCase()}`;
    const found = result.items.filter(
      (issue) =>
        issue.state === "open" && issue.repository_url?.toLowerCase().endsWith(own) !== false,
    );
    const total = result.total_count - (result.items.length - found.length);
    const issues = found.filter((issue) => issue.pull_request === undefined).map(summarize);
    const pulls = found.length - issues.length;
    return {
      issues: issues.slice(0, filter.limit),
      more: issues.length > filter.limit || total - pulls > issues.length,
    };
  }

  /**
   * One issue with up to 100 of its comments, oldest first, its parent, and its first 100
   * sub-issues, in one GraphQL call; a PR or a missing number is refused.
   */
  async readIssue(repo: string, number: number): Promise<IssueDetail> {
    const [owner, name] = ownerAndName(repo);
    const data = await this.graphql<{
      repository: {
        issueOrPullRequest:
          | (GraphQLSummary & {
              __typename: "Issue";
              body: string;
              stateReason: string | null;
              comments: {
                nodes: ({
                  author: GraphQLAuthor;
                  body: string;
                  url: string;
                  createdAt: string;
                } | null)[];
              };
              parent: GraphQLLinkedIssue | null;
              subIssues: { nodes: (GraphQLLinkedIssue | null)[] };
            })
          | { __typename: "PullRequest" }
          | null;
      } | null;
    }>(READ_ISSUE_QUERY, { owner, name, number }, INTAKE_READ_TIMEOUT_MS);
    const found = data.repository?.issueOrPullRequest;
    if (found === undefined || found === null) {
      throw new Error(`Issue ${repo}#${String(number)} does not exist.`);
    }
    if (found.__typename !== "Issue") {
      throw new Error(
        `${repo}#${String(number)} is a pull request, not an issue. These tools work on issues only.`,
      );
    }
    return {
      ...summarizeGraphQL(found),
      body: found.body,
      stateReason: found.stateReason?.toLowerCase() ?? null,
      comments: found.comments.nodes.flatMap((comment) =>
        comment === null
          ? []
          : [
              {
                author: restLogin(comment.author),
                body: comment.body,
                url: comment.url,
                createdAt: comment.createdAt,
              },
            ],
      ),
      parent: found.parent === null ? null : toLinked(found.parent),
      subIssues: found.subIssues.nodes.flatMap((node) => (node === null ? [] : [toLinked(node)])),
    };
  }

  async editIssue(
    repo: string,
    number: number,
    changes: { title?: string; body?: string },
  ): Promise<IssueSummary> {
    await this.issueOnly(repo, number);
    return this.patchIssue(repo, number, changes);
  }

  async setIssueState(
    repo: string,
    number: number,
    state: "open" | "closed",
    reason?: "completed" | "not_planned",
  ): Promise<{ issue: IssueSummary; changed: boolean }> {
    const current = await this.issueOnly(repo, number);
    if (current.state === state) return { issue: summarize(current), changed: false };
    const issue = await this.patchIssue(repo, number, {
      state,
      ...(state === "closed" ? { state_reason: reason ?? "completed" } : {}),
    });
    return { issue, changed: true };
  }

  /**
   * Adds and removes labels on an issue. An added label must already exist on the repo, so a
   * typo is refused instead of creating a label; a removed label the issue lacks is skipped.
   */
  async labelIssue(
    repo: string,
    number: number,
    add: readonly string[],
    remove: readonly string[],
  ): Promise<{ issue: IssueSummary; notOnIssue: string[] }> {
    const current = await this.issueOnly(repo, number);
    const label = `${repo}#${String(number)}`;
    const known =
      add.length === 0
        ? []
        : (await this.pages<{ name: string }>(`repos/${repo}/labels`)).map((entry) => entry.name);
    const spelled = (name: string, among: readonly string[]): string | undefined =>
      among.find((other) => other.toLowerCase() === name.toLowerCase());
    const unknown = add.filter((name) => spelled(name, known) === undefined);
    if (unknown.length > 0) {
      throw new Error(
        `${repo} has no label named ${unknown.map((name) => `"${name}"`).join(", ")}. Nothing was changed on ${label}.`,
      );
    }
    const on = (current.labels ?? []).map((entry) => entry.name);
    const adding = add
      .map((name) => spelled(name, known) ?? name)
      .filter((name) => spelled(name, on) === undefined);
    const removing = remove.flatMap((name) => spelled(name, on) ?? []);
    const notOnIssue = remove.filter((name) => spelled(name, on) === undefined);
    let labels = on;
    if (adding.length > 0) {
      const after = await this.gh(
        [
          "api",
          "--method",
          "POST",
          `repos/${repo}/issues/${String(number)}/labels`,
          "--input",
          "-",
        ],
        undefined,
        JSON.stringify({ labels: adding }),
      );
      labels = (JSON.parse(after) as { name: string }[]).map((entry) => entry.name);
    }
    for (const name of removing) {
      try {
        const after = await this.gh([
          "api",
          "--method",
          "DELETE",
          `repos/${repo}/issues/${String(number)}/labels/${encodeURIComponent(name)}`,
        ]);
        labels = (JSON.parse(after) as { name: string }[]).map((entry) => entry.name);
      } catch (error) {
        // Someone else removed it first.
        if (!isNotFound(error)) throw error;
        labels = labels.filter((other) => other !== name);
      }
    }
    return { issue: { ...summarize(current), labels }, notOnIssue };
  }

  /** PATCHes an issue with fields sent on stdin, so issue text never reaches a command line. */
  private async patchIssue(
    repo: string,
    number: number,
    fields: Record<string, string>,
  ): Promise<IssueSummary> {
    const after = await this.gh(
      ["api", "--method", "PATCH", `repos/${repo}/issues/${String(number)}`, "--input", "-"],
      undefined,
      JSON.stringify(fields),
    );
    return summarize(JSON.parse(after) as RestIssue);
  }

  /** Closes a PR without merging it; false when it was already closed or merged. */
  async closePullRequest(repo: string, number: number): Promise<boolean> {
    const current = await this.pullOnly(repo, number);
    if (current.state === "closed") return false;
    await this.gh(
      ["api", "--method", "PATCH", `repos/${repo}/pulls/${String(number)}`, "--input", "-"],
      undefined,
      JSON.stringify({ state: "closed" }),
    );
    return true;
  }

  /** One pull request, from the pulls API, which answers 404 for an issue's number too. */
  private async pullOnly(repo: string, number: number): Promise<RestPull> {
    try {
      return await this.json<RestPull>(
        ["api", `repos/${repo}/pulls/${String(number)}`],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (isNotFound(error)) {
        throw new Error(`Pull request ${repo}#${String(number)} does not exist.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * Every item of a paginated REST list, all pages in one gh call. `items` is the jq path to a
   * page's items, for an endpoint that wraps its list in an object. Each item comes as one JSON
   * line, so newlines in its text cannot split it.
   */
  private async pages<T>(
    path: string,
    options: { items?: string; accept?: string; timeoutMs?: number } = {},
  ): Promise<T[]> {
    const lines = await this.gh(
      [
        "api",
        "--paginate",
        ...(options.accept === undefined ? [] : ["-H", `Accept: ${options.accept}`]),
        `${path}?per_page=${String(LIST_PAGE)}`,
        "--jq",
        `${options.items ?? ".[]"} | @json`,
      ],
      options.timeoutMs ?? INTAKE_READ_TIMEOUT_MS,
    );
    return lines
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as T);
  }

  /** A pull request with its head commit's checks; a missing number or an issue's is refused. */
  async pullRequestDetail(repo: string, number: number): Promise<PullRequestDetail> {
    const pr = await this.pullOnly(repo, number);
    const checks = await this.commitChecks(repo, pr.head.sha);
    return {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.merged === true || (pr.merged_at ?? null) !== null ? "merged" : pr.state,
      draft: pr.draft === true,
      author: pr.user?.login ?? "",
      headSha: pr.head.sha,
      headBranch: pr.head.ref,
      baseBranch: pr.base.ref,
      mergeState: pr.mergeable_state ?? "unknown",
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changed_files ?? 0,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
      mergedAt: pr.merged_at ?? null,
      checks,
    };
  }

  /** Every submitted review of a pull request, oldest first. */
  async pullRequestReviews(repo: string, number: number): Promise<PullRequestReview[]> {
    const reviews = await this.pages<{
      user?: { login: string } | null;
      state: string;
      commit_id?: string | null;
      submitted_at?: string | null;
      body?: string | null;
      html_url: string;
    }>(`repos/${repo}/pulls/${String(number)}/reviews`);
    return reviews
      .filter((review) => review.state !== "PENDING")
      .map((review) => ({
        author: review.user?.login ?? "",
        state: review.state,
        commitId: review.commit_id ?? "",
        submittedAt: review.submitted_at ?? "",
        body: review.body ?? "",
        url: review.html_url,
      }));
  }

  /**
   * A pull request's number, URL, head commit, and merge time, with its changed files and their
   * diff hunks; GitHub lists at most 3000 files. `mergedOnly` refuses an unmerged one before the
   * files are read.
   */
  async pullRequestFiles(
    repo: string,
    number: number,
    options: { mergedOnly?: boolean } = {},
  ): Promise<{
    pr: Pick<PullRequestDetail, "number" | "url" | "headSha" | "mergedAt">;
    files: PullRequestFile[];
  }> {
    const pull = await this.pullOnly(repo, number);
    const mergedAt = pull.merged_at ?? null;
    if (options.mergedOnly === true && pull.merged !== true && mergedAt === null) {
      throw new Error(
        `Pull request ${repo}#${String(number)} has not merged; this tool reads merged pull requests only.`,
      );
    }
    const pr = { number: pull.number, url: pull.html_url, headSha: pull.head.sha, mergedAt };
    const files = await this.pages<{
      filename: string;
      previous_filename?: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }>(`repos/${repo}/pulls/${String(number)}/files`);
    return {
      pr,
      files: files.map((file) => ({
        path: file.filename,
        previousPath: file.previous_filename ?? null,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ?? null,
      })),
    };
  }

  /** A pull request's reviews, its comments on diff lines, and its conversation comments, oldest first. */
  async pullRequestComments(repo: string, number: number): Promise<PullRequestComments> {
    await this.pullOnly(repo, number);
    const reviews = await this.pullRequestReviews(repo, number);
    const inline = await this.pages<{
      user?: { login: string } | null;
      path: string;
      line?: number | null;
      original_line?: number | null;
      commit_id: string;
      body?: string | null;
      html_url: string;
      created_at: string;
    }>(`repos/${repo}/pulls/${String(number)}/comments`);
    const conversation = await this.pages<RestComment>(
      `repos/${repo}/issues/${String(number)}/comments`,
    );
    return {
      reviews,
      inline: inline.map((comment) => ({
        author: comment.user?.login ?? "",
        path: comment.path,
        line: comment.line ?? comment.original_line ?? null,
        commitId: comment.commit_id,
        body: comment.body ?? "",
        url: comment.html_url,
        createdAt: comment.created_at,
      })),
      conversation: conversation.map((comment) => ({
        author: comment.user?.login ?? "",
        body: comment.body ?? "",
        url: comment.html_url,
        createdAt: comment.created_at,
      })),
    };
  }

  /**
   * Posts a comment on a pull request's conversation and returns its URL. The number is read
   * first, so nothing is posted on an issue or a number that does not exist.
   */
  async commentOnPullRequest(repo: string, number: number, body: string): Promise<string> {
    await this.pullOnly(repo, number);
    return this.postComment(repo, number, body, "pull request");
  }

  async reopenIssue(repo: string, number: number, comment: string): Promise<void> {
    await this.gh(["issue", "reopen", String(number), "-R", repo, "--comment", comment]);
  }

  /** A file's raw text on the default branch, or undefined on a 404. Reads only. */
  private async rawFile(repo: string, endpoint: string): Promise<string | undefined> {
    try {
      return await this.gh(
        ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/${endpoint}`],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /** The README on the default branch, whatever its name, or undefined when the repo has none. */
  readme(repo: string): Promise<string | undefined> {
    return this.rawFile(repo, "readme");
  }

  /** Paths of the files directly under docs/ on the default branch; empty when there is no docs folder. */
  async docs(repo: string): Promise<string[]> {
    let listed: string;
    try {
      listed = await this.gh(
        [
          "api",
          `repos/${repo}/contents/docs`,
          "--jq",
          'if type == "array" then .[] | select(.type == "file") | .path else empty end',
        ],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return listed.split("\n").filter((line) => line !== "");
  }

  /** One file's text on the default branch, or undefined when it does not exist. */
  file(repo: string, path: string): Promise<string | undefined> {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return this.rawFile(repo, `contents/${encoded}`);
  }

  /**
   * What is at a path on the default branch, "" for the root, or undefined when the repo has
   * nothing there. GitHub answers a repo it cannot read with the same 404, so a miss reads the repo
   * too and throws when that fails.
   */
  async contents(repo: string, path: string): Promise<CodeContents | undefined> {
    const encoded = path === "" ? "" : `/${path.split("/").map(encodeURIComponent).join("/")}`;
    let found: unknown;
    try {
      found = await this.json<unknown>(
        ["api", `repos/${repo}/contents${encoded}`],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.gh(["api", `repos/${repo}`, "--jq", ".full_name"], INTAKE_READ_TIMEOUT_MS);
      return undefined;
    }
    if (Array.isArray(found)) {
      return {
        type: "dir",
        entries: (found as { path: string; type: CodeEntry["type"]; size: number }[]).map(
          ({ path: entry, type, size }) => ({ path: entry, type, size }),
        ),
      };
    }
    const item = found as { type: string; size: number; encoding?: string; content?: string };
    if (item.type !== "file") return { type: item.type === "submodule" ? "submodule" : "symlink" };
    if (item.size > MAX_FILE_BYTES) {
      throw new Error(
        `${path} is ${String(item.size)} bytes, more than the ${String(MAX_FILE_BYTES)} a read fetches.`,
      );
    }
    if (item.encoding === "base64") {
      return { type: "file", data: Buffer.from(item.content ?? "", "base64") };
    }
    // The contents API leaves out the content of a file over 1 MB.
    const raw = await this.rawFile(repo, `contents${encoded}`);
    if (raw === undefined) return undefined;
    return { type: "file", data: Buffer.from(raw) };
  }

  /**
   * Files on the default branch whose code matches the term, from GitHub's code search. The term
   * is searched as one phrase, so a qualifier in it cannot widen the search to another repo.
   */
  async searchCode(repo: string, query: string): Promise<CodeMatch[]> {
    const phrase = `"${query.replace(/"/g, " ").replace(/\s+/g, " ").trim()}"`;
    const q = encodeURIComponent(`${phrase} repo:${repo}`);
    const found = await this.json<{
      items?: {
        path: string;
        repository?: { full_name?: string };
        text_matches?: { property?: string; fragment?: string }[];
      }[];
    }>(
      [
        "api",
        "-H",
        "Accept: application/vnd.github.text-match+json",
        `search/code?q=${q}&per_page=20`,
      ],
      INTAKE_READ_TIMEOUT_MS,
    );
    return (found.items ?? [])
      .filter((item) => item.repository?.full_name?.toLowerCase() === repo.toLowerCase())
      .map((item) => ({
        path: item.path,
        fragments: (item.text_matches ?? [])
          .filter((match) => match.property === "content" && typeof match.fragment === "string")
          .map((match) => match.fragment ?? ""),
      }));
  }

  /**
   * The newest commits on the default branch, at most count, each with the files it changed. The
   * commit list gives no files, so each commit other than a merge is read on its own, one call per
   * 300 of its files: at most 10 calls a commit, since GitHub lists no more than 3000 files of one
   * commit, and a commit whose list fills them all is marked truncated.
   */
  async recentChanges(repo: string, count: number): Promise<CommitChange[]> {
    let listed: string;
    try {
      listed = await this.gh(
        [
          "api",
          `repos/${repo}/commits?per_page=${String(count)}`,
          "--jq",
          ".[] | {sha, parents: (.parents | length)} | @json",
        ],
        INTAKE_READ_TIMEOUT_MS,
      );
    } catch (error) {
      if (isEmptyRepo(error)) return [];
      throw error;
    }
    const commits = listed
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { sha: string; parents: number })
      .slice(0, count);
    const changes: CommitChange[] = commits.map((commit) => ({
      merge: commit.parents > 1,
      files: [],
      truncated: false,
    }));
    let next = 0;
    const reader = async (): Promise<void> => {
      for (let index = next++; index < commits.length; index = next++) {
        const commit = commits[index];
        const change = changes[index];
        if (commit === undefined || change === undefined || change.merge) continue;
        for (let page = 1; page <= COMMIT_FILE_PAGES; page++) {
          const files = await this.json<string[]>(
            [
              "api",
              `repos/${repo}/commits/${commit.sha}?per_page=${String(COMMIT_FILES_PAGE)}&page=${String(page)}`,
              "--jq",
              "[.files[]?.filename] | @json",
            ],
            INTAKE_READ_TIMEOUT_MS,
          );
          change.files.push(...files);
          if (files.length < COMMIT_FILES_PAGE) break;
          change.truncated = page === COMMIT_FILE_PAGES;
        }
      }
    };
    await Promise.all(Array.from({ length: COMMIT_READS }, reader));
    return changes;
  }

  /** Repos the gh account owns, collaborates on, or reaches through an organization, for the Projects page's suggestions. */
  async repos(): Promise<string[]> {
    const listed = await this.gh(
      [
        "api",
        "user/repos?affiliation=owner,collaborator,organization_member&per_page=100&sort=pushed",
        "--jq",
        ".[].full_name",
      ],
      INTAKE_READ_TIMEOUT_MS,
    );
    return [...new Set(listed.split("\n").filter((line) => line !== ""))].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  /** The repo's owner/name as GitHub spells it; throws when gh cannot read the repo. */
  async canonicalName(repo: string): Promise<string> {
    const result = await this.json<{ nameWithOwner: string }>(
      ["repo", "view", repo, "--json", "nameWithOwner"],
      INTAKE_READ_TIMEOUT_MS,
    );
    return result.nameWithOwner;
  }

  async defaultBranch(repo: string): Promise<string> {
    const result = await this.json<{ defaultBranchRef: { name: string } }>([
      "repo",
      "view",
      repo,
      "--json",
      "defaultBranchRef",
    ]);
    return result.defaultBranchRef.name;
  }

  /**
   * A PR with every changed file and every check on its head commit. Both
   * lists are read through the paginated REST API, because `gh pr view`
   * returns at most 100 of each.
   */
  /**
   * The files under an evidence ref the engineer pushed, such as screenshots,
   * or undefined when the ref does not exist. "unchanged" when the ref's tree
   * is `posted`, before any file is read. At most `limit` files of up to
   * `maxBytes` each are read.
   */
  async evidence(
    repo: string,
    ref: string,
    posted: string | undefined,
    limit = 6,
    maxBytes = 8 * 1024 * 1024,
  ): Promise<{ tree: string; files: { name: string; data: Buffer }[] } | "unchanged" | undefined> {
    let commit: string;
    try {
      commit = (
        await this.json<{ object: { sha: string } }>(["api", `repos/${repo}/git/ref/${ref}`])
      ).object.sha;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const { tree } = await this.json<{ tree: { sha: string } }>([
      "api",
      `repos/${repo}/git/commits/${commit}`,
    ]);
    if (tree.sha === posted) return "unchanged";
    const listing = await this.json<{
      tree: { path: string; type: string; sha: string; size?: number }[];
    }>(["api", `repos/${repo}/git/trees/${tree.sha}`]);
    const files: { name: string; data: Buffer }[] = [];
    for (const entry of listing.tree) {
      if (files.length >= limit) break;
      if (entry.type !== "blob" || (entry.size ?? 0) > maxBytes) continue;
      const blob = await this.json<{ content: string; encoding: string }>([
        "api",
        `repos/${repo}/git/blobs/${entry.sha}`,
      ]);
      if (blob.encoding !== "base64") continue;
      files.push({ name: entry.path, data: Buffer.from(blob.content, "base64") });
    }
    // The tree, which stays the same when the same files are pushed again.
    return { tree: tree.sha, files };
  }

  /**
   * The PR's body and every comment on it, as GitHub renders them. The
   * rendered form is read because GitHub gives an image uploaded to a private
   * repo a signed address there, which the host can fetch without a login.
   */
  async pullRequestHtml(repo: string, number: number): Promise<string[]> {
    const accept = "application/vnd.github.full+json";
    const body = await this.json<string>([
      "api",
      "-H",
      `Accept: ${accept}`,
      `repos/${repo}/pulls/${String(number)}`,
      "--jq",
      '.body_html // "" | @json',
    ]);
    const comments = await this.pages<string>(`repos/${repo}/issues/${String(number)}/comments`, {
      items: '.[] | .body_html // ""',
      accept,
      timeoutMs: GH_TIMEOUT_MS,
    });
    return [body, ...comments];
  }

  /** A file in a repo at `ref`, or undefined when it is larger than `maxBytes`. */
  async fileAt(
    repo: string,
    ref: string,
    path: string,
    maxBytes: number,
  ): Promise<Buffer | undefined> {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const file = await this.json<{ sha: string; size: number }>([
      "api",
      `repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
    ]);
    if (file.size > maxBytes) return undefined;
    // The blob API, unlike contents, returns files over 1 MB.
    const blob = await this.json<{ content: string; encoding: string }>([
      "api",
      `repos/${repo}/git/blobs/${file.sha}`,
    ]);
    return blob.encoding === "base64" ? Buffer.from(blob.content, "base64") : undefined;
  }

  /** Whether a PR merged, without its files or checks, so a checks outage cannot fail the read. */
  async mergeState(repo: string, number: number): Promise<MergeState> {
    const pr = await this.json<{
      number: number;
      state: PullRequest["state"];
      headRefOid: string;
      mergeCommit: { oid: string } | null;
    }>(["pr", "view", String(number), "-R", repo, "--json", "number,state,headRefOid,mergeCommit"]);
    return {
      number: pr.number,
      state: pr.state,
      headSha: pr.headRefOid,
      mergeSha: pr.mergeCommit?.oid ?? null,
    };
  }

  async pullRequest(repo: string, number: number): Promise<PullRequest> {
    const pr = await this.json<{
      number: number;
      url: string;
      state: PullRequest["state"];
      headRefOid: string;
      headRefName: string;
      baseRefName: string;
      isCrossRepository: boolean;
      mergeCommit: { oid: string } | null;
      mergeable?: PullRequest["mergeable"];
      body?: string;
      title: string;
      additions?: number;
      deletions?: number;
      changedFiles?: number;
    }>([
      "pr",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      "number,url,state,headRefOid,headRefName,baseRefName,isCrossRepository,mergeCommit,mergeable,body,title,additions,deletions,changedFiles",
    ]);
    const listed = await this.pages<string>(`repos/${repo}/pulls/${String(number)}/files`, {
      items: ".[] | .filename, (.previous_filename // empty)",
      timeoutMs: GH_TIMEOUT_MS,
    });
    const files = [...new Set(listed)];
    const checks = await this.commitChecks(repo, pr.headRefOid);
    return {
      number: pr.number,
      url: pr.url,
      state: pr.state,
      headSha: pr.headRefOid,
      headBranch: pr.headRefName,
      baseBranch: pr.baseRefName,
      fromFork: pr.isCrossRepository,
      mergeSha: pr.mergeCommit?.oid ?? null,
      title: pr.title,
      mergeable: pr.mergeable ?? "UNKNOWN",
      files,
      // GitHub lists at most 3000 files for a PR.
      filesComplete: files.length < 3000,
      checks: checks.state,
      failedChecks: checks.failed,
      checkNames: checks.names,
      body: pr.body ?? "",
      size:
        pr.additions === undefined || pr.deletions === undefined || pr.changedFiles === undefined
          ? null
          : { additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles },
    };
  }

  /** Squash-merges the PR only if its head is still `headSha`, and returns the merge commit. */
  /**
   * Squash-merges the PR only if its head is still `headSha`, and returns the
   * merge commit from GitHub's answer to the merge itself. A PR someone else
   * already merged raises {@link AlreadyMergedError}, so that merge is never
   * taken for Hephaestus's own.
   */
  async merge(repo: string, number: number, headSha: string, marker: string): Promise<string> {
    let answer: { merged?: boolean; sha?: string };
    try {
      answer = await this.json<{ merged?: boolean; sha?: string }>([
        "api",
        "-X",
        "PUT",
        `repos/${repo}/pulls/${String(number)}/merge`,
        "-f",
        "merge_method=squash",
        "-f",
        `sha=${headSha}`,
        "-f",
        `commit_message=${marker}`,
      ]);
    } catch (error) {
      // The reply may have been lost after GitHub merged; the marker in the commit says whose merge it was.
      const current = await retry(() => this.pullRequest(repo, number)).catch(() => undefined);
      if (current === undefined) throw new MergeOutcomeUnknownError(number, { cause: error });
      if (current.state !== "MERGED" || current.mergeSha === null) {
        // The refusal's wording varies, and mergeable can lag; either one names a conflict.
        if (
          current.state === "OPEN" &&
          // A head that moved is the gate's to handle, not a conflict to send back.
          current.headSha === headSha &&
          (current.mergeable === "CONFLICTING" || /merge conflict/i.test(String(error)))
        ) {
          throw new MergeConflictError(number, { cause: error });
        }
        const refusal = parseRefusal(error);
        // Only an open PR at the head that was sent: a moved or closed PR is the gate's to handle.
        if (refusal !== undefined && current.state === "OPEN" && current.headSha === headSha) {
          throw new MergeRefusedError(number, refusal.status, refusal.message, { cause: error });
        }
        throw error;
      }
      const ours = await this.mergedWith(repo, current.mergeSha, marker, number);
      if (ours === undefined) throw new MergeOutcomeUnknownError(number, { cause: error });
      if (ours) return current.mergeSha;
      throw new AlreadyMergedError(number, current.mergeSha, current.headSha);
    }
    if (answer.merged !== true || typeof answer.sha !== "string") {
      throw new Error(`GitHub did not merge PR #${String(number)}.`);
    }
    return answer.sha;
  }

  /**
   * Whether PR `number` merged as `mergeSha` was Hephaestus's merge: the commit carries
   * `marker`, and the gh account performed the merge, since anyone who can merge could copy
   * the marker into a merge of their own. Undefined when GitHub could not be read.
   */
  async mergedWith(
    repo: string,
    mergeSha: string,
    marker: string,
    number: number,
  ): Promise<boolean | undefined> {
    try {
      const message = await retry(() =>
        this.gh(["api", `repos/${repo}/commits/${mergeSha}`, "--jq", ".commit.message"]),
      );
      if (!message.includes(marker)) return false;
      const mergedBy = (
        await retry(() =>
          this.gh(["api", `repos/${repo}/pulls/${String(number)}`, "--jq", ".merged_by.login"]),
        )
      ).trim();
      const viewer = await this.viewerLogin();
      if (viewer === "" || mergedBy === "") return undefined;
      return mergedBy.toLowerCase() === viewer.toLowerCase();
    } catch {
      return undefined;
    }
  }

  private viewerLogin(): Promise<string> {
    const read = (this.viewer ??= retry(() => this.gh(["api", "user", "--jq", ".login"])).then(
      (login) => login.trim(),
    ));
    // A failed read is tried again next time.
    read.catch(() => {
      if (this.viewer === read) this.viewer = undefined;
    });
    return read;
  }

  /** Every check run and the latest status of each context on a commit, all pages. */
  async commitChecks(repo: string, sha: string): Promise<CheckSummary> {
    const runs = (
      await this.pages<{ name: string; status: string; conclusion: string | null }>(
        `repos/${repo}/commits/${sha}/check-runs`,
        { items: ".check_runs[] | {name, status, conclusion}", timeoutMs: GH_TIMEOUT_MS },
      )
    ).map((run) => ({ __typename: "CheckRun", ...run }));
    // Statuses come newest first; the first one per context is its current state.
    const latest = new Map<string, string>();
    const statuses = await this.pages<{ context: string; state: string }>(
      `repos/${repo}/commits/${sha}/statuses`,
      { items: ".[] | {context, state}", timeoutMs: GH_TIMEOUT_MS },
    );
    for (const { context, state } of statuses) {
      if (!latest.has(context)) latest.set(context, state);
    }
    return foldChecks([
      ...runs,
      ...[...latest].map(([context, state]) => ({ __typename: "StatusContext", context, state })),
    ]);
  }

  /**
   * Whether the commit has GitHub Actions runs, and whether one has not finished, such as one
   * queued behind a concurrency group or one whose later jobs have not been created yet.
   */
  async workflowRuns(repo: string, sha: string): Promise<"none" | "unfinished" | "finished"> {
    const statuses = await this.json<string[]>(
      [
        "api",
        "-X",
        "GET",
        `repos/${repo}/actions/runs`,
        "-f",
        `head_sha=${sha}`,
        "-f",
        `per_page=${String(LIST_PAGE)}`,
        "--jq",
        "[.workflow_runs[].status]",
      ],
      GH_TIMEOUT_MS,
    );
    if (statuses.length === 0) return "none";
    return statuses.every((status) => status === "completed") ? "finished" : "unfinished";
  }

  /**
   * The check runs and GitHub Actions workflow runs of the default branch's newest commits, with their times as GitHub gives them: one GraphQL read for the commits and their
   * check runs, and one page of the branch's workflow runs.
   */
  async ciTimings(repo: string, commits: number): Promise<CiTimings> {
    const [owner, name] = ownerAndName(repo);
    const data = await this.graphql<{
      repository: {
        defaultBranchRef: {
          name: string;
          target: {
            history?: {
              nodes: {
                oid: string;
                committedDate: string;
                checkSuites: {
                  totalCount: number;
                  nodes: {
                    checkRuns: {
                      totalCount: number;
                      nodes: {
                        name: string;
                        status: string;
                        conclusion: string | null;
                        startedAt: string | null;
                        completedAt: string | null;
                      }[];
                    } | null;
                  }[];
                };
              }[];
            };
          } | null;
        } | null;
      } | null;
    }>(
      `query($owner: String!, $name: String!, $commits: Int!) {
        repository(owner: $owner, name: $name) {
          defaultBranchRef {
            name
            target {
              ... on Commit {
                history(first: $commits) {
                  nodes {
                    oid
                    committedDate
                    checkSuites(first: ${String(CI_SUITES_PER_COMMIT)}) {
                      totalCount
                      nodes {
                        checkRuns(first: ${String(CI_RUNS_PER_SUITE)}) {
                          totalCount
                          nodes { name status conclusion startedAt completedAt }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      { owner, name, commits },
      GH_TIMEOUT_MS,
    );
    const branch = data.repository?.defaultBranchRef;
    if (branch === null || branch === undefined) {
      throw new Error(`GitHub gives no default branch for ${repo}.`);
    }
    const history = branch.target?.history?.nodes ?? [];
    let omittedRuns = 0;
    let omittedSuites = 0;
    const checkRuns: CiCheckRun[] = history.flatMap((commit) => {
      const suites = commit.checkSuites.nodes;
      omittedSuites += commit.checkSuites.totalCount - suites.length;
      return suites.flatMap((suite) => {
        const runs = suite.checkRuns?.nodes ?? [];
        omittedRuns += (suite.checkRuns?.totalCount ?? 0) - runs.length;
        return runs.map((run) => ({ ...run, commit: commit.oid }));
      });
    });
    const shas = new Set(history.map((commit) => commit.oid));
    const workflowRuns = (
      await this.json<CiWorkflowRun[]>(
        [
          "api",
          "-X",
          "GET",
          `repos/${repo}/actions/runs`,
          "-f",
          `branch=${branch.name}`,
          "-f",
          `per_page=${String(LIST_PAGE)}`,
          "--jq",
          "[.workflow_runs[] | {name, commit: .head_sha, event, status, conclusion, startedAt: .run_started_at, updatedAt: .updated_at}]",
        ],
        GH_TIMEOUT_MS,
      )
    ).filter((run) => shas.has(run.commit));
    return {
      branch: branch.name,
      commits: history.map((commit) => ({ sha: commit.oid, committedAt: commit.committedDate })),
      checkRuns,
      omittedCheckRuns: omittedRuns,
      omittedCheckSuites: omittedSuites,
      workflowRuns,
    };
  }

  /**
   * Opens GitHub's revert PR for a merged PR and returns its number. An open revert PR of
   * the merged PR is taken instead, so an earlier call whose reply was lost after GitHub
   * opened one leaves no second one.
   */
  async revertPullRequest(repo: string, number: number): Promise<number> {
    const open = await this.openRevert(repo, number);
    if (open !== undefined) return open;
    const { id } = await this.json<{ id: string }>([
      "pr",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      "id",
    ]);
    let reverted: number | undefined;
    try {
      const result = await this.graphql<{
        revertPullRequest: { revertPullRequest: { number: number } | null } | null;
      }>(
        "mutation($id: ID!) { revertPullRequest(input: {pullRequestId: $id}) { revertPullRequest { number } } }",
        { id },
      );
      reverted = result.revertPullRequest?.revertPullRequest?.number;
      // GitHub answers a refused revert with errors beside a null payload, which still counts as data.
      if (reverted === undefined) {
        throw new Error(`GitHub did not open a revert PR for #${String(number)}.`);
      }
    } catch (error) {
      const opened = await retry(() => this.openRevert(repo, number)).catch(() => undefined);
      if (opened !== undefined) return opened;
      throw error;
    }
    return reverted;
  }

  /**
   * The oldest open revert PR of PR `number`, as GitHub's revert names it: a branch in this
   * repo named `revert-<number>-...`, and a body that says it reverts the PR.
   */
  private async openRevert(repo: string, number: number): Promise<number | undefined> {
    const prs = await this.json<
      { number: number; headRefName: string; body: string; isCrossRepository: boolean }[]
    >([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,headRefName,body,isCrossRepository",
    ]);
    const says = new RegExp(
      `\\bReverts ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#${String(number)}\\b`,
      "i",
    );
    const found = prs
      .filter(
        (pr) =>
          !pr.isCrossRepository &&
          pr.headRefName.startsWith(`revert-${String(number)}-`) &&
          says.test(pr.body),
      )
      .map((pr) => pr.number)
      .sort((a, b) => a - b);
    return found[0];
  }
}

/** A PR's page on GitHub. */
export function prUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${String(number)}`;
}
