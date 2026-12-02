import { untrustedNotice, untrustedWrapper } from "./screener.js";
import { z } from "zod";
import { projectKey, type ProjectConfig } from "../config/document.js";
import type { GitHub, IssueDetail, IssueSummary, LinkedIssue } from "./github.js";
import { NotAFactoryProjectError, type IssueTreeMember } from "./intake.js";

/** The tools for finding and managing the issues of factory projects from a chat. */
export const ISSUE_TOOLS = [
  "list_issues",
  "read_issue",
  "edit_issue",
  "set_issue_state",
  "label_issue",
] as const;

export type IssueTool = (typeof ISSUE_TOOLS)[number];

/** The most issues `list_issues` returns, and how many it returns when no limit is given. */
export const MAX_LISTED_ISSUES = 100;
const DEFAULT_LISTED_ISSUES = 30;

/** An issue's body or a comment's text longer than this is cut, so one long issue cannot fill the chat agent's context. */
export const MAX_ISSUE_TEXT = 8_000;

/** A sub-issue's body longer than this is cut in its tree, so a large tree fits one read. */
const MAX_SUB_ISSUE_TEXT = 2_000;

/** The most sub-issues one read of a tree's top issue lists, so a large tree fits one read. */
export const MAX_LISTED_SUB_ISSUES = 50;

const repo = z.string().describe("owner/repo of a factory project");
const issueNumber = z.number().int().positive();
const labelList = z.array(z.string().trim().min(1)).max(20);

export const ISSUE_SHAPES = {
  list_issues: {
    repo,
    search: z
      .string()
      .optional()
      .describe("words to look for in the title, body, or comments, in GitHub search syntax"),
    labels: labelList.optional().describe("labels every listed issue must have"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LISTED_ISSUES)
      .optional()
      .describe(
        `how many issues to return, 1 to ${String(MAX_LISTED_ISSUES)}; default ${String(DEFAULT_LISTED_ISSUES)}`,
      ),
  },
  read_issue: { repo, issue_number: issueNumber },
  edit_issue: {
    repo,
    issue_number: issueNumber,
    title: z.string().optional().describe("the new title; leave it out to keep the title"),
    body: z.string().optional().describe("the whole new body; leave it out to keep the body"),
  },
  set_issue_state: {
    repo,
    issue_number: issueNumber,
    state: z.enum(["open", "closed"]).describe("closed to close the issue, open to reopen it"),
    reason: z
      .enum(["completed", "not_planned"])
      .optional()
      .describe("why it is closed; default completed. Only for closing"),
  },
  label_issue: {
    repo,
    issue_number: issueNumber,
    add: labelList.optional().describe("labels to add; each must already exist on the repo"),
    remove: labelList.optional().describe("labels to remove"),
  },
} satisfies Record<IssueTool, z.ZodRawShape>;

export type IssueRegister = <T extends IssueTool>(
  tool: T,
  description: string,
  run: (args: z.infer<z.ZodObject<(typeof ISSUE_SHAPES)[T]>>) => unknown,
) => void;

export type IssueApi = Pick<
  GitHub,
  "listIssues" | "readIssue" | "issueLinks" | "editIssue" | "setIssueState" | "labelIssue"
>;

function cut(text: string, limit = MAX_ISSUE_TEXT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[cut: ${String(text.length - limit)} more characters]`;
}

function present(issue: IssueSummary): Record<string, unknown> {
  return {
    issue: issue.number,
    url: issue.url,
    title: issue.title,
    state: issue.state,
    labels: issue.labels,
    author: issue.author,
    comments: issue.commentCount,
    updated_at: issue.updatedAt,
  };
}

function presentDetail(issue: IssueDetail): Record<string, unknown> {
  const shown = issue.comments.length;
  return {
    ...present(issue),
    state_reason: issue.stateReason,
    body: cut(issue.body),
    comments: issue.comments.map((comment) => ({
      author: comment.author,
      created_at: comment.createdAt,
      url: comment.url,
      body: cut(comment.body),
    })),
    ...(issue.commentCount > shown
      ? { comments_note: `The first ${String(shown)} of ${String(issue.commentCount)} comments.` }
      : {}),
  };
}

/**
 * An issue's parent and sub-issues, each with its number, title, and state; `title` marks a title
 * written outside the factory.
 */
function presentLinks(
  links: Awaited<ReturnType<IssueApi["issueLinks"]>>,
  title: (text: string) => string,
): Record<string, unknown> {
  const each = (linked: LinkedIssue): Record<string, unknown> => ({
    repo: linked.repo,
    issue: linked.number,
    title: title(linked.title),
    state: linked.state.toLowerCase(),
  });
  return {
    parent: links.parent === null ? null : each(links.parent),
    sub_issues: links.subIssues.map(each),
  };
}

/**
 * The issue actions on factory projects. Each checks the repo against the deployed config first,
 * so no repo outside it is read or changed, and passes the config's spelling to GitHub.
 */
export class ProjectIssues {
  constructor(
    private readonly api: IssueApi | undefined,
    private readonly projects: () => Record<string, ProjectConfig> | undefined,
  ) {}

  private target(repo: string): { api: IssueApi; repo: string } {
    const key = projectKey(this.projects(), repo);
    if (key === undefined) throw new NotAFactoryProjectError(repo);
    if (this.api === undefined) throw new Error("GitHub is not available.");
    return { api: this.api, repo: key };
  }

  async list(
    repo: string,
    search: string | undefined,
    labels: readonly string[] = [],
    limit = DEFAULT_LISTED_ISSUES,
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    // GitHub search ORs repeated scope qualifiers, so one in the term would reach other repos.
    const scoped = /(^|[\s(])-?(repo|org|user|owner):/i.exec(search ?? "");
    if (scoped !== null) {
      throw new Error(
        `A search cannot name a repo, org, or user (${scoped[2] ?? ""}:); it always covers ${target.repo} only.`,
      );
    }
    // A second state or kind qualifier widens the search past open issues.
    const kind = /(^|[\s(])-?(is|state|type):/i.exec(search ?? "");
    if (kind !== null) {
      throw new Error(
        `A search cannot name a state or kind (${kind[2] ?? ""}:); it always lists open issues only.`,
      );
    }
    const quoted = labels.filter((name) => name.includes('"'));
    if (quoted.length > 0) {
      throw new Error(`A label to filter by cannot contain a double quote: ${quoted.join(", ")}.`);
    }
    const { issues, more } = await target.api.listIssues(target.repo, {
      ...(search === undefined ? {} : { search }),
      labels,
      limit,
    });
    return {
      repo: target.repo,
      issues: issues.map(present),
      ...(more ? { more: "More open issues match; narrow the search or raise the limit." } : {}),
    };
  }

  async read(repo: string, number: number): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    const issue = await target.api.readIssue(target.repo, number);
    return {
      ...presentDetail(issue),
      ...(await this.links(target, number, (text) => text)),
    };
  }

  /**
   * The issue's parent and sub-issues, read after the issue so its refusals come first. A failed
   * read leaves them out with a note, since the issue itself was read.
   */
  private async links(
    target: { api: IssueApi; repo: string },
    number: number,
    title: (text: string) => string,
  ): Promise<Record<string, unknown>> {
    try {
      return presentLinks(await target.api.issueLinks(target.repo, number), title);
    } catch (error) {
      console.error(`Reading the links of ${target.repo}#${String(number)} failed`, error);
      return { links_note: "The issue's parent and sub-issues could not be read." };
    }
  }

  /**
   * Like {@link read}, with the title, body, and comments wrapped and marked as untrusted text.
   * The issues under it in `tree` follow, each with its place in the tree and its text wrapped.
   */
  async readUntrusted(
    repo: string,
    number: number,
    tree: readonly IssueTreeMember[] = [],
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    const issue = await target.api.readIssue(target.repo, number);
    // GitHub answers a transferred issue's old number with the issue in its new repo.
    const given = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(issue.url);
    const answered = given === null ? issue.url : `${given[1] ?? ""}#${given[2] ?? ""}`;
    if (answered.toLowerCase() !== `${target.repo}#${String(number)}`.toLowerCase()) {
      throw new Error(
        `${target.repo}#${String(number)} now answers as ${answered}; it may have moved, so nothing was read.`,
      );
    }
    const { tag, wrap } = untrustedWrapper();
    return {
      notice: untrustedNotice(tag),
      ...presentDetail(issue),
      title: wrap(issue.title),
      body: wrap(cut(issue.body)),
      comments: issue.comments.map((comment) => ({
        author: comment.author,
        created_at: comment.createdAt,
        url: comment.url,
        body: wrap(cut(comment.body)),
      })),
      ...(await this.links(target, number, wrap)),
      ...(tree.length === 0
        ? {}
        : {
            sub_issues: tree.slice(0, MAX_LISTED_SUB_ISSUES).map((member) => ({
              repo: member.repo,
              issue: member.number,
              parent: `${member.parent.repo}#${String(member.parent.number)}`,
              depth: member.depth,
              state: member.state.toLowerCase(),
              status: member.status,
              title: wrap(member.title),
              body: wrap(cut(member.body, MAX_SUB_ISSUE_TEXT)),
            })),
            sub_issues_note: `These are the issues under this one in its issue tree, depth first: parent names the issue each sits under, depth counts the levels below this one, and status says where each stands with the factory: waiting with this issue for the owner, filed by the factory and waiting, admitted, rejected, closed, not-workable for a repo that is not a factory project, not-read for one intake has not read yet, or own-tree for one the owner decides on separately. A body longer than ${String(MAX_SUB_ISSUE_TEXT)} characters is cut; read_issue gives a sub-issue of a factory project in full.${tree.length > MAX_LISTED_SUB_ISSUES ? ` The tree has ${String(tree.length - MAX_LISTED_SUB_ISSUES)} more issues past these ${String(MAX_LISTED_SUB_ISSUES)}; read_issue gives each one in a factory project.` : ""}`,
          }),
    };
  }

  async edit(
    repo: string,
    number: number,
    title: string | undefined,
    body: string | undefined,
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    if (title === undefined && body === undefined) {
      throw new Error("Pass a new title, a new body, or both; nothing was changed.");
    }
    if (title !== undefined && title.trim() === "") {
      throw new Error("An issue needs a title; the new title is empty.");
    }
    const issue = await target.api.editIssue(target.repo, number, {
      ...(title === undefined ? {} : { title: title.trim() }),
      ...(body === undefined ? {} : { body }),
    });
    return present(issue);
  }

  async setState(
    repo: string,
    number: number,
    state: "open" | "closed",
    reason: "completed" | "not_planned" | undefined,
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    if (state === "open" && reason !== undefined) {
      throw new Error("A reason is only for closing; leave it out to reopen.");
    }
    const { issue, changed } = await target.api.setIssueState(target.repo, number, state, reason);
    return {
      ...present(issue),
      ...(changed ? {} : { note: `The issue was already ${state}; nothing was changed.` }),
    };
  }

  async label(
    repo: string,
    number: number,
    add: readonly string[] = [],
    remove: readonly string[] = [],
  ): Promise<Record<string, unknown>> {
    const target = this.target(repo);
    if (add.length === 0 && remove.length === 0) {
      throw new Error("Pass labels to add, labels to remove, or both; nothing was changed.");
    }
    const both = add.filter((name) =>
      remove.some((other) => other.toLowerCase() === name.toLowerCase()),
    );
    if (both.length > 0) {
      throw new Error(`A label cannot be added and removed at once: ${both.join(", ")}.`);
    }
    const { issue, notOnIssue } = await target.api.labelIssue(target.repo, number, add, remove);
    return {
      ...present(issue),
      ...(notOnIssue.length === 0 ? {} : { not_on_issue: notOnIssue }),
    };
  }
}

const AFTER_ASKED =
  "Use it only when a person asks in the conversation for this change to this issue, and do what they asked.";
const ISSUES_ONLY =
  "It works on issues of factory projects only: it refuses a repo that is not a factory project, a number that does not exist, and a pull request's number.";

/**
 * Registers the issue tools. The descriptions say when to use each, because they are all the agent
 * reads. `untrusted` marks the text read_issue gives as written outside the factory, for a role that
 * reads strangers' issues.
 */
export function registerIssueTools(
  register: IssueRegister,
  issues: ProjectIssues,
  untrusted = false,
  treeOf?: (repo: string, number: number) => IssueTreeMember[],
): void {
  register(
    "list_issues",
    `List the open issues of a factory project, newest first, with each one's URL, labels, and number of comments. Pass search for words to look for, without repo, org, user, is, state, or type qualifiers, and labels for labels every issue must have. Use it before filing to find an issue that already covers the request. It reads only. Pull requests are never listed. ${ISSUES_ONLY}`,
    ({ repo, search, labels, limit }) => issues.list(repo, search, labels, limit),
  );
  register(
    "read_issue",
    `Read one issue of a factory project: its title, body, state, labels, up to 100 comments, oldest first, its parent issue, and its sub-issues, each with its number, title, and state. It reads only. ${ISSUES_ONLY}`,
    ({ repo, issue_number }) =>
      untrusted
        ? issues.readUntrusted(repo, issue_number, treeOf?.(repo, issue_number))
        : issues.read(repo, issue_number),
  );
  register(
    "edit_issue",
    `Replace an issue's title, body, or both, and return the issue's URL. Read the issue first and pass the whole new body, since it replaces the old one. ${AFTER_ASKED} It changes nothing else on the issue. ${ISSUES_ONLY}`,
    ({ repo, issue_number, title, body }) => issues.edit(repo, issue_number, title, body),
  );
  register(
    "set_issue_state",
    `Close an issue, as completed or not_planned, or reopen it, and return the issue's URL. Closing an issue the factory admitted abandons its task when no thread has started it. ${AFTER_ASKED} ${ISSUES_ONLY}`,
    ({ repo, issue_number, state, reason }) => issues.setState(repo, issue_number, state, reason),
  );
  register(
    "label_issue",
    `Add labels to an issue, remove labels from it, or both, and return the issue's URL and its labels. A label to add must already exist on the repo; it is never created. ${AFTER_ASKED} ${ISSUES_ONLY}`,
    ({ repo, issue_number, add, remove }) => issues.label(repo, issue_number, add, remove),
  );
}
