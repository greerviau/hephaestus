import { z } from "zod";
import { projectKey, type ProjectConfig } from "../config/document.js";
import type { GitHub, PullRequestFile, PullRequestReview } from "./github.js";
import { NotAFactoryProjectError } from "./intake.js";
import { tool } from "./tool.js";

/** A diff longer than this many characters is cut, so one large PR cannot fill the chat agent's context. */
export const MAX_DIFF_CHARS = 30_000;

/** The most changed files `read_pull_request_diff` lists. */
export const MAX_LISTED_FILES = 300;

/** The most comments of each kind `list_pull_request_comments` returns, newest kept. */
export const MAX_LISTED_COMMENTS = 100;

/** A PR's body or a comment's text longer than this is cut. */
export const MAX_PR_TEXT = 8_000;

const repo = z.string().describe("owner/repo of a factory project");
const prNumber = z.number().int().positive();

export type PrApi = Pick<
  GitHub,
  | "pullRequestDetail"
  | "pullRequestReviews"
  | "pullRequestFiles"
  | "pullRequestComments"
  | "commentOnPullRequest"
>;

/** What the factory's own review recorded for the task a PR belongs to. */
export interface FactoryReview {
  task: number;
  stage: string;
  /** Whether a review thread approved exactly the PR's current head commit. */
  approvedAtHead: boolean;
}

/** Finds the factory's review of a PR's head, or undefined when no task has that PR. */
export type FactoryReviewLookup = (
  repo: string,
  number: number,
  headSha: string,
) => FactoryReview | undefined;

function cut(text: string): string {
  if (text.length <= MAX_PR_TEXT) return text;
  return `${text.slice(0, MAX_PR_TEXT)}\n[cut: ${String(text.length - MAX_PR_TEXT)} more characters]`;
}

/** The newest items, at most MAX_LISTED_COMMENTS, with a note naming how many were left out. */
function newest<T>(items: readonly T[], what: string): { items: T[]; note?: string } {
  if (items.length <= MAX_LISTED_COMMENTS) return { items: [...items] };
  return {
    items: items.slice(-MAX_LISTED_COMMENTS),
    note: `The newest ${String(MAX_LISTED_COMMENTS)} of ${String(items.length)} ${what}.`,
  };
}

/** Each reviewer's latest review that decides, since a later comment-only review leaves an approval standing. */
function latestDecisive(reviews: readonly PullRequestReview[]): PullRequestReview[] {
  const latest = new Map<string, PullRequestReview>();
  for (const review of reviews) {
    if (review.state === "COMMENTED") continue;
    latest.set(review.author.toLowerCase(), review);
  }
  return [...latest.values()];
}

const checkName = (id: string): string => id.replace(/^(check|status):/, "");

function fileDiff(file: PullRequestFile): string {
  const before = file.previousPath ?? file.path;
  const header = [
    `diff --git a/${before} b/${file.path}`,
    `--- ${file.status === "added" ? "/dev/null" : `a/${before}`}`,
    `+++ ${file.status === "removed" ? "/dev/null" : `b/${file.path}`}`,
  ];
  const body = file.patch ?? "[GitHub gives no diff for this file: it is binary or too large]";
  return `${[...header, body].join("\n")}\n`;
}

/**
 * The pull request actions on factory projects. Each checks the repo against the deployed config
 * first, so no repo outside it is read or commented on, and passes the config's spelling to GitHub.
 */
export class ProjectPulls {
  constructor(
    private readonly api: PrApi | undefined,
    private readonly projects: () => Record<string, ProjectConfig> | undefined,
    private readonly factoryReview: FactoryReviewLookup = () => undefined,
  ) {}

  private target(repo: string): { api: PrApi; repo: string } {
    const key = projectKey(this.projects(), repo);
    if (key === undefined) throw new NotAFactoryProjectError(repo);
    if (this.api === undefined) throw new Error("GitHub is not available.");
    return { api: this.api, repo: key };
  }

  async read(repo: string, number: number): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    const pr = await target.api.pullRequestDetail(target.repo, number);
    const reviews = latestDecisive(await target.api.pullRequestReviews(target.repo, number));
    const factory = this.factoryReview(target.repo, number, pr.headSha);
    const githubApprovals = reviews.filter(
      (review) => review.state === "APPROVED" && review.commitId === pr.headSha,
    );
    const finished = new Set(pr.checks.finished);
    const failed = new Set(pr.checks.failed);
    return {
      pr: pr.number,
      url: pr.url,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      author: pr.author,
      head_branch: pr.headBranch,
      base_branch: pr.baseBranch,
      head_sha: pr.headSha,
      merge_state: pr.mergeState,
      changed_files: pr.changedFiles,
      additions: pr.additions,
      deletions: pr.deletions,
      created_at: pr.createdAt,
      updated_at: pr.updatedAt,
      merged_at: pr.mergedAt,
      body: cut(pr.body),
      checks: {
        state: pr.checks.state,
        failed: pr.checks.failed.map(checkName),
        pending: pr.checks.names.filter((name) => !finished.has(name)).map(checkName),
        passed: pr.checks.finished.filter((name) => !failed.has(name)).map(checkName),
      },
      approved_at_head: factory?.approvedAtHead === true || githubApprovals.length > 0,
      factory_review:
        factory === undefined
          ? "No factory task has this pull request, so the factory has not reviewed it."
          : { task: factory.task, stage: factory.stage, approved_at_head: factory.approvedAtHead },
      github_reviews: reviews.map((review) => ({
        author: review.author,
        state: review.state,
        commit: review.commitId,
        at_head: review.commitId === pr.headSha,
        submitted_at: review.submittedAt,
      })),
    };
  }

  async diff(
    repo: string,
    number: number,
    path: string | undefined,
    options: { mergedOnly?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    const { pr, files } = await target.api.pullRequestFiles(target.repo, number, options);
    const fullDiff = `${pr.url}/files`;
    const chosen =
      path === undefined
        ? files
        : files.filter((file) => file.path === path || file.previousPath === path);
    if (path !== undefined && chosen.length === 0) {
      throw new Error(`${path} is not among the files ${target.repo}#${String(number)} changes.`);
    }
    const listed = files.slice(0, MAX_LISTED_FILES);
    const text = chosen.map(fileDiff).join("");
    const truncated = text.length > MAX_DIFF_CHARS;
    // Cut at a line end, so the last line shown is whole.
    const end = truncated
      ? text.lastIndexOf("\n", MAX_DIFF_CHARS - 1) + 1 || MAX_DIFF_CHARS
      : text.length;
    return {
      pr: pr.number,
      url: pr.url,
      head_sha: pr.headSha,
      ...(options.mergedOnly === true ? { merged_at: pr.mergedAt } : {}),
      files: listed.map((file) => ({
        path: file.path,
        ...(file.previousPath === null ? {} : { previous_path: file.previousPath }),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      })),
      ...(files.length > listed.length
        ? {
            files_note: `The first ${String(listed.length)} of ${String(files.length)} changed files.`,
          }
        : {}),
      diff: text.slice(0, end),
      truncated,
      ...(truncated
        ? {
            truncated_note: `The diff is ${String(text.length)} characters, over the limit of ${String(MAX_DIFF_CHARS)}, so only the first ${String(end)} are shown. ${path === undefined ? "Pass path to read one file's diff, or see" : "See"} the full diff at ${fullDiff}.`,
            full_diff: fullDiff,
          }
        : {}),
    };
  }

  async comments(repo: string, number: number): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    const found = await target.api.pullRequestComments(target.repo, number);
    const reviews = newest(
      found.reviews.filter((review) => review.body.trim() !== "" || review.state !== "COMMENTED"),
      "reviews",
    );
    const inline = newest(found.inline, "comments on lines of the diff");
    const conversation = newest(found.conversation, "conversation comments");
    const notes = [reviews.note, inline.note, conversation.note].filter(
      (note): note is string => note !== undefined,
    );
    return {
      pr: number,
      reviews: reviews.items.map((review) => ({
        author: review.author,
        state: review.state,
        commit: review.commitId,
        submitted_at: review.submittedAt,
        url: review.url,
        body: cut(review.body),
      })),
      line_comments: inline.items.map((comment) => ({
        author: comment.author,
        path: comment.path,
        line: comment.line,
        commit: comment.commitId,
        created_at: comment.createdAt,
        url: comment.url,
        body: cut(comment.body),
      })),
      conversation: conversation.items.map((comment) => ({
        author: comment.author,
        created_at: comment.createdAt,
        url: comment.url,
        body: cut(comment.body),
      })),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }

  async comment(repo: string, number: number, body: string): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    if (body.trim() === "") throw new Error("The comment is empty; nothing was posted.");
    return { url: await target.api.commentOnPullRequest(target.repo, number, body) };
  }
}

const PULLS_ONLY =
  "It works on pull requests of factory projects only: it refuses a repo that is not a factory project, a number that does not exist, and an issue's number.";

const COMMUNICATOR = ["communicator"] as const;

const filePath = z
  .string()
  .optional()
  .describe("one changed file's path, to read only that file's diff; leave it out for all");

/**
 * The tools for reading the pull requests of factory projects from a chat, and commenting on them.
 * The descriptions say when to use each, because they are all the agent reads.
 */
export const PR_TOOLS = [
  tool({
    name: "read_pull_request",
    description: `Read one pull request of a factory project: its state, title, body, branches, head commit, the head commit's CI checks (passed, failed, pending), and whether it is approved at its head commit, by the factory's reviewer or on GitHub. A review given on an older commit does not count as approval of the head. Use it to answer why a PR waits or whether its checks passed. It reads only. ${PULLS_ONLY}`,
    shape: { repo, pr_number: prNumber },
    roles: COMMUNICATOR,
    readOnly: true,
    run: ({ repo, pr_number }, { pulls }) => pulls.read(repo, pr_number),
  }),
  tool({
    name: "read_pull_request_diff",
    description: `List the files a pull request of a factory project changes, with their additions and deletions, and give its diff. Pass path to read one file's diff. A diff over ${String(MAX_DIFF_CHARS)} characters is cut: then truncated is true and truncated_note says so and gives the link to the full diff; tell the person the diff was cut. It reads only. ${PULLS_ONLY}`,
    shape: { repo, pr_number: prNumber, path: filePath },
    roles: COMMUNICATOR,
    readOnly: true,
    run: ({ repo, pr_number, path }, { pulls }) => pulls.diff(repo, pr_number, path),
  }),
  tool({
    name: "read_merged_pull_request_diff",
    description: `List the files a merged pull request of a factory project changes, with their additions and deletions, and give its diff, to look for defects that passed review. Pass path to read one file's diff. A diff over ${String(MAX_DIFF_CHARS)} characters is cut: then truncated is true and truncated_note says so. It reads only, and refuses a pull request that has not merged. ${PULLS_ONLY}`,
    shape: { repo, pr_number: prNumber, path: filePath },
    roles: ["improver"],
    readOnly: true,
    run: ({ repo, pr_number, path }, { pulls }) =>
      pulls.diff(repo, pr_number, path, { mergedOnly: true }),
  }),
  tool({
    name: "list_pull_request_comments",
    description: `List a pull request's reviews, its comments on lines of the diff, and its conversation comments, oldest first, each with its author and URL. It reads only. ${PULLS_ONLY}`,
    shape: { repo, pr_number: prNumber },
    roles: COMMUNICATOR,
    readOnly: true,
    run: ({ repo, pr_number }, { pulls }) => pulls.comments(repo, pr_number),
  }),
  tool({
    name: "comment_pull_request",
    description: `Post a comment on a pull request's conversation and return the comment's URL. Use it only when a person asks in the conversation for a comment on this pull request, and post what they asked for. It does not review, approve, merge, or close the pull request. If the body is empty, nothing is posted. ${PULLS_ONLY}`,
    shape: {
      repo,
      pr_number: prNumber,
      body: z.string().describe("the comment, in Markdown"),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: ({ repo, pr_number, body }, { pulls }) => pulls.comment(repo, pr_number, body),
  }),
];
