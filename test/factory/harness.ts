import type { FactoryConfig } from "../../src/config/document.js";
import { jobProvider, type FactoryJob } from "../../src/config/jobs.js";
import { TaskStore } from "../../src/factory/tasks.js";
import {
  AlreadyMergedError,
  OPEN_ISSUES_LIMIT,
  type CheckState,
  type CheckSummary,
  type Issue,
  type IssueDetail,
  type IssueLinks,
  type IssueRef,
  type OpenIssue,
  type IssueSummary,
  type MergeState,
  type PullRequest,
  type SubIssue,
} from "../../src/factory/github.js";
import { ATTACHMENT_BRANCH, type Attachment } from "../../src/factory/attachments.js";
import { Intake, issueKey } from "../../src/factory/intake.js";
import { Pipeline, type PipelineBoard } from "../../src/factory/pipeline.js";
import type { FactoryBoard, NewTask } from "../../src/hermes/board.js";
import { type Database, openStore } from "../../src/store.js";
import type { LaunchOptions, T3Adapter } from "../../src/t3/adapter.js";
import { T3ToolError } from "../../src/t3/connection.js";
import { ThreadEvents } from "../../src/t3/events.js";
import { FactoryThreads } from "../../src/t3/threads.js";
import type { Provider, WorkerManager } from "../../src/workers/manager.js";
import { sampleConfig } from "../config/fixtures.js";

export const SHA = "1".repeat(40);
export const SHA2 = "2".repeat(40);
export const MERGE = "9".repeat(40);

/** An issue of octo/app as the fake keeps it, with the links GitHub keeps for it. */
export type FakeIssue = Issue & {
  parent?: IssueRef | null;
  /** Why it was closed, such as COMPLETED or NOT_PLANNED. */
  stateReason?: string | null;
  blockedBy?: OpenIssue["blockedBy"];
};

export class FakeGitHub {
  issues = new Map<number, FakeIssue>();
  /** Issues of repos other than octo/app, by `repo#number`; only `addIn` puts one here. */
  elsewhere = new Map<string, FakeIssue & { repo: string }>();
  prs = new Map<number, PullRequest>();
  commits = new Map<string, CheckSummary>();
  merged: number[] = [];
  reverted: number[] = [];
  reopened: number[] = [];
  nextIssue = 100;
  /** Files on the attachments branch by path, and the commit each was made in. */
  stored = new Map<string, { data: Buffer; commit: string }>();
  /** Attachment uploads that fail before one goes through. */
  storeFailures = 0;
  /** The order of writes, so a test can tell what happened before what. */
  writes: string[] = [];
  /** When GitHub last refused a call for its rate limit. */
  rateLimit: Date | undefined;

  rateLimitedAt(): Date | undefined {
    return this.rateLimit;
  }

  storeAttachments(_repo: string, files: readonly Attachment[]): Promise<string[]> {
    if (this.storeFailures > 0) {
      this.storeFailures -= 1;
      return Promise.reject(new Error(`could not write to ${ATTACHMENT_BRANCH}`));
    }
    this.writes.push("store");
    return Promise.resolve(
      files.map((file) => {
        const known = this.stored.get(file.path);
        if (known !== undefined) return known.commit;
        const commit = (this.stored.size + 1).toString(16).padStart(40, "a");
        this.stored.set(file.path, { data: Buffer.from(file.data), commit });
        return commit;
      }),
    );
  }

  /** Issues GitHub creates and then loses the reply to, before one answers. */
  createIssueLostReplies = 0;
  createIssue(_repo: string, title: string, body: string): Promise<number> {
    const number = this.nextIssue++;
    this.writes.push("issue");
    this.issues.set(number, { number, title, body, author: "owner", state: "OPEN" });
    if (this.createIssueLostReplies > 0) {
      this.createIssueLostReplies -= 1;
      return Promise.reject(new Error("gh issue create failed: timed out"));
    }
    return Promise.resolve(number);
  }
  /** Sub-issue links added, in order, as parent and child numbers. */
  subIssueLinks: { parent: number; child: number }[] = [];
  /** Sub-issue links that fail before one goes through. */
  linkFailures = 0;
  addSubIssue(_repo: string, parent: number, child: number): Promise<void> {
    if (this.linkFailures > 0) {
      this.linkFailures -= 1;
      return Promise.reject(new Error("GitHub's GraphQL API failed: timed out"));
    }
    const issue = this.issues.get(child);
    if (issue === undefined) return Promise.reject(new Error(`no issue ${String(child)}`));
    this.writes.push("link");
    this.subIssueLinks.push({ parent, child });
    issue.parent = ref(parent);
    return Promise.resolve();
  }
  /** Like GitHub: refuses a number that is missing or a pull request's. */
  checkParent(repo: string, number: number): Promise<void> {
    if (this.pullNumbers.has(number)) {
      return Promise.reject(
        new Error(`${repo}#${String(number)} is a pull request, not an issue.`),
      );
    }
    if (!this.issues.has(number)) {
      return Promise.reject(new Error(`Issue ${repo}#${String(number)} does not exist.`));
    }
    return Promise.resolve();
  }
  /** Comments posted, in order. */
  comments: { repo: string; number: number; body: string }[] = [];
  /** Numbers that belong to pull requests, which the issues API also answers for. */
  pullNumbers = new Set<number>();
  commentOnIssue(repo: string, number: number, body: string): Promise<string> {
    if (this.pullNumbers.has(number)) {
      return Promise.reject(new Error(`${repo}#${String(number)} is a pull request`));
    }
    if (!this.issues.has(number)) {
      return Promise.reject(new Error(`Issue ${repo}#${String(number)} does not exist.`));
    }
    this.writes.push("comment");
    this.comments.push({ repo, number, body });
    return Promise.resolve(
      `https://github.com/${repo}/issues/${String(number)}#issuecomment-${String(this.comments.length)}`,
    );
  }
  /** Issues closed through `setIssueState`, in order. */
  closed: { number: number; reason: string | undefined }[] = [];
  /** Closes of these issue or PR numbers fail with the error given. */
  closeFailures = new Map<number, Error>();
  setIssueState(
    _repo: string,
    number: number,
    state: "open" | "closed",
    reason?: "completed" | "not_planned",
  ): Promise<{ issue: IssueSummary; changed: boolean }> {
    const issue = this.issues.get(number);
    if (issue === undefined) return Promise.reject(new Error("no issue"));
    const failure = state === "closed" ? this.closeFailures.get(number) : undefined;
    if (failure !== undefined) return Promise.reject(failure);
    this.writes.push(state === "closed" ? "close" : "open");
    if (state === "closed") this.closed.push({ number, reason });
    issue.state = state === "closed" ? "CLOSED" : "OPEN";
    return Promise.resolve({
      issue: {
        number,
        title: issue.title,
        state,
        labels: [],
        author: issue.author,
        url: `https://github.com/octo/app/issues/${String(number)}`,
        commentCount: 0,
        updatedAt: "",
      },
      changed: true,
    });
  }
  /** Issue numbers read with their comments, in order. */
  reads: number[] = [];
  /** Makes every read of an issue with its comments fail with this error. */
  readFailure: Error | undefined;
  /** One issue with the comments in `comments`, as the issues API gives it. */
  readIssue(repo: string, number: number): Promise<IssueDetail> {
    if (this.readFailure !== undefined) return Promise.reject(this.readFailure);
    const issue = this.issues.get(number);
    if (issue === undefined) return Promise.reject(new Error("no issue"));
    this.reads.push(number);
    // Numbered as commentOnIssue numbers them, so a posted comment is found by its URL.
    const comments = this.comments.flatMap((comment, index) =>
      comment.number === number
        ? [
            {
              author: "someone",
              body: comment.body,
              url: `https://github.com/${repo}/issues/${String(number)}#issuecomment-${String(index + 1)}`,
              createdAt: "",
            },
          ]
        : [],
    );
    // Like GitHub, one read gives at most the first 100 comments and counts them all.
    return Promise.resolve({
      number,
      title: issue.title,
      body: issue.body,
      state: issue.state === "OPEN" ? "open" : "closed",
      stateReason: null,
      labels: [],
      author: issue.author,
      url: `https://github.com/${repo}/issues/${String(number)}`,
      commentCount: comments.length,
      updatedAt: issue.updatedAt ?? "",
      comments: comments.slice(0, 100),
      parent: null,
      subIssues: [],
    });
  }
  /** Adds an open issue of octo/app; a numeric parent is another issue of octo/app. */
  add(issue: {
    number: number;
    title: string;
    body?: string;
    author?: string;
    state?: "OPEN" | "CLOSED";
    parent?: number | IssueRef | null;
    blockedBy?: OpenIssue["blockedBy"];
  }): FakeIssue {
    const added: FakeIssue = {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      author: issue.author ?? "someone",
      state: issue.state ?? "OPEN",
      parent: ref(issue.parent),
      blockedBy: issue.blockedBy ?? [],
    };
    this.issues.set(issue.number, added);
    return added;
  }
  /** Adds an open issue of another repo, which only that repo's open list gives. */
  addIn(
    repo: string,
    issue: { number: number; title: string; body?: string; parent?: number | IssueRef | null },
  ): void {
    this.elsewhere.set(`${repo}#${String(issue.number)}`, {
      repo,
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      author: "someone",
      state: "OPEN",
      parent: ref(issue.parent),
      blockedBy: [],
    });
  }
  /** Attaches the issue under another parent, or detaches it with null. */
  move(number: number, parent: number | IssueRef | null): void {
    const issue = this.issues.get(number);
    if (issue === undefined) throw new Error(`no issue ${String(number)}`);
    issue.parent = ref(parent);
  }
  /** The issue with the links GitHub's GraphQL read gives for it. */
  private linked(issue: FakeIssue & { repo?: string }): OpenIssue {
    const repo = (issue.repo ?? "octo/app").toLowerCase();
    return {
      ...issue,
      parent: issue.parent ?? null,
      container: [...this.issues.values(), ...this.elsewhere.values()].some(
        (other) =>
          other.parent?.repo.toLowerCase() === repo && other.parent.number === issue.number,
      ),
      blockedBy: issue.blockedBy ?? [],
    };
  }
  /**
   * Like the GraphQL read: the newest open issues, at most the limit, with their links. A repo
   * other than octo/app with issues of its own lists those; any other lists octo/app's.
   */
  openIssues(repo = "octo/app"): Promise<OpenIssue[]> {
    const own = [...this.elsewhere.values()].filter(
      (issue) => issue.repo.toLowerCase() === repo.toLowerCase(),
    );
    return Promise.resolve(
      (own.length > 0 ? own : [...this.issues.values()])
        .filter((issue) => issue.state === "OPEN")
        .sort((a, b) => b.number - a.number)
        .slice(0, OPEN_ISSUES_LIMIT)
        .map((issue) => this.linked(issue)),
    );
  }
  issue(repo: string, number: number): Promise<Issue & IssueLinks> {
    const issue =
      this.elsewhere.get(`${repo}#${String(number)}`) ??
      (repo.toLowerCase() === "octo/app" || this.elsewhere.size === 0
        ? this.issues.get(number)
        : undefined);
    return issue === undefined
      ? Promise.reject(new Error("no issue"))
      : Promise.resolve(this.linked(issue));
  }
  /** How many batched issue reads were made. */
  batchReads = 0;
  /**
   * Like the aliased GraphQL read: each issue `issue` gives, by `repo#number` in lower case. An
   * issue that read fails for is left out, as GitHub answers a missing alias with null.
   */
  async issueBatch(issues: readonly IssueRef[]): Promise<Map<string, Issue & IssueLinks>> {
    this.batchReads += 1;
    const found = new Map<string, Issue & IssueLinks>();
    for (const { repo, number } of issues) {
      try {
        found.set(issueKey({ repo, number }), await this.issue(repo, number));
      } catch {
        // Left out, like an alias GitHub answers with null.
      }
    }
    return found;
  }
  /** How many sub-issue list reads were made. */
  subIssueReads = 0;
  /** Like the GraphQL read: each issue's sub-issues, from every repo this fake holds. */
  subIssueLists(issues: readonly IssueRef[]): Promise<Map<string, SubIssue[]>> {
    this.subIssueReads += 1;
    const all = [
      ...[...this.issues.values()].map((issue) => ({ ...issue, repo: "octo/app" })),
      ...this.elsewhere.values(),
    ];
    const lists = new Map<string, SubIssue[]>();
    for (const parent of issues) {
      lists.set(
        issueKey(parent),
        all
          .filter(
            (issue) =>
              issue.parent?.repo.toLowerCase() === parent.repo.toLowerCase() &&
              issue.parent.number === parent.number,
          )
          .map((issue) => ({
            repo: issue.repo,
            number: issue.number,
            title: issue.title,
            body: issue.body,
            state: issue.state,
            stateReason: issue.state === "CLOSED" ? (issue.stateReason ?? "COMPLETED") : null,
            container: this.linked(issue).container,
          })),
      );
    }
    return Promise.resolve(lists);
  }
  /** Reopens that fail before one goes through. */
  reopenFailures = 0;
  reopenIssue(_repo: string, number: number): Promise<void> {
    if (this.reopenFailures > 0) {
      this.reopenFailures -= 1;
      return Promise.reject(new Error("GitHub is down"));
    }
    this.reopened.push(number);
    return Promise.resolve();
  }
  defaultBranch(): Promise<string> {
    return Promise.resolve("main");
  }
  /** Every PR, merge state, and commit check read, in order, as `pr:5`, `state:9`, or `checks:<sha>`. */
  ghReads: string[] = [];
  pullRequest(_repo: string, number: number): Promise<PullRequest> {
    this.ghReads.push(`pr:${String(number)}`);
    const pr = this.prs.get(number);
    return pr === undefined
      ? Promise.reject(new Error(`no PR ${String(number)}`))
      : Promise.resolve({ ...pr });
  }
  mergeState(_repo: string, number: number): Promise<MergeState> {
    this.ghReads.push(`state:${String(number)}`);
    const pr = this.prs.get(number);
    if (pr === undefined) return Promise.reject(new Error(`no PR ${String(number)}`));
    return Promise.resolve({
      number: pr.number,
      state: pr.state,
      headSha: pr.headSha,
      mergeSha: pr.mergeSha,
    });
  }
  merge(_repo: string, number: number, headSha: string): Promise<string> {
    const pr = this.prs.get(number);
    if (pr?.state === "MERGED") {
      return Promise.reject(new AlreadyMergedError(number, pr.mergeSha, pr.headSha));
    }
    if (pr === undefined || pr.headSha !== headSha) return Promise.reject(new Error("head moved"));
    this.merged.push(number);
    pr.state = "MERGED";
    pr.mergeSha = number === 9 ? "8".repeat(40) : MERGE;
    this.ownMerges.add(pr.mergeSha);
    return Promise.resolve(pr.mergeSha);
  }
  /** Merge commits this fake made, which carry Hephaestus's marker. */
  ownMerges = new Set<string>();
  mergedWith(_repo: string, mergeSha: string): Promise<boolean | undefined> {
    return Promise.resolve(this.ownMerges.has(mergeSha));
  }
  commitChecks(_repo: string, sha: string): Promise<CheckSummary> {
    this.ghReads.push(`checks:${sha}`);
    return Promise.resolve(this.commits.get(sha) ?? checks("pending"));
  }
  /** Commits with a GitHub Actions run that has not finished. */
  runningWorkflows = new Set<string>();
  /** Commits whose GitHub Actions runs have all finished. */
  finishedWorkflows = new Set<string>();
  workflowRuns(_repo: string, sha: string): Promise<"none" | "unfinished" | "finished"> {
    this.ghReads.push(`runs:${sha}`);
    if (this.runningWorkflows.has(sha)) return Promise.resolve("unfinished");
    return Promise.resolve(this.finishedWorkflows.has(sha) ? "finished" : "none");
  }
  closePullRequest(_repo: string, number: number): Promise<boolean> {
    const pr = this.prs.get(number);
    if (pr === undefined) return Promise.reject(new Error(`no PR ${String(number)}`));
    const failure = this.closeFailures.get(number);
    if (failure !== undefined) return Promise.reject(failure);
    if (pr.state !== "OPEN") return Promise.resolve(false);
    pr.state = "CLOSED";
    return Promise.resolve(true);
  }
  revertPullRequest(_repo: string, number: number): Promise<number> {
    this.reverted.push(number);
    this.prs.set(9, pr(9, SHA2, { headBranch: "revert-5" }));
    return Promise.resolve(9);
  }
}

function ref(parent: number | IssueRef | null | undefined): IssueRef | null {
  if (parent === undefined || parent === null) return null;
  return typeof parent === "number" ? { repo: "octo/app", number: parent } : parent;
}

export function pr(
  number: number,
  headSha: string,
  fields: Partial<PullRequest> = {},
): PullRequest {
  return {
    number,
    url: `https://github.com/octo/app/pull/${String(number)}`,
    state: "OPEN",
    headSha,
    headBranch: "factory/0123abcd-task-1",
    baseBranch: "main",
    fromFork: false,
    mergeSha: null,
    title: "feat(app): do the thing",
    mergeable: "MERGEABLE",
    files: ["src/app.ts"],
    filesComplete: true,
    checks: "success",
    failedChecks: [],
    checkNames: ["ci"],
    body: "Closes #5.\n\n## Deploy requirements\n\nnone\n",
    size: null,
    ...fields,
  };
}

export class FakeT3 {
  launches: LaunchOptions[] = [];
  sends: { threadId: string; message: string }[] = [];
  launchThread(
    options: LaunchOptions,
  ): Promise<{ threadId: string; runId: null; projectId: string }> {
    this.launches.push(options);
    return Promise.resolve({
      threadId: `t${String(this.launches.length)}`,
      runId: null,
      projectId: "proj",
    });
  }
  /** The threads this fake started with exactly `title` on the environment, newest first. */
  threadsTitled(environmentId: string, title: string): Promise<string[]> {
    return Promise.resolve(
      this.launches
        .flatMap((launch, index) =>
          launch.environmentId === environmentId && launch.title === title
            ? [`t${String(index + 1)}`]
            : [],
        )
        .reverse(),
    );
  }
  settled: string[] = [];
  settle(_environmentId: string, threadId: string): Promise<void> {
    this.settled.push(threadId);
    return Promise.resolve();
  }
  /** Sends T3 applies and then loses the reply to, before one answers. */
  sendLostReplies = 0;
  /** Request ids T3 has applied, so a retried send is applied once, as T3 does. */
  private sentRequests = new Set<string>();
  send(
    _environmentId: string,
    threadId: string,
    message: string,
    clientRequestId?: string,
  ): Promise<void> {
    if (clientRequestId === undefined || !this.sentRequests.has(clientRequestId)) {
      this.sends.push({ threadId, message });
      if (clientRequestId !== undefined) this.sentRequests.add(clientRequestId);
    }
    if (this.sendLostReplies > 0) {
      this.sendLostReplies -= 1;
      return Promise.reject(new Error("the reply from T3 was lost"));
    }
    return Promise.resolve();
  }
  /** Each model change T3 applied, in order. */
  configures: {
    threadId: string;
    providerInstanceId: string;
    model: string;
    options?: { id: string; value: string | boolean }[];
  }[] = [];
  /** Model changes T3 refuses before one goes through. */
  configureFailures = 0;
  /** Model changes T3 applies and then loses the reply to, before one answers. */
  configureLostReplies = 0;
  /** Reads of a thread's model that fail before one goes through. */
  selectionFailures = 0;
  /** The instance and model T3 runs each thread on, as a read of it reports. */
  selections = new Map<string, { providerInstanceId: string; model: string }>();
  selection(
    _environmentId: string,
    threadId: string,
  ): Promise<{ providerInstanceId: string; model: string }> {
    if (this.selectionFailures > 0) {
      this.selectionFailures -= 1;
      return Promise.reject(new Error("the worker is offline"));
    }
    const launched = this.launches[Number(threadId.slice(1)) - 1];
    const selection = this.selections.get(threadId) ?? {
      providerInstanceId: launched?.providerInstanceId ?? "",
      model: launched?.model ?? "",
    };
    return Promise.resolve(selection);
  }
  configure(
    _environmentId: string,
    threadId: string,
    selection: {
      providerInstanceId: string;
      model: string;
      options?: { id: string; value: string | boolean }[];
    },
  ): Promise<void> {
    if (this.configureFailures > 0) {
      this.configureFailures -= 1;
      return Promise.reject(new Error("the worker is offline"));
    }
    if (this.gone.has(threadId)) {
      return Promise.reject(
        new T3ToolError("t3_thread_configure", "thread_not_found", "no thread"),
      );
    }
    this.configures.push({ threadId, ...selection });
    this.selections.set(threadId, {
      providerInstanceId: selection.providerInstanceId,
      model: selection.model,
    });
    if (this.configureLostReplies > 0) {
      this.configureLostReplies -= 1;
      return Promise.reject(new Error("the reply from T3 was lost"));
    }
    return Promise.resolve();
  }
  /** What T3 reports for each thread; a thread not listed failed in run r1 and is not snoozed. */
  states = new Map<
    string,
    { status: string; latestRunId: string | null; snoozedUntil: string | null }
  >();
  /** Reads of T3's thread state that fail before one goes through. */
  stateFailures = 0;
  /** Threads T3 no longer has. */
  gone = new Set<string>();
  threadState(
    _environmentId: string,
    threadId: string,
  ): Promise<{ status: string; latestRunId: string | null; snoozedUntil: string | null }> {
    if (this.stateFailures > 0) {
      this.stateFailures -= 1;
      return Promise.reject(new Error("the worker is offline"));
    }
    if (this.gone.has(threadId)) {
      return Promise.reject(new T3ToolError("t3_thread_read", "thread_not_found", "no thread"));
    }
    return Promise.resolve(
      this.states.get(threadId) ?? { status: "failed", latestRunId: "r1", snoozedUntil: null },
    );
  }
  clones: { repo: string; path: string; title: string }[] = [];
  cloneProject(_environmentId: string, repo: string, path: string, title: string): Promise<string> {
    this.clones.push({ repo, path, title });
    return Promise.resolve("proj");
  }
  projects(): Promise<{ projectId: string; workspaceRoot: string }[]> {
    return Promise.resolve([]);
  }
}

export interface Harness {
  db: Database;
  tasks: TaskStore;
  events: ThreadEvents;
  github: FakeGitHub;
  t3: FakeT3;
  intake: Intake;
  pipeline: Pipeline;
  config: FactoryConfig;
  ready: {
    environmentId: string;
    label: string;
    home: string | null;
    /** The provider each coding job runs on the worker, as its sign-ins set it. */
    jobs?: Record<FactoryJob, Provider>;
    /** The providers the worker runs; both when a test sets none. */
    runnable?: Provider[];
  }[];
  /** The setup threads the worker manager holds, which the pipeline does not settle. */
  setupThreads: Set<string>;
  /** Each board change the pipeline mirrors, in order, for tasks with a Hermes task id. */
  board: string[];
  /** The Hermes board as the lead and Hermes leave it, which the pipeline reads. */
  hermes: FakeBoardState;
  /** The board the pipeline calls, which records into `board`; a test may replace its methods. */
  hermesBoard: PipelineBoard;
  /** A new pipeline on the same store, as after a service restart; it keeps nothing in memory. */
  restart(): Pipeline;
  setClock(ms: number): void;
  /** Ends a thread with a final assistant message. */
  finish(threadId: string, text: string, status?: string): void;
  /** Ends a thread on the provider's usage limit, as T3 reports it: failed, with an error item. */
  limit(threadId: string, text?: string, runId?: string): void;
  /** Why the usage reserve holds new threads, by `<environment>:<provider>`, and how often usage was read again. */
  usage: { holds: Map<string, string>; refreshes: number };
}

export interface FakeBoardState {
  /** Why each task something other than Hephaestus parked is parked, by task id. */
  parked: Map<string, string>;
  /** The parked tasks Hermes gave up on after their runs failed, rather than a block. */
  gaveUp: Set<string>;
  /** How often the pipeline read the board to tell which tasks are parked; one read covers many tasks. */
  reads: number;
  /** Makes reading the board fail, as a Hermes CLI that times out would. */
  readFails: boolean;
  /** Makes hand-backs fail, as for a task Hermes cannot move. */
  handBackFails: boolean;
  /** The tasks a Hermes worker has claimed and is running now. */
  claimed: Set<string>;
}
export function harness(configure: (config: FactoryConfig) => void = () => undefined): Harness {
  let clock = Date.parse("2026-11-25T12:00:00Z");
  const now = (): Date => new Date(clock);
  const db = openStore(":memory:");
  const tasks = new TaskStore(db, now);
  const events = new ThreadEvents(db, now);
  const github = new FakeGitHub();
  const t3 = new FakeT3();
  const config = sampleConfig();
  config.factory.triageAlertMinutes = 0;
  configure(config);
  const ready: Harness["ready"] = [{ environmentId: "w1", label: "w1", home: "/home/w" }];
  const setupThreads = new Set<string>();
  const workers = {
    // A worker without jobs of its own runs each job where the config says, as one with both
    // providers signed in does.
    readyWorkers: () =>
      ready.map((worker) => ({
        jobs: {
          implement: jobProvider(config.factory, "implement"),
          review: jobProvider(config.factory, "review"),
        },
        runnable: ["claude", "codex"],
        ...worker,
      })),
    worker: (environmentId: string) =>
      ready.find((worker) => worker.environmentId === environmentId),
    heldThreads: () => setupThreads,
  } as unknown as Pick<WorkerManager, "readyWorkers" | "worker" | "heldThreads">;
  const threads = new FactoryThreads(t3 as unknown as T3Adapter, events);
  const intake = new Intake({ db, tasks, github, config: () => config, now });
  const board: string[] = [];
  const hermes: FakeBoardState = {
    parked: new Map(),
    gaveUp: new Set(),
    reads: 0,
    readFails: false,
    handBackFails: false,
    claimed: new Set(),
  };
  const recordingBoard: PipelineBoard = {
    setStage: (id, stage, threadId) => {
      board.push(`${id} ${stage}${threadId === undefined ? "" : ` ${threadId}`}`);
      return Promise.resolve();
    },
    handBack: (id, note) => {
      if (hermes.handBackFails) return Promise.reject(new Error(`Task ${id} cannot move`));
      hermes.parked.delete(id);
      board.push(`${id} hand back: ${note}`);
      return Promise.resolve();
    },
    outsideBlocks: (ids) => {
      hermes.reads += 1;
      if (hermes.readFails) return Promise.reject(new Error("hermes hephaestus show timed out"));
      return Promise.resolve(
        new Map(
          ids.flatMap((id) => {
            const reason = hermes.parked.get(id);
            return reason === undefined
              ? []
              : [[id, { reason, gaveUp: hermes.gaveUp.has(id) }] as const];
          }),
        ),
      );
    },
    park: (id, note) => {
      board.push(`${id} park: ${note}`);
      return Promise.resolve();
    },
    holdWaiting: (id, note) => {
      // A task a worker claimed, or one Hermes or the lead blocked, is not waiting, so it stays.
      if (hermes.claimed.has(id) || hermes.parked.has(id)) return Promise.resolve(false);
      board.push(`${id} park: ${note}`);
      return Promise.resolve(true);
    },
  };
  const usage: Harness["usage"] = { holds: new Map(), refreshes: 0 };
  const build = (): Pipeline =>
    new Pipeline({
      db,
      tasks,
      github,
      workers,
      t3: t3,
      threads,
      events,
      config: () => ({ id: 3, document: config }),
      install: "0123abcd-ffff-4fff-8fff-ffffffffffff",
      board: () => recordingBoard,
      now,
      checksSettleMs: 0,
      usage: {
        holdBecause: (environmentId, provider) => usage.holds.get(`${environmentId}:${provider}`),
        refresh: () => {
          usage.refreshes += 1;
        },
      },
    });
  const pipeline = build();
  let item = 0;
  return {
    db,
    tasks,
    events,
    github,
    t3,
    intake,
    pipeline,
    config,
    ready,
    setupThreads,
    board,
    hermes,
    hermesBoard: recordingBoard,
    restart: build,
    usage,
    setClock: (ms) => {
      clock = ms;
    },
    finish: (threadId, text, status = "completed") => {
      const launch = t3.launches.find((_, index) => `t${String(index + 1)}` === threadId);
      const environmentId = launch?.environmentId ?? "w1";
      item += 1;
      events.upsertItems(environmentId, threadId, [
        {
          itemId: `final-${String(item)}`,
          position: item,
          type: "assistant_message",
          status: "completed",
          text,
        },
      ]);
      events.setStatus(environmentId, threadId, status);
      // T3 reports a thread waiting on a question the same way when the pipeline asks again.
      if (status === "waiting")
        t3.states.set(threadId, { status, latestRunId: null, snoozedUntil: null });
    },
    limit: (threadId, text = "You've hit your usage limit. Try again at 4:27 PM.", runId) => {
      item += 1;
      events.upsertItems("w1", threadId, [
        {
          itemId: `error-${String(item)}`,
          position: item,
          type: "error",
          status: "failed",
          text,
          ...(runId === undefined ? {} : { runId }),
        },
      ]);
      events.setStatus("w1", threadId, "failed");
    },
  };
}

export function implementResult(prNumber: number, headSha: string): string {
  return `Opened the PR.\n\n\`\`\`hephaestus-result\n{"status": "done", "pr": ${String(prNumber)}, "headSha": "${headSha}"}\n\`\`\``;
}

export function reviewResult(
  verdict: "approve" | "changes",
  headSha: string,
  findings = "",
  advisory = "",
): string {
  return `\`\`\`hephaestus-result\n${JSON.stringify({ verdict, headSha, findings, advisory })}\n\`\`\``;
}

/** A check summary: `names` ran, and every one finished unless the state is pending or none. */
export function checks(
  state: CheckState,
  names = state === "none" ? [] : ["ci"],
  failed: string[] = [],
): CheckSummary {
  return { state, failed, names, finished: state === "pending" ? [] : names };
}

/** The one item a call returns, such as the one task admitting a leaf issue makes. */
export async function only<T>(items: Promise<readonly T[]>): Promise<T> {
  const all = await items;
  const [item] = all;
  if (all.length !== 1 || item === undefined) {
    throw new Error(`expected one item, got ${String(all.length)}`);
  }
  return item;
}

/**
 * A board for intake that records each batch of board tasks it is asked to create, and answers
 * each task with the id `create` gives, as parked when it asked to be. A `create` that throws
 * fails the whole batch, as a failed Hermes process does.
 */
export function intakeBoard(create: (task: NewTask) => Promise<string> | string): {
  board: () => Pick<FactoryBoard, "createTasks" | "park" | "holdWaiting">;
  batches: NewTask[][];
  parked: string[];
  /** The tasks parked for a pause, which only a task no worker claimed is. */
  held: string[];
  /** Board tasks a worker claimed, which a pause leaves running. */
  claimed: Set<string>;
} {
  const batches: NewTask[][] = [];
  const parked: string[] = [];
  const held: string[] = [];
  const claimed = new Set<string>();
  const board = {
    createTasks: async (tasks: readonly NewTask[]) => {
      batches.push([...tasks]);
      const created = [];
      for (const task of tasks) {
        created.push({
          id: await create(task),
          status: task.park === undefined ? "ready" : "scheduled",
        });
      }
      return created;
    },
    park: (id: string, note: string) => {
      parked.push(`${id} ${note}`);
      return Promise.resolve();
    },
    holdWaiting: (id: string, note: string) => {
      if (claimed.has(id)) return Promise.resolve(false);
      held.push(`${id} ${note}`);
      return Promise.resolve(true);
    },
  };
  return { board: () => board, batches, parked, held, claimed };
}
