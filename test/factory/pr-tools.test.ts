import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { GitHub } from "../../src/factory/github.js";
import { FactoryMcp, ROLE_TOOLS } from "../../src/factory/mcp.js";
import { MAX_DIFF_CHARS, PR_TOOLS } from "../../src/factory/pr-tools.js";
import type { CommandRun } from "../../src/exec.js";
import { sampleConfig } from "../config/fixtures.js";
import { harness, SHA, SHA2 } from "./harness.js";

const TOKENS = { communicator: "c-token", lead: "l-token", improver: "i-token" };

interface Pull {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  head: string;
  checkRuns: { name: string; status: string; conclusion: string }[];
  statuses: { context: string; state: string }[];
  reviews: { user: { login: string }; state: string; commit_id: string; body: string }[];
  files: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
    previous_filename?: string;
  }[];
  lineComments: Record<string, unknown>[];
  comments: Record<string, unknown>[];
}

/** A gh that answers the REST calls the pull request tools make, from one repo's PRs. */
class FakeRest {
  pulls = new Map<number, Pull>();
  /** Issue numbers, which the pulls API answers 404 for. */
  issues = new Set<number>();
  writes: string[] = [];
  inputs: unknown[] = [];
  calls: string[][] = [];

  add(pull: Partial<Pull> & { number: number }): Pull {
    const full: Pull = {
      title: `PR ${String(pull.number)}`,
      body: "",
      state: "open",
      merged: false,
      head: SHA,
      checkRuns: [],
      statuses: [],
      reviews: [],
      files: [],
      lineComments: [],
      comments: [],
      ...pull,
    };
    this.pulls.set(pull.number, full);
    return full;
  }

  exec: CommandRun = (_file, args, _cwd, _timeout, input) => {
    this.calls.push(args);
    const notFound = (): Promise<string> =>
      Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"));
    const methodAt = args.indexOf("--method");
    const method = methodAt === -1 ? "GET" : (args[methodAt + 1] ?? "GET");
    const path = (args.find((arg) => arg.startsWith("repos/")) ?? "").replace(/\?.*$/, "");
    if (method !== "GET") {
      this.writes.push(`${method} ${path}`);
      this.inputs.push(input === undefined ? undefined : JSON.parse(input));
    }
    // A paginated read with `.[] | @json` prints one object per line.
    const lines = (items: unknown[]): Promise<string> =>
      Promise.resolve(items.map((item) => JSON.stringify(item)).join("\n") + "\n");
    const pullAt = (index: number, match: RegExpExecArray | null): Pull | undefined =>
      match === null ? undefined : this.pulls.get(Number(match[index]));
    let match: RegExpExecArray | null;
    if ((match = /^repos\/octo\/app\/pulls\/(\d+)$/.exec(path))) {
      const pull = pullAt(1, match);
      if (pull === undefined) return notFound();
      return Promise.resolve(
        JSON.stringify({
          number: pull.number,
          html_url: `https://github.com/octo/app/pull/${String(pull.number)}`,
          title: pull.title,
          body: pull.body,
          state: pull.state,
          draft: false,
          merged: pull.merged,
          merged_at: pull.merged ? "2026-11-28T10:00:00Z" : null,
          user: { login: "engineer" },
          head: { sha: pull.head, ref: "factory/x" },
          base: { ref: "main" },
          mergeable_state: "blocked",
          additions: 3,
          deletions: 1,
          changed_files: pull.files.length,
          created_at: "2026-11-27T10:00:00Z",
          updated_at: "2026-11-28T10:00:00Z",
        }),
      );
    }
    if ((match = /^repos\/octo\/app\/commits\/(\w+)\/check-runs$/.exec(path))) {
      const pull = [...this.pulls.values()].find((each) => each.head === match?.[1]);
      return lines(pull?.checkRuns ?? []);
    }
    if ((match = /^repos\/octo\/app\/commits\/(\w+)\/statuses$/.exec(path))) {
      const pull = [...this.pulls.values()].find((each) => each.head === match?.[1]);
      return lines(pull?.statuses ?? []);
    }
    if ((match = /^repos\/octo\/app\/pulls\/(\d+)\/reviews$/.exec(path))) {
      const pull = pullAt(1, match);
      if (pull === undefined) return notFound();
      return lines(
        pull.reviews.map((review, index) => ({
          ...review,
          submitted_at: `2026-11-28T0${String(index)}:00:00Z`,
          html_url: `https://github.com/octo/app/pull/${String(pull.number)}#review-${String(index)}`,
        })),
      );
    }
    if ((match = /^repos\/octo\/app\/pulls\/(\d+)\/files$/.exec(path))) {
      const pull = pullAt(1, match);
      return pull === undefined ? notFound() : lines(pull.files);
    }
    if ((match = /^repos\/octo\/app\/pulls\/(\d+)\/comments$/.exec(path))) {
      const pull = pullAt(1, match);
      return pull === undefined ? notFound() : lines(pull.lineComments);
    }
    if ((match = /^repos\/octo\/app\/issues\/(\d+)\/comments$/.exec(path))) {
      const pull = pullAt(1, match);
      if (pull === undefined) return notFound();
      if (method === "POST") {
        const url = `https://github.com/octo/app/pull/${String(pull.number)}#issuecomment-${String(pull.comments.length + 1)}`;
        pull.comments.push({ ...(JSON.parse(input ?? "{}") as object), html_url: url });
        return Promise.resolve(`${url}\n`);
      }
      return lines(pull.comments);
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
}

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  if (running) await new Promise((resolve) => running.close(resolve));
  server = undefined;
});

type Call = (
  name: string,
  args: Record<string, unknown>,
  token?: string,
) => Promise<{ error: boolean; value: Record<string, unknown> }>;

async function client(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const result = new Client({ name: "test", version: "1" });
  await result.connect(transport);
  return result;
}

async function start(): Promise<{
  gh: FakeRest;
  call: Call;
  mcp: FactoryMcp;
  url: string;
  h: ReturnType<typeof harness>;
}> {
  const h = harness();
  const store = new ConfigStore(h.db);
  const first = store.createVersion({ document: sampleConfig(), author: "t", message: "first" });
  store.approve(first.id);
  store.markDeployed(first.id);
  const gh = new FakeRest();
  const mcp = new FactoryMcp({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    store,
    events: h.events,
    tokens: () => TOKENS,
    pulls: new GitHub("gh", gh.exec),
  });
  server = mcp.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  const call: Call = async (name, args, token = TOKENS.communicator) => {
    const c = await client(url, token);
    try {
      const result = (await c.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      return {
        error: result.isError === true,
        value: JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>,
      };
    } finally {
      await c.close();
    }
  };
  return { gh, call, mcp, url, h };
}

/** A task that owns PR `number`, with a factory review recorded at `reviewedSha`. */
function taskWithReview(
  h: ReturnType<typeof harness>,
  number: number,
  reviewedSha: string,
  verdict: "approve" | "changes",
): number {
  const task = h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "t" });
  h.tasks.update(task.id, { prNumber: number, headSha: SHA });
  h.tasks.recordReview({
    taskId: task.id,
    headSha: reviewedSha,
    reviewer: "codex",
    author: "claude",
    verdict,
    threadId: "review-thread",
    advisory: "",
  });
  return task.id;
}

describe("read_pull_request", () => {
  it("gives the state, the head commit's checks, and an approval by the factory's reviewer at the head", async () => {
    const { gh, call, h } = await start();
    gh.add({
      number: 214,
      body: "Closes #1",
      checkRuns: [
        { name: "test", status: "completed", conclusion: "success" },
        { name: "lint", status: "completed", conclusion: "failure" },
        { name: "e2e", status: "in_progress", conclusion: "" },
      ],
      statuses: [{ context: "deploy/preview", state: "success" }],
    });
    const task = taskWithReview(h, 214, SHA, "approve");
    const { error, value } = await call("read_pull_request", { repo: "octo/app", pr_number: 214 });
    expect(error).toBe(false);
    expect(value).toMatchObject({
      pr: 214,
      url: "https://github.com/octo/app/pull/214",
      state: "open",
      head_sha: SHA,
      base_branch: "main",
      body: "Closes #1",
      checks: {
        state: "failure",
        failed: ["lint"],
        pending: ["e2e"],
        passed: ["test", "deploy/preview"],
      },
      approved_at_head: true,
      factory_review: { task, approved_at_head: true },
      github_reviews: [],
    });
    expect(gh.writes).toEqual([]);
  });

  it("does not count a factory review or a GitHub approval given on an older commit", async () => {
    const { gh, call, h } = await start();
    gh.add({
      number: 215,
      reviews: [{ user: { login: "alice" }, state: "APPROVED", commit_id: SHA2, body: "" }],
    });
    taskWithReview(h, 215, SHA2, "approve");
    const { value } = await call("read_pull_request", { repo: "octo/app", pr_number: 215 });
    expect(value.approved_at_head).toBe(false);
    expect(value.factory_review).toMatchObject({ approved_at_head: false });
    expect(value.github_reviews).toEqual([
      expect.objectContaining({ author: "alice", state: "APPROVED", commit: SHA2, at_head: false }),
    ]);
  });

  it("counts a GitHub approval at the head that a later comment leaves standing, and not one later changes undo", async () => {
    const { gh, call } = await start();
    gh.add({
      number: 216,
      reviews: [
        { user: { login: "alice" }, state: "APPROVED", commit_id: SHA, body: "" },
        { user: { login: "alice" }, state: "COMMENTED", commit_id: SHA, body: "nit" },
      ],
    });
    gh.add({
      number: 217,
      reviews: [
        { user: { login: "bob" }, state: "APPROVED", commit_id: SHA, body: "" },
        { user: { login: "bob" }, state: "CHANGES_REQUESTED", commit_id: SHA, body: "no" },
      ],
    });
    const approved = await call("read_pull_request", { repo: "octo/app", pr_number: 216 });
    expect(approved.value).toMatchObject({
      approved_at_head: true,
      factory_review: "No factory task has this pull request, so the factory has not reviewed it.",
    });
    const changed = await call("read_pull_request", { repo: "octo/app", pr_number: 217 });
    expect(changed.value.approved_at_head).toBe(false);
  });

  it("reports a merged pull request as merged", async () => {
    const { gh, call } = await start();
    gh.add({ number: 218, state: "closed", merged: true });
    const { value } = await call("read_pull_request", { repo: "octo/app", pr_number: 218 });
    expect(value).toMatchObject({ state: "merged", merged_at: "2026-11-28T10:00:00Z" });
  });
});

describe("read_pull_request_diff", () => {
  const files = [
    {
      filename: "src/a.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      patch: "@@ -1 +1,2 @@\n-a\n+b\n+c",
    },
    {
      filename: "src/new.ts",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: "@@ -0,0 +1 @@\n+x",
    },
    { filename: "logo.png", status: "added", additions: 0, deletions: 0 },
  ];

  it("lists the changed files and gives the whole diff when it fits", async () => {
    const { gh, call } = await start();
    gh.add({ number: 220, files });
    const { error, value } = await call("read_pull_request_diff", {
      repo: "octo/app",
      pr_number: 220,
    });
    expect(error).toBe(false);
    expect(value.files).toEqual([
      { path: "src/a.ts", status: "modified", additions: 2, deletions: 1 },
      { path: "src/new.ts", status: "added", additions: 1, deletions: 0 },
      { path: "logo.png", status: "added", additions: 0, deletions: 0 },
    ]);
    expect(value.truncated).toBe(false);
    expect(value.diff).toBe(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1,2 @@\n-a\n+b\n+c",
        "diff --git a/src/new.ts b/src/new.ts",
        "--- /dev/null",
        "+++ b/src/new.ts",
        "@@ -0,0 +1 @@\n+x",
        "diff --git a/logo.png b/logo.png",
        "--- /dev/null",
        "+++ b/logo.png",
        "[GitHub gives no diff for this file: it is binary or too large]",
        "",
      ].join("\n"),
    );
    expect(value).not.toHaveProperty("truncated_note");
    expect(value).toMatchObject({
      pr: 220,
      url: "https://github.com/octo/app/pull/220",
      head_sha: gh.pulls.get(220)?.head,
    });
    // The diff needs the PR's number, URL, and head, not its checks.
    expect(gh.calls.map((args) => args.find((arg) => arg.startsWith("repos/")))).toEqual([
      "repos/octo/app/pulls/220",
      "repos/octo/app/pulls/220/files?per_page=100",
    ]);
  });

  it("gives one file's diff by its path, and refuses a path the PR does not change", async () => {
    const { gh, call } = await start();
    gh.add({ number: 221, files });
    const one = await call("read_pull_request_diff", {
      repo: "octo/app",
      pr_number: 221,
      path: "src/new.ts",
    });
    expect(one.value.diff).toBe(
      "diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n",
    );
    const missing = await call("read_pull_request_diff", {
      repo: "octo/app",
      pr_number: 221,
      path: "src/none.ts",
    });
    expect(missing).toEqual({
      error: true,
      value: { error: "src/none.ts is not among the files octo/app#221 changes." },
    });
  });

  it("cuts a diff over the size limit at a line end and says so with a link to the full diff", async () => {
    const { gh, call } = await start();
    const line = `+${"x".repeat(99)}`;
    const patch = `@@ -0,0 +1,500 @@\n${Array.from({ length: 500 }, () => line).join("\n")}`;
    gh.add({
      number: 222,
      files: [{ filename: "big.txt", status: "added", additions: 500, deletions: 0, patch }],
    });
    const { value } = await call("read_pull_request_diff", { repo: "octo/app", pr_number: 222 });
    const diff = value.diff as string;
    expect(diff.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(diff.length).toBeGreaterThan(MAX_DIFF_CHARS - 200);
    expect(diff.endsWith(`${line}\n`)).toBe(true);
    expect(value.truncated).toBe(true);
    expect(value.full_diff).toBe("https://github.com/octo/app/pull/222/files");
    expect(value.truncated_note).toMatch(
      new RegExp(
        `over the limit of ${String(MAX_DIFF_CHARS)}, so only the first ${String(diff.length)} are shown\\. Pass path to read one file's diff, or see the full diff at https://github\\.com/octo/app/pull/222/files\\.`,
      ),
    );
  });
});

describe("read_pull_request_diff at the size limit", () => {
  it("keeps the cut within the limit when a line ends exactly at it, and gives only the link for one file's diff", async () => {
    const { gh, call } = await start();
    const header = "diff --git a/big.txt b/big.txt\n--- /dev/null\n+++ b/big.txt\n";
    // The first line of the patch ends with its newline at index MAX_DIFF_CHARS.
    const first = `+${"y".repeat(MAX_DIFF_CHARS - header.length - 1)}`;
    gh.add({
      number: 223,
      files: [
        { filename: "big.txt", status: "added", additions: 2, deletions: 0, patch: `${first}\n+z` },
      ],
    });
    const { value } = await call("read_pull_request_diff", {
      repo: "octo/app",
      pr_number: 223,
      path: "big.txt",
    });
    expect((value.diff as string).length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(value.truncated).toBe(true);
    expect(value.truncated_note).toMatch(
      /are shown\. See the full diff at https:\/\/github\.com\/octo\/app\/pull\/223\/files\.$/,
    );
  });
});

describe("read_merged_pull_request_diff", () => {
  const files = [
    {
      filename: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    },
  ];

  it("gives the improver a merged pull request's diff", async () => {
    const { gh, call } = await start();
    gh.add({ number: 230, state: "closed", merged: true, files });
    const { error, value } = await call(
      "read_merged_pull_request_diff",
      { repo: "octo/app", pr_number: 230 },
      TOKENS.improver,
    );
    expect(error).toBe(false);
    expect(value).toMatchObject({
      pr: 230,
      merged_at: "2026-11-28T10:00:00Z",
      truncated: false,
      files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 1 }],
      diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    });
  });

  it("refuses a pull request that has not merged, before it reads the files", async () => {
    const { gh, call } = await start();
    gh.add({ number: 231, files });
    gh.add({ number: 232, state: "closed", files });
    for (const number of [231, 232]) {
      const { error, value } = await call(
        "read_merged_pull_request_diff",
        { repo: "octo/app", pr_number: number },
        TOKENS.improver,
      );
      expect(error).toBe(true);
      expect(value.error).toBe(
        `Pull request octo/app#${String(number)} has not merged; this tool reads merged pull requests only.`,
      );
    }
    expect(gh.calls.some((args) => args.some((arg) => arg.includes("/files")))).toBe(false);
  });

  it("refuses a repo that is not a factory project and a number that is not a pull request", async () => {
    const { gh, call } = await start();
    const other = await call(
      "read_merged_pull_request_diff",
      { repo: "other/thing", pr_number: 7 },
      TOKENS.improver,
    );
    expect(other).toEqual({
      error: true,
      value: { error: "other/thing is not a factory project." },
    });
    expect(gh.calls).toEqual([]);
    const issue = await call(
      "read_merged_pull_request_diff",
      { repo: "octo/app", pr_number: 404 },
      TOKENS.improver,
    );
    expect(issue).toEqual({
      error: true,
      value: { error: "Pull request octo/app#404 does not exist." },
    });
  });
});

describe("list_pull_request_comments", () => {
  it("lists reviews, comments on diff lines, and conversation comments, with URLs", async () => {
    const { gh, call } = await start();
    gh.add({
      number: 230,
      reviews: [
        {
          user: { login: "alice" },
          state: "CHANGES_REQUESTED",
          commit_id: SHA2,
          body: "Fix the test.",
        },
        // The empty review GitHub makes to hold a line comment says nothing of its own.
        { user: { login: "alice" }, state: "COMMENTED", commit_id: SHA2, body: "" },
      ],
      lineComments: [
        {
          user: { login: "alice" },
          path: "src/a.ts",
          line: 12,
          commit_id: SHA2,
          body: "Off by one.",
          html_url: "https://github.com/octo/app/pull/230#discussion_r1",
          created_at: "2026-11-28T01:00:00Z",
        },
      ],
      comments: [
        {
          user: { login: "owner" },
          body: "Why is this waiting?",
          html_url: "https://github.com/octo/app/pull/230#issuecomment-1",
          created_at: "2026-11-28T02:00:00Z",
        },
      ],
    });
    const { error, value } = await call("list_pull_request_comments", {
      repo: "octo/app",
      pr_number: 230,
    });
    expect(error).toBe(false);
    expect(value).toEqual({
      pr: 230,
      reviews: [
        {
          author: "alice",
          state: "CHANGES_REQUESTED",
          commit: SHA2,
          submitted_at: "2026-11-28T00:00:00Z",
          url: "https://github.com/octo/app/pull/230#review-0",
          body: "Fix the test.",
        },
      ],
      line_comments: [
        {
          author: "alice",
          path: "src/a.ts",
          line: 12,
          commit: SHA2,
          created_at: "2026-11-28T01:00:00Z",
          url: "https://github.com/octo/app/pull/230#discussion_r1",
          body: "Off by one.",
        },
      ],
      conversation: [
        {
          author: "owner",
          created_at: "2026-11-28T02:00:00Z",
          url: "https://github.com/octo/app/pull/230#issuecomment-1",
          body: "Why is this waiting?",
        },
      ],
    });
    expect(gh.writes).toEqual([]);
  });
});

describe("comment_pull_request", () => {
  it("posts the body on stdin and returns the comment's URL", async () => {
    const { gh, call } = await start();
    gh.add({ number: 240 });
    const { error, value } = await call("comment_pull_request", {
      repo: "octo/app",
      pr_number: 240,
      body: "Please rebase.",
    });
    expect(error).toBe(false);
    expect(value).toEqual({ url: "https://github.com/octo/app/pull/240#issuecomment-1" });
    expect(gh.writes).toEqual(["POST repos/octo/app/issues/240/comments"]);
    expect(gh.inputs).toEqual([{ body: "Please rebase." }]);
    expect(gh.calls.flat().some((arg) => arg.includes("Please rebase."))).toBe(false);
  });

  it("refuses an empty body before any call to GitHub", async () => {
    const { gh, call } = await start();
    gh.add({ number: 241 });
    const { error, value } = await call("comment_pull_request", {
      repo: "octo/app",
      pr_number: 241,
      body: "  \n",
    });
    expect(error).toBe(true);
    expect(value.error).toBe("The comment is empty; nothing was posted.");
    expect(gh.calls).toEqual([]);
  });
});

const EVERY_TOOL: [string, Record<string, unknown>][] = [
  ["read_pull_request", {}],
  ["read_pull_request_diff", {}],
  ["list_pull_request_comments", {}],
  ["comment_pull_request", { body: "Hello" }],
];

describe("the pull request tools' refusals", () => {
  it("refuse a repo that is not a factory project before any call to GitHub, commenting included", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7 });
    for (const [name, args] of EVERY_TOOL) {
      const { error, value } = await call(name, { repo: "other/thing", pr_number: 7, ...args });
      expect(error).toBe(true);
      expect(value.error).toBe("other/thing is not a factory project.");
    }
    expect(gh.calls).toEqual([]);
  });

  it("refuse a number that is not a pull request, such as an issue's, and post nothing", async () => {
    const { gh, call } = await start();
    for (const [name, args] of EVERY_TOOL) {
      const { error, value } = await call(name, { repo: "octo/app", pr_number: 404, ...args });
      expect(error).toBe(true);
      expect(value.error).toBe("Pull request octo/app#404 does not exist.");
    }
    expect(gh.writes).toEqual([]);
  });

  it("offer the improver only the merged diff read, the communicator the rest, and record every call", async () => {
    const { gh, call, mcp, url } = await start();
    gh.add({ number: 1 });
    await call("read_pull_request", { repo: "octo/app", pr_number: 1 });
    expect(mcp.calls()[0]).toMatchObject({
      role: "communicator",
      tool: "read_pull_request",
      ok: true,
    });
    for (const [role, token] of Object.entries(TOKENS)) {
      const c = await client(url, token);
      const names = new Set((await c.listTools()).tools.map((tool) => tool.name));
      await c.close();
      for (const { name } of PR_TOOLS) {
        const offered = name === "read_merged_pull_request_diff" ? "improver" : "communicator";
        expect(names.has(name), `${role} ${name}`).toBe(role === offered);
      }
    }
    expect(
      ROLE_TOOLS.improver.filter((name) => PR_TOOLS.some((each) => each.name === name)),
    ).toEqual(["read_merged_pull_request_diff"]);
  });
});
