import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AlreadyMergedError,
  MergeConflictError,
  MergeRefusedError,
  GitHub,
  GitHubRateLimitError,
  GH_CONCURRENCY,
  GH_TIMEOUT_MS,
  RATE_LIMIT_BACKOFF_MS,
  isRateLimited,
  INTAKE_READ_TIMEOUT_MS,
  OPEN_ISSUES_LIMIT,
  foldChecks,
} from "../../src/factory/github.js";
import { blobSha } from "../../src/factory/attachments.js";
import { issueTextHash } from "../../src/factory/suggestions.js";
import type { CommandRun } from "../../src/exec.js";

describe("foldChecks", () => {
  it("combines check runs and commit statuses", () => {
    expect(foldChecks([])).toEqual({ state: "none", failed: [], names: [], finished: [] });
    expect(
      foldChecks([
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED" },
      ]),
    ).toMatchObject({ state: "success", failed: [], finished: ["check:test", "check:lint"] });
    expect(
      foldChecks([
        { __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null },
        { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
      ]).state,
    ).toBe("pending");
    expect(
      foldChecks([
        { __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null },
        { __typename: "StatusContext", context: "deploy", state: "FAILURE" },
        { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "TIMED_OUT" },
      ]),
    ).toMatchObject({ state: "failure", failed: ["status:deploy", "check:build"] });
  });
});

/**
 * A repo's attachments branch as GitHub's contents API shows it: every commit
 * is a snapshot of the files, and a path's history is the commits that
 * changed it.
 */
class FakeBranch {
  commits: { sha: string; files: Map<string, Buffer> }[] = [{ sha: "base", files: new Map() }];
  puts: { path: string; body: Record<string, string> }[] = [];
  branchExists = true;
  refs: string[][] = [];

  get head(): Map<string, Buffer> {
    return this.commits[this.commits.length - 1]?.files ?? new Map();
  }

  commit(change: (files: Map<string, Buffer>) => void): string {
    const files = new Map(this.head);
    change(files);
    const sha = `commit${String(this.commits.length)}`;
    this.commits.push({ sha, files });
    return sha;
  }

  exec: CommandRun = (_file, args, _cwd, _timeout, input) => {
    const joined = args.join(" ");
    const api = args[0] === "api" ? args.filter((arg) => arg.startsWith("repos/")) : [];
    const url = api[0] ?? "";
    if (args[0] === "repo") return Promise.resolve('{"defaultBranchRef":{"name":"main"}}');
    if (url.includes("git/ref/heads/hephaestus/attachments")) {
      return this.branchExists
        ? Promise.resolve("{}")
        : Promise.reject(new Error("gh failed: Not Found (HTTP 404)"));
    }
    if (url.includes("git/ref/heads/main")) return Promise.resolve("base\n");
    if (url.endsWith("/git/refs")) {
      this.refs.push(args);
      this.branchExists = true;
      return Promise.resolve("");
    }
    const contents = /\/contents\/([^?]+)(?:\?ref=(.+))?$/.exec(url);
    if (contents !== null && !joined.includes("PUT")) {
      const ref = contents[2] ?? "";
      const snapshot =
        ref === "hephaestus/attachments"
          ? this.head
          : this.commits.find((commit) => commit.sha === ref)?.files;
      const data = snapshot?.get(contents[1] ?? "");
      return data === undefined
        ? Promise.reject(new Error("gh failed: Not Found (HTTP 404)"))
        : Promise.resolve(`${blobSha(data)}\n`);
    }
    if (url.includes("/commits?")) {
      const path = /[?&]path=([^&]+)/.exec(url)?.[1] ?? "";
      // The newest commit that changed the path, a deletion included.
      for (let i = this.commits.length - 1; i > 0; i--) {
        const before = this.commits[i - 1]?.files.get(path);
        const after = this.commits[i]?.files.get(path);
        const same =
          before === undefined || after === undefined ? before === after : before.equals(after);
        if (!same) {
          return Promise.resolve(`${this.commits[i]?.sha ?? ""}\n`);
        }
      }
      return Promise.resolve("\n");
    }
    if (joined.includes("PUT") && contents !== null) {
      const body = JSON.parse(input ?? "{}") as Record<string, string>;
      const path = contents[1] ?? "";
      this.puts.push({ path, body });
      const present = this.head.get(path);
      // GitHub replaces a file only when told the id of the one it replaces.
      if (present !== undefined && body.sha !== blobSha(present)) {
        return Promise.reject(new Error("gh failed: path already exists (HTTP 422)"));
      }
      return Promise.resolve(
        `${this.commit((files) => files.set(path, Buffer.from(body.content ?? "", "base64")))}\n`,
      );
    }
    return Promise.reject(new Error(`unexpected call: ${joined}`));
  };
}

describe("GitHub attachments through the real command runner", () => {
  it("delivers the exact upload payload to the gh process on stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hephaestus-gh-"));
    try {
      // A stand-in for gh that answers the calls storeAttachments makes and keeps what it was sent to write.
      const gh = join(dir, "gh");
      writeFileSync(
        gh,
        `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("PUT")) {
  fs.writeFileSync(${JSON.stringify(join(dir, "received.json"))}, fs.readFileSync(0));
  console.log("commit1");
} else if (args.some((arg) => arg.includes("/contents/"))) {
  console.error("gh: Not Found (HTTP 404)");
  process.exit(1);
} else {
  console.log("{}");
}
`,
        { mode: 0o755 },
      );
      const bytes = Buffer.alloc(2 * 1024 * 1024);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + 3) % 256;
      const file = {
        name: "b.png",
        path: "attachments/0123456789abcdef/b.png",
        data: bytes,
        sha256: "x",
      };
      expect(await new GitHub(gh).storeAttachments("octo/app", [file])).toEqual(["commit1"]);
      const received = readFileSync(join(dir, "received.json"));
      expect(received.toString()).toBe(
        JSON.stringify({
          message: "Attach b.png",
          content: bytes.toString("base64"),
          branch: "hephaestus/attachments",
        }),
      );
      const sent = JSON.parse(received.toString()) as { content: string };
      expect(Buffer.from(sent.content, "base64").equals(bytes)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GitHub attachments", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
  const file = {
    name: "b.png",
    path: "attachments/0123456789abcdef/b.png",
    data: png,
    sha256: "x",
  };
  const store = (branch: FakeBranch): Promise<string[]> =>
    new GitHub("gh", branch.exec).storeAttachments("octo/app", [file]);

  it("creates the branch from the default branch and commits the exact bytes through stdin", async () => {
    const branch = new FakeBranch();
    branch.branchExists = false;
    const [commit] = await store(branch);
    expect(branch.refs[0]).toEqual(
      expect.arrayContaining(["ref=refs/heads/hephaestus/attachments", "sha=base"]),
    );
    expect(branch.head.get(file.path)?.equals(png)).toBe(true);
    expect(commit).toBe("commit1");
    const sent = branch.puts[0]?.body ?? {};
    expect(sent.branch).toBe("hephaestus/attachments");
    expect(sent.sha).toBeUndefined();
  });

  it("keeps the bytes off the command line", async () => {
    const seen: string[][] = [];
    const branch = new FakeBranch();
    await new GitHub("gh", (...call) => {
      seen.push(call[1]);
      return branch.exec(...call);
    }).storeAttachments("octo/app", [file]);
    const put = seen.find((args) => args.includes("PUT"));
    expect(put?.join(" ")).not.toContain(png.toString("base64"));
    expect(put).toEqual(expect.arrayContaining(["--input", "-"]));
  });

  it("reuses a file that is on the branch with those bytes, at the commit that holds it", async () => {
    const branch = new FakeBranch();
    const first = branch.commit((files) => files.set(file.path, png));
    branch.commit((files) => files.set("attachments/other/x.txt", Buffer.from("x")));
    expect(await store(branch)).toEqual([first]);
    expect(branch.puts).toEqual([]);
  });

  it("commits again a file that was deleted from the branch", async () => {
    const branch = new FakeBranch();
    branch.commit((files) => files.set(file.path, png));
    const deleted = branch.commit((files) => files.delete(file.path));
    // The newest commit that touched the path is the deletion; linking it would link nothing.
    const [commit] = await store(branch);
    expect(commit).not.toBe(deleted);
    expect(branch.puts).toHaveLength(1);
    expect(
      branch.commits
        .find((c) => c.sha === commit)
        ?.files.get(file.path)
        ?.equals(png),
    ).toBe(true);
  });

  it("commits again a file that was replaced by other bytes, naming the one it replaces", async () => {
    const branch = new FakeBranch();
    branch.commit((files) => files.set(file.path, png));
    const other = Buffer.from("something else");
    branch.commit((files) => files.set(file.path, other));
    const [commit] = await store(branch);
    expect(branch.puts[0]?.body.sha).toBe(blobSha(other));
    expect(
      branch.commits
        .find((c) => c.sha === commit)
        ?.files.get(file.path)
        ?.equals(png),
    ).toBe(true);
    expect(branch.head.get(file.path)?.equals(png)).toBe(true);
  });

  it("does not take another failure for a missing branch or a missing file", async () => {
    const exec: CommandRun = () =>
      Promise.reject(new Error("gh failed: Bad credentials (HTTP 401)"));
    await expect(new GitHub("gh", exec).storeAttachments("octo/app", [file])).rejects.toThrow(
      "Bad credentials",
    );
    const down: CommandRun = (...call) =>
      call[1].join(" ").includes("contents")
        ? Promise.reject(new Error("gh failed: Server Error (HTTP 500)"))
        : new FakeBranch().exec(...call);
    await expect(new GitHub("gh", down).storeAttachments("octo/app", [file])).rejects.toThrow(
      "Server Error",
    );
  });
});

describe("GitHub", () => {
  it("merges only at the expected head and returns the merge commit from the merge call", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      return Promise.resolve(JSON.stringify({ merged: true, sha: "m" }));
    };
    expect(
      await new GitHub("gh", exec).merge("octo/app", 5, "h", "Merged by Hephaestus for task 1."),
    ).toBe("m");
    expect(calls[0]).toEqual([
      "api",
      "-X",
      "PUT",
      "repos/octo/app/pulls/5/merge",
      "-f",
      "merge_method=squash",
      "-f",
      "sha=h",
      "-f",
      "commit_message=Merged by Hephaestus for task 1.",
    ]);
  });

  it("recognizes its own merge by the marker when GitHub's reply was lost", async () => {
    const exec: CommandRun = (_file, args) => {
      if (args[1] === "-X") return Promise.reject(new Error("connection reset"));
      if (args[0] === "pr") {
        return Promise.resolve(
          JSON.stringify({
            number: 5,
            url: "u",
            state: "MERGED",
            headRefOid: "h",
            headRefName: "b",
            baseRefName: "main",
            isCrossRepository: false,
            mergeCommit: { oid: "ours" },
          }),
        );
      }
      if (args[1] === "repos/octo/app/commits/ours") {
        return Promise.resolve("Fix it (#5)\n\nMerged by Hephaestus for task 1.\n");
      }
      if (args[1] === "repos/octo/app/pulls/5") return Promise.resolve("owner\n");
      if (args[1] === "user") return Promise.resolve("owner\n");
      return Promise.resolve("");
    };
    expect(
      await new GitHub("gh", exec).merge("octo/app", 5, "h", "Merged by Hephaestus for task 1."),
    ).toBe("ours");
  });

  it("reports a PR someone else merged instead of taking the merge as its own", async () => {
    const exec: CommandRun = (_file, args) => {
      if (args[0] === "api" && args[1] === "-X")
        return Promise.reject(new Error("405 not mergeable"));
      if (args[0] === "pr") {
        return Promise.resolve(
          JSON.stringify({
            number: 5,
            url: "u",
            state: "MERGED",
            headRefOid: "h",
            headRefName: "b",
            baseRefName: "main",
            isCrossRepository: false,
            mergeCommit: { oid: "theirs" },
          }),
        );
      }
      return Promise.resolve("");
    };
    await expect(
      new GitHub("gh", exec).merge("octo/app", 5, "h", "Merged by Hephaestus for task 1."),
    ).rejects.toThrow(AlreadyMergedError);
  });

  it("names a conflict by the PR's mergeable state, never on a merged or closed PR", async () => {
    const exec =
      (state: string, mergeable: string, mergeCommit: { oid: string } | null): CommandRun =>
      (_file, args) => {
        if (args[0] === "api" && args[1] === "-X") {
          return Promise.reject(new Error("gh: Pull Request is not mergeable (HTTP 405)"));
        }
        if (args[0] === "pr") {
          return Promise.resolve(
            JSON.stringify({
              number: 5,
              url: "u",
              state,
              headRefOid: "h",
              headRefName: "b",
              baseRefName: "main",
              isCrossRepository: false,
              mergeCommit,
              mergeable,
            }),
          );
        }
        if (args[0] === "api" && args.at(-1) === ".commit.message")
          return Promise.resolve("theirs");
        return Promise.resolve("{}");
      };
    const merge = (run: CommandRun): Promise<string> =>
      new GitHub("gh", run).merge("octo/app", 5, "h", "Merged by Hephaestus for task 1.");
    await expect(merge(exec("OPEN", "CONFLICTING", null))).rejects.toThrow(MergeConflictError);
    await expect(merge(exec("MERGED", "CONFLICTING", { oid: "m" }))).rejects.toThrow(
      AlreadyMergedError,
    );
    await expect(merge(exec("CLOSED", "CONFLICTING", null))).rejects.not.toThrow(
      MergeConflictError,
    );
    await expect(merge(exec("OPEN", "MERGEABLE", null))).rejects.not.toThrow(MergeConflictError);
    // A head that moved under the merge is not a conflict to send back.
    await expect(
      new GitHub("gh", exec("OPEN", "CONFLICTING", null)).merge("octo/app", 5, "old", "m"),
    ).rejects.not.toThrow(MergeConflictError);
  });

  it("tells a merge refused for conflicts from other failures", async () => {
    const exec =
      (error: string): CommandRun =>
      (_file, args) => {
        if (args[0] === "api" && args[1] === "-X") return Promise.reject(new Error(error));
        if (args[0] === "pr") {
          return Promise.resolve(
            JSON.stringify({
              number: 5,
              url: "u",
              state: "OPEN",
              headRefOid: "h",
              headRefName: "b",
              baseRefName: "main",
              isCrossRepository: false,
              mergeCommit: null,
            }),
          );
        }
        return Promise.resolve("{}");
      };
    await expect(
      new GitHub("gh", exec("gh: Pull Request has merge conflicts (HTTP 405)")).merge(
        "octo/app",
        5,
        "h",
        "m",
      ),
    ).rejects.toThrow(MergeConflictError);
    await expect(
      new GitHub("gh", exec("gh: Base branch was modified (HTTP 405)")).merge(
        "octo/app",
        5,
        "h",
        "m",
      ),
    ).rejects.not.toThrow(MergeConflictError);
  });

  it("raises a typed refusal for a 405 or 409 that is not a conflict, and nothing for 5xx or network errors", async () => {
    const exec =
      (error: string, headSha = "h"): CommandRun =>
      (_file, args) => {
        if (args[0] === "api" && args[1] === "-X") return Promise.reject(new Error(error));
        if (args[0] === "pr") {
          return Promise.resolve(
            JSON.stringify({
              number: 5,
              url: "u",
              state: "OPEN",
              headRefOid: headSha,
              headRefName: "b",
              baseRefName: "main",
              isCrossRepository: false,
              mergeCommit: null,
              mergeable: "MERGEABLE",
            }),
          );
        }
        return Promise.resolve("{}");
      };
    const merge = (error: string, headSha?: string): Promise<string> =>
      new GitHub("gh", exec(error, headSha)).merge("octo/app", 5, "h", "m");
    const wrapped = (message: string): string =>
      `gh api -X PUT repos/octo/app/pulls/5/merge -f commit_message=m failed: ${message}`;

    const behind = await merge(
      wrapped("gh: Head branch is not up to date with the base branch (HTTP 405)"),
    ).catch((error: unknown) => error);
    expect(behind).toBeInstanceOf(MergeRefusedError);
    expect(behind).toMatchObject({
      number: 5,
      status: 405,
      githubMessage: "Head branch is not up to date with the base branch",
    });

    const review = await merge(wrapped("gh: At least 1 approving review is required (HTTP 409)"))
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(review).toMatchObject({
      status: 409,
      githubMessage: "At least 1 approving review is required",
    });

    // A long, multi-line message is cut down to one short line.
    const long = await merge(wrapped(`gh: ${"Rule failed.\n".repeat(60)}(HTTP 405)`)).catch(
      (error: unknown) => error as MergeRefusedError,
    );
    expect((long as MergeRefusedError).githubMessage).not.toContain("\n");
    expect((long as MergeRefusedError).githubMessage.length).toBeLessThanOrEqual(200);

    // A conflict named in a 405 is still a conflict.
    await expect(merge(wrapped("gh: Pull Request has merge conflicts (HTTP 405)"))).rejects.toThrow(
      MergeConflictError,
    );
    // Server errors and lost replies are not refusals; the step retries them.
    for (const failure of [
      wrapped("gh: Server Error (HTTP 502)"),
      wrapped("gh: Service Unavailable (HTTP 503)"),
      wrapped("gh: Not Found (HTTP 404)"),
      "connection reset",
    ]) {
      await expect(merge(failure)).rejects.not.toThrow(MergeRefusedError);
    }
    // A head that moved under the merge is the gate's to handle.
    await expect(
      merge(wrapped("gh: Base branch was modified (HTTP 405)"), "newer"),
    ).rejects.not.toThrow(MergeRefusedError);
  });

  it("reads the issue number from gh issue create", async () => {
    const exec: CommandRun = () => Promise.resolve("https://github.com/octo/app/issues/42\n");
    expect(await new GitHub("gh", exec).createIssue("octo/app", "t", "b")).toBe(42);
  });

  it("times out the intake reads, and bounds every other call, writes included", async () => {
    // A clock that ticks between the open-issue read's deadline and its check shortens its timeout.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:00Z"));
    try {
      const timeouts: (number | undefined)[] = [];
      const exec: CommandRun = (_file, args, _cwd, timeoutMs) => {
        timeouts.push(timeoutMs);
        if (args[1] === "create") return Promise.resolve("https://github.com/octo/app/issues/42\n");
        if (args.includes("number=7")) return Promise.resolve(issueAnswer(openNode(7)));
        if (args[1] === "graphql") return Promise.resolve(openPage([], false));
        return Promise.resolve("[]");
      };
      const github = new GitHub("gh", exec);
      await github.openIssues("octo/app");
      await github.issue("octo/app", 7, INTAKE_READ_TIMEOUT_MS);
      await github.issue("octo/app", 7);
      await github.createIssue("octo/app", "t", "b");
      await github.reopenIssue("octo/app", 7, "again");
      expect(timeouts).toEqual([
        INTAKE_READ_TIMEOUT_MS,
        INTAKE_READ_TIMEOUT_MS,
        GH_TIMEOUT_MS,
        GH_TIMEOUT_MS,
        GH_TIMEOUT_MS,
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it("bounds the merge, the revert, and the comment calls", async () => {
    const timeouts: (number | undefined)[] = [];
    const exec: CommandRun = (_file, args, _cwd, timeoutMs) => {
      timeouts.push(timeoutMs);
      if (args.includes("PUT")) return Promise.resolve('{"merged":true,"sha":"m"}');
      if (args[0] === "pr" && args[1] === "list") return Promise.resolve("[]");
      if (args[0] === "pr") return Promise.resolve('{"id":"PR_1"}');
      if (args[1] === "graphql") {
        return Promise.resolve('{"data":{"revertPullRequest":{"revertPullRequest":{"number":9}}}}');
      }
      if (args.includes("POST")) return Promise.resolve("https://github.com/octo/app/issues/7#c\n");
      return Promise.resolve('{"number":7}');
    };
    const github = new GitHub("gh", exec);
    await github.merge("octo/app", 5, "h", "m");
    await github.revertPullRequest("octo/app", 5);
    await github.commentOnIssue("octo/app", 7, "hi");
    expect(timeouts.every((t) => t !== undefined && t > 0)).toBe(true);
  });
});

/** One page of the open-issue GraphQL query, as GitHub answers it. */
function openPage(
  nodes: Record<string, unknown>[],
  hasNextPage: boolean,
  endCursor = "c1",
  cost = 1,
): string {
  return JSON.stringify({
    data: {
      rateLimit: { cost, remaining: 4999 },
      repository: { issues: { pageInfo: { hasNextPage, endCursor }, nodes } },
    },
  });
}

/** The single-issue GraphQL query's answer. */
function issueAnswer(node: Record<string, unknown>): string {
  return JSON.stringify({ data: { repository: { issue: node } } });
}

/** How the command runner fails when gh exits with an error after printing `stdout`. */
function ghFailure(stdout: string): Error {
  return new Error("gh api graphql failed: gh: error", {
    cause: Object.assign(new Error("exit 1"), { stdout, stderr: "gh: error" }),
  });
}

function openNode(number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Issue ${String(number)}`,
    body: "Body",
    state: "OPEN",
    updatedAt: "2026-12-01T00:00:00Z",
    author: { login: "someone" },
    parent: null,
    subIssuesSummary: { total: 0 },
    blockedBy: { nodes: [] },
    ...fields,
  };
}

describe("GitHub.pullRequest", () => {
  it("reads the PR's title from gh pr view and keeps it as GitHub gives it", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push([...args]);
      if (args[0] === "pr") {
        return Promise.resolve(
          JSON.stringify({
            number: 5,
            url: "u",
            state: "OPEN",
            headRefOid: "h",
            headRefName: "b",
            baseRefName: "main",
            isCrossRepository: false,
            mergeCommit: null,
            mergeable: "MERGEABLE",
            body: "",
            title: "feat(app):  add 'search' - with \"quotes\"",
          }),
        );
      }
      return Promise.resolve("");
    };
    const pr = await new GitHub("gh", exec).pullRequest("octo/app", 5);
    expect(pr.title).toBe("feat(app):  add 'search' - with \"quotes\"");
    const view = calls.find((args) => args[0] === "pr" && args[1] === "view");
    const fields = view?.[view.indexOf("--json") + 1]?.split(",");
    expect(fields).toContain("title");
    expect(pr.size).toBeNull();
  });

  it("reads the PR's lines added and deleted and files changed", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push([...args]);
      if (args[0] === "pr") {
        return Promise.resolve(
          JSON.stringify({
            number: 5,
            url: "u",
            state: "OPEN",
            headRefOid: "h",
            headRefName: "b",
            baseRefName: "main",
            isCrossRepository: false,
            mergeCommit: null,
            title: "t",
            additions: 120,
            deletions: 0,
            changedFiles: 4,
          }),
        );
      }
      return Promise.resolve("");
    };
    const pr = await new GitHub("gh", exec).pullRequest("octo/app", 5);
    expect(pr.size).toEqual({ additions: 120, deletions: 0, files: 4 });
    const view = calls.find((args) => args[0] === "pr" && args[1] === "view");
    const fields = view?.[view.indexOf("--json") + 1]?.split(",");
    expect(fields).toEqual(expect.arrayContaining(["additions", "deletions", "changedFiles"]));
  });
});

describe("GitHub.openIssues", () => {
  it("reads open issues with their links through GraphQL, 100 a page", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      const cursor = args.find((arg) => arg.startsWith("cursor="));
      return Promise.resolve(
        cursor === undefined
          ? openPage(
              [
                openNode(3, {
                  parent: { number: 2, repository: { nameWithOwner: "octo/app" } },
                  blockedBy: {
                    nodes: [
                      { number: 9, state: "OPEN", repository: { nameWithOwner: "octo/lib" } },
                    ],
                  },
                }),
                openNode(2, {
                  parent: { number: 1, repository: { nameWithOwner: "octo/app" } },
                  subIssuesSummary: { total: 1 },
                  author: null,
                }),
              ],
              true,
              "next",
            )
          : openPage([openNode(1, { subIssuesSummary: { total: 2 } })], false),
      );
    };
    const issues = await new GitHub("gh", exec).openIssues("octo/app");
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
      expect(args).toContain("owner=octo");
      expect(args).toContain("name=app");
    }
    expect(calls[0]?.some((arg) => arg.startsWith("cursor="))).toBe(false);
    expect(calls[1]).toContain("cursor=next");
    const query = calls[0]?.find((arg) => arg.startsWith("query=")) ?? "";
    expect(query).toMatch(/first: 100/);
    // The fake answers whatever is asked, so the query must ask for each link the answer holds.
    expect(query).toContain("parent { number repository { nameWithOwner } }");
    expect(query).toContain("subIssuesSummary { total }");
    expect(query).toContain(
      "blockedBy(first: 10) { nodes { number state repository { nameWithOwner } } }",
    );
    expect(issues).toEqual([
      {
        number: 3,
        title: "Issue 3",
        body: "Body",
        author: "someone",
        state: "OPEN",
        updatedAt: "2026-12-01T00:00:00Z",
        parent: { repo: "octo/app", number: 2 },
        container: false,
        blockedBy: [{ repo: "octo/lib", number: 9, state: "OPEN" }],
      },
      expect.objectContaining({
        number: 2,
        author: "",
        parent: { repo: "octo/app", number: 1 },
        container: true,
        blockedBy: [],
      }),
      expect.objectContaining({ number: 1, parent: null, container: true }),
    ]);
  });

  it("skips the null entries GitHub's schema allows in a list", async () => {
    const node = openNode(3, {
      blockedBy: {
        nodes: [null, { number: 9, state: "OPEN", repository: { nameWithOwner: "octo/app" } }],
      },
    });
    const exec: CommandRun = () =>
      Promise.resolve(openPage([null, node] as unknown as Record<string, unknown>[], false));
    const issues = await new GitHub("gh", exec).openIssues("octo/app");
    expect(issues.map((issue) => issue.number)).toEqual([3]);
    expect(issues[0]?.blockedBy).toEqual([{ repo: "octo/app", number: 9, state: "OPEN" }]);
  });

  it("refuses a list whose next page repeats the cursor, and shares one time limit", async () => {
    const timeouts: (number | undefined)[] = [];
    const exec: CommandRun = (_file, _args, _cwd, timeoutMs) => {
      timeouts.push(timeoutMs);
      return Promise.resolve(openPage([openNode(timeouts.length)], true, "same"));
    };
    await expect(new GitHub("gh", exec).openIssues("octo/app")).rejects.toThrow(/past page 2/);
    expect(timeouts).toHaveLength(2);
    for (const timeout of timeouts) expect(timeout).toBeLessThanOrEqual(INTAKE_READ_TIMEOUT_MS);
  });

  it("stops at the open-issue limit", async () => {
    let calls = 0;
    const exec: CommandRun = () => {
      calls += 1;
      const start = (calls - 1) * 100;
      return Promise.resolve(
        openPage(
          Array.from({ length: 100 }, (_, index) => openNode(1000 - start - index)),
          true,
          `c${String(calls)}`,
        ),
      );
    };
    const issues = await new GitHub("gh", exec).openIssues("octo/app");
    expect(issues).toHaveLength(OPEN_ISSUES_LIMIT);
    expect(calls).toBe(OPEN_ISSUES_LIMIT / 100);
  });

  it("logs the query's rate-limit cost for each page", async () => {
    const logged: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => {
      logged.push(line);
    });
    try {
      let page = 0;
      const exec: CommandRun = () => {
        page += 1;
        return Promise.resolve(openPage([openNode(page)], page === 1, "next", page + 1));
      };
      await new GitHub("gh", exec).openIssues("octo/app");
    } finally {
      log.mockRestore();
    }
    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatch(/octo\/app.*page 1.*cost 2/);
    expect(logged[1]).toMatch(/octo\/app.*page 2.*cost 3/);
  });

  it("fails with GitHub's message, not the query, when GraphQL gives no data", async () => {
    const exec: CommandRun = () =>
      Promise.reject(ghFailure(JSON.stringify({ errors: [{ message: "Something went wrong" }] })));
    const failed = new GitHub("gh", exec).openIssues("octo/app");
    await expect(failed).rejects.toThrow(/Something went wrong/);
    await expect(failed).rejects.not.toThrow(/rateLimit/);
  });

  it("takes the data GitHub gives beside errors, which gh reports as a failure", async () => {
    const answer = JSON.parse(openPage([openNode(4)], false)) as Record<string, unknown>;
    answer.errors = [{ message: "Resource not accessible by integration" }];
    const exec: CommandRun = () => Promise.reject(ghFailure(JSON.stringify(answer)));
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const issues = await new GitHub("gh", exec).openIssues("octo/app");
      expect(issues.map((issue) => issue.number)).toEqual([4]);
      expect(failed).toHaveBeenCalledWith(expect.stringMatching(/Resource not accessible/));
    } finally {
      failed.mockRestore();
    }
  });
});

describe("GitHub.subIssueLists", () => {
  it("reads the sub-issues of several issues in one GraphQL call, with their states", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1 },
            i0: {
              issue: {
                subIssues: {
                  nodes: [
                    {
                      number: 2,
                      title: "Part",
                      body: null,
                      state: "CLOSED",
                      stateReason: "NOT_PLANNED",
                      repository: { nameWithOwner: "octo/lib" },
                      subIssuesSummary: { total: 1 },
                    },
                  ],
                },
              },
            },
            i1: { issue: null },
          },
        }),
      );
    };
    const lists = await new GitHub("gh", exec).subIssueLists([
      { repo: "octo/app", number: 1 },
      { repo: "octo/app", number: 9 },
      { repo: 'octo/x") { y } #', number: 3 },
    ]);
    expect(calls).toHaveLength(1);
    const query = calls[0]?.find((arg) => arg.startsWith("query=")) ?? "";
    expect(query).toContain('repository(owner: "octo", name: "app")');
    expect(query).toContain("issue(number: 9)");
    expect(query).toContain("title body state");
    // A repo that is not owner/name never reaches the query.
    expect(query).not.toContain("octo/x");
    expect(lists.get("octo/app#1")).toEqual([
      {
        repo: "octo/lib",
        number: 2,
        title: "Part",
        body: "",
        state: "CLOSED",
        stateReason: "NOT_PLANNED",
        container: true,
      },
    ]);
    expect(lists.has("octo/app#9")).toBe(false);
  });
});

describe("GitHub.issue", () => {
  it("reads one issue with its links through GraphQL", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      return Promise.resolve(
        issueAnswer(
          openNode(7, {
            state: "CLOSED",
            parent: { number: 2, repository: { nameWithOwner: "octo/app" } },
            subIssuesSummary: { total: 3 },
          }),
        ),
      );
    };
    expect(await new GitHub("gh", exec).issue("octo/app", 7)).toMatchObject({
      number: 7,
      state: "CLOSED",
      parent: { repo: "octo/app", number: 2 },
      container: true,
      blockedBy: [],
    });
    // A number goes as a GraphQL Int.
    expect(calls[0]).toEqual(expect.arrayContaining(["-F", "number=7"]));
  });

  it("says when the issue does not exist", async () => {
    const exec: CommandRun = () =>
      Promise.reject(
        ghFailure(
          JSON.stringify({
            data: { repository: { issue: null } },
            errors: [{ message: "Could not resolve to an Issue with the number of 9." }],
          }),
        ),
      );
    await expect(new GitHub("gh", exec).issue("octo/app", 9)).rejects.toThrow(/does not exist/);
  });
});

describe("GitHub.issueBatch", () => {
  it("reads 20 issues to a GraphQL call and leaves out one GitHub does not find", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const data: Record<string, unknown> = { rateLimit: { cost: 1 } };
      for (const [, alias, number] of query.matchAll(
        /(i\d+): repository\([^)]*\) \{ issue\(number: (\d+)\)/g,
      )) {
        data[alias ?? ""] = { issue: number === "13" ? null : openNode(Number(number)) };
      }
      const answer = JSON.stringify({
        data,
        errors: [{ message: "Could not resolve to an Issue with the number of 13." }],
      });
      // gh exits with an error when the answer holds errors, even beside data.
      return Promise.reject(ghFailure(answer));
    };
    const refs = Array.from({ length: 45 }, (_, index) => ({
      repo: "Octo/App",
      number: index + 1,
    }));
    const found = await new GitHub("gh", exec).issueBatch([
      ...refs,
      { repo: "octo/app) { x }", number: 99 },
    ]);
    expect(calls).toHaveLength(3);
    expect(found.size).toBe(44);
    expect(found.has("octo/app#13")).toBe(false);
    expect(found.get("octo/app#45")).toEqual({
      number: 45,
      title: "Issue 45",
      body: "Body",
      author: "someone",
      state: "OPEN",
      updatedAt: "2026-12-01T00:00:00Z",
      parent: null,
      container: false,
      blockedBy: [],
    });
    expect(calls.flat().join(" ")).not.toContain("number: 99");
  });

  it("reads nothing for no issues", async () => {
    const exec = vi.fn<CommandRun>();
    expect((await new GitHub("gh", exec).issueBatch([])).size).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("GitHub.readIssue", () => {
  const node = {
    __typename: "Issue",
    number: 7,
    title: "Crash on merge",
    body: "Steps:\r\n1. merge\n\n```\nboom\n```",
    state: "CLOSED",
    stateReason: "NOT_PLANNED",
    url: "https://github.com/octo/app/issues/7",
    updatedAt: "2026-12-01T00:00:00Z",
    author: { __typename: "User", login: "stranger" },
    labels: { nodes: [{ name: "bug" }, null] },
    comments: {
      totalCount: 2,
      nodes: [
        {
          author: { __typename: "Bot", login: "github-actions" },
          body: "Thanks for the report! \u{1F389}",
          url: "https://github.com/octo/app/issues/7#issuecomment-1",
          createdAt: "2026-12-01T01:00:00Z",
        },
        {
          author: { __typename: "User", login: "someone" },
          body: 'Same "here".',
          url: "https://github.com/octo/app/issues/7#issuecomment-2",
          createdAt: "2026-12-01T02:00:00Z",
        },
      ],
    },
    parent: { number: 1, title: "Epic", state: "OPEN", repository: { nameWithOwner: "octo/app" } },
    subIssues: {
      nodes: [
        { number: 8, title: "Part", state: "CLOSED", repository: { nameWithOwner: "octo/lib" } },
      ],
    },
  };
  function answering(found: unknown): { exec: CommandRun; calls: string[][] } {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      return Promise.resolve(
        JSON.stringify({ data: { repository: { issueOrPullRequest: found } } }),
      );
    };
    return { exec, calls };
  }

  it("reads the issue, its comments, and its links in one call, spelled as the REST API spells them", async () => {
    const gh = answering(node);
    const issue = await new GitHub("gh", gh.exec).readIssue("octo/app", 7);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toEqual(expect.arrayContaining(["-F", "number=7"]));
    expect(issue).toEqual({
      number: 7,
      title: "Crash on merge",
      state: "closed",
      labels: ["bug"],
      author: "stranger",
      url: "https://github.com/octo/app/issues/7",
      commentCount: 2,
      updatedAt: "2026-12-01T00:00:00Z",
      body: "Steps:\r\n1. merge\n\n```\nboom\n```",
      stateReason: "not_planned",
      comments: [
        {
          author: "github-actions[bot]",
          body: "Thanks for the report! \u{1F389}",
          url: "https://github.com/octo/app/issues/7#issuecomment-1",
          createdAt: "2026-12-01T01:00:00Z",
        },
        {
          author: "someone",
          body: 'Same "here".',
          url: "https://github.com/octo/app/issues/7#issuecomment-2",
          createdAt: "2026-12-01T02:00:00Z",
        },
      ],
      parent: { repo: "octo/app", number: 1, title: "Epic", state: "OPEN" },
      subIssues: [{ repo: "octo/lib", number: 8, title: "Part", state: "CLOSED" }],
    });
  });

  it("gives the text hash the REST read of the same issue gave", async () => {
    const issue = await new GitHub("gh", answering(node).exec).readIssue("octo/app", 7);
    // The hash of the REST read, whose comment authors carry an app's [bot] suffix.
    expect(issueTextHash(issue)).toBe(
      "3dffe5d576f320b392f3143b1314dcc464d4be655128026e6a50ef6dd8e671f3",
    );
  });

  it("refuses a pull request's number and a missing number", async () => {
    await expect(
      new GitHub("gh", answering({ __typename: "PullRequest" }).exec).readIssue("octo/app", 7),
    ).rejects.toThrow("octo/app#7 is a pull request, not an issue.");
    await expect(new GitHub("gh", answering(null).exec).readIssue("octo/app", 9)).rejects.toThrow(
      "Issue octo/app#9 does not exist.",
    );
  });
});

describe("GitHub not-found answers", () => {
  it("takes either way gh words a 404 as a missing file", async () => {
    for (const message of ["gh api failed: gh: Not Found (HTTP 404)", "gh api failed: Not Found"]) {
      const exec: CommandRun = () => Promise.reject(new Error(message));
      const github = new GitHub("gh", exec);
      expect(await github.readme("octo/app")).toBeUndefined();
      expect(await github.docs("octo/app")).toEqual([]);
      expect(await github.evidence("octo/app", "hephaestus/evidence/x", undefined)).toBeUndefined();
    }
  });
});

describe("GitHub.commentOnIssue", () => {
  /** A gh that answers the issue read with `issue`, or a 404, and records every call. */
  function fake(issue: object | undefined): {
    exec: CommandRun;
    calls: string[][];
    inputs: string[];
  } {
    const calls: string[][] = [];
    const inputs: string[] = [];
    const exec: CommandRun = (_file, args, _cwd, _timeout, input) => {
      calls.push(args);
      if (args.includes("POST")) {
        inputs.push(input ?? "");
        return Promise.resolve("https://github.com/octo/app/issues/7#issuecomment-1\n");
      }
      return issue === undefined
        ? Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"))
        : Promise.resolve(JSON.stringify(issue));
    };
    return { exec, calls, inputs };
  }

  it("posts the body on stdin and returns the comment's URL", async () => {
    const gh = fake({ number: 7 });
    const url = await new GitHub("gh", gh.exec).commentOnIssue("octo/app", 7, "Hello $(rm -rf /)");
    expect(url).toBe("https://github.com/octo/app/issues/7#issuecomment-1");
    expect(gh.inputs).toEqual([JSON.stringify({ body: "Hello $(rm -rf /)" })]);
    expect(gh.calls.flat().join(" ")).not.toContain("Hello");
  });

  it("posts nothing for an issue that does not exist", async () => {
    const gh = fake(undefined);
    await expect(new GitHub("gh", gh.exec).commentOnIssue("octo/app", 9, "Hi")).rejects.toThrow(
      "octo/app#9 does not exist",
    );
    expect(gh.inputs).toEqual([]);
  });

  it("posts nothing for a pull request's number", async () => {
    const gh = fake({ number: 7, pull_request: { url: "x" } });
    await expect(new GitHub("gh", gh.exec).commentOnIssue("octo/app", 7, "Hi")).rejects.toThrow(
      "is a pull request",
    );
    expect(gh.inputs).toEqual([]);
  });
});

/** A PR view as `gh pr view --json` answers it. */
function prView(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 5,
    url: "u",
    state: "MERGED",
    headRefOid: "h",
    headRefName: "b",
    baseRefName: "main",
    isCrossRepository: false,
    mergeCommit: { oid: "m" },
    ...fields,
  });
}

describe("GitHub.workflowRuns", () => {
  /** A gh that lists the given run statuses for commit `m` and none for any other. */
  function runs(statuses: string[]): CommandRun {
    return (_file, args) => {
      const own = args.includes("repos/octo/app/actions/runs") && args.includes("head_sha=m");
      return Promise.resolve(`${JSON.stringify(own ? statuses : [])}\n`);
    };
  }

  it("says whether the commit has GitHub Actions runs and whether they all finished", async () => {
    const read = (statuses: string[], sha = "m") =>
      new GitHub("gh", runs(statuses)).workflowRuns("octo/app", sha);
    expect(await read(["completed", "queued"])).toBe("unfinished");
    expect(await read(["completed", "completed"])).toBe("finished");
    expect(await read(["pending"], "other")).toBe("none");
  });
});

describe("GitHub.ciTimings", () => {
  it("reads the default branch's newest commits with their check runs, and that branch's workflow runs on them", async () => {
    const calls: string[][] = [];
    const run: CommandRun = (_file, args) => {
      calls.push([...args]);
      if (args[1] === "graphql") {
        const suite = (names: string[], total: number) => ({
          checkRuns: {
            totalCount: total,
            nodes: names.map((name) => ({
              name,
              status: "COMPLETED",
              conclusion: "SUCCESS",
              startedAt: "2026-11-01T10:00:00Z",
              completedAt: "2026-11-01T10:05:00Z",
            })),
          },
        });
        return Promise.resolve(
          JSON.stringify({
            data: {
              repository: {
                defaultBranchRef: {
                  name: "trunk",
                  target: {
                    history: {
                      nodes: [
                        {
                          oid: "c2",
                          committedDate: "2026-11-02T10:00:00Z",
                          checkSuites: { totalCount: 1, nodes: [suite(["test", "lint"], 3)] },
                        },
                        {
                          oid: "c1",
                          committedDate: "2026-11-01T10:00:00Z",
                          checkSuites: { totalCount: 2, nodes: [suite(["test"], 1)] },
                        },
                      ],
                    },
                  },
                },
              },
            },
          }),
        );
      }
      const workflow = (commit: string) => ({
        name: "CI",
        commit,
        event: "push",
        status: "completed",
        conclusion: "success",
        startedAt: "2026-11-01T10:00:00Z",
        updatedAt: "2026-11-01T10:06:00Z",
      });
      return Promise.resolve(JSON.stringify([workflow("c1"), workflow("old")]));
    };
    const timings = await new GitHub("gh", run).ciTimings("octo/app", 10);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(expect.arrayContaining(["owner=octo", "name=app", "commits=10"]));
    const query = calls[0]?.find((arg) => arg.startsWith("query=")) ?? "";
    expect(query).toContain("checkSuites(first: 20)");
    expect(query).toContain("checkRuns(first: 50)");
    expect(calls[1]).toEqual(
      expect.arrayContaining(["GET", "repos/octo/app/actions/runs", "branch=trunk"]),
    );
    expect(timings.branch).toBe("trunk");
    expect(timings.commits).toEqual([
      { sha: "c2", committedAt: "2026-11-02T10:00:00Z" },
      { sha: "c1", committedAt: "2026-11-01T10:00:00Z" },
    ]);
    expect(timings.checkRuns.map((each) => [each.name, each.commit])).toEqual([
      ["test", "c2"],
      ["lint", "c2"],
      ["test", "c1"],
    ]);
    // c2's one suite lists 2 of its 3 runs; c1 lists 1 of its 2 suites, whose runs are not read.
    expect(timings.omittedCheckRuns).toBe(1);
    expect(timings.omittedCheckSuites).toBe(1);
    expect(timings.workflowRuns.map((each) => each.commit)).toEqual(["c1"]);
  });

  it("fails when GitHub gives no default branch, and reads no workflow runs", async () => {
    const calls: string[][] = [];
    const run: CommandRun = (_file, args) => {
      calls.push([...args]);
      return Promise.resolve(JSON.stringify({ data: { repository: { defaultBranchRef: null } } }));
    };
    await expect(new GitHub("gh", run).ciTimings("octo/app", 10)).rejects.toThrow(
      "GitHub gives no default branch for octo/app.",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("GitHub merges it did not make", () => {
  /** A gh whose merge reply is lost after the PR merged as `mergeCommit`, by `mergedBy`. */
  function merged(mergedBy: string, fields: Record<string, unknown> = {}): CommandRun {
    return (_file, args) => {
      if (args.includes("PUT")) return Promise.reject(new Error("gh: connection reset"));
      if (args[0] === "pr") return Promise.resolve(prView(fields));
      if (args[1] === "repos/octo/app/commits/m") {
        return Promise.resolve("Fix it (#5)\n\nMerged by Hephaestus for task 1.\n");
      }
      if (args[1] === "repos/octo/app/pulls/5") return Promise.resolve(`${mergedBy}\n`);
      if (args[1] === "user") return Promise.resolve("owner\n");
      return Promise.resolve("");
    };
  }

  it("takes a merge with its marker as someone else's when another account merged it", async () => {
    const github = new GitHub("gh", merged("stranger"));
    await expect(
      github.merge("octo/app", 5, "h", "Merged by Hephaestus for task 1."),
    ).rejects.toThrow(AlreadyMergedError);
    expect(await github.mergedWith("octo/app", "m", "Merged by Hephaestus for task 1.", 5)).toBe(
      false,
    );
  });

  it("takes a merge with its marker as its own when the gh account merged it", async () => {
    const github = new GitHub("gh", merged("owner"));
    expect(await github.mergedWith("octo/app", "m", "Merged by Hephaestus for task 1.", 5)).toBe(
      true,
    );
  });

  it("names the head that merged when someone else merged a newer one", async () => {
    const github = new GitHub("gh", merged("stranger", { headRefOid: "newer" }));
    const error = await github
      .merge("octo/app", 5, "h", "Merged by Hephaestus for task 1.")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AlreadyMergedError);
    expect(error).toMatchObject({ mergeSha: "m", headSha: "newer" });
  });
});

describe("GitHub revert PRs", () => {
  /** GitHub's open PRs, and a revert mutation that opens one and may lose its reply. */
  function fake(loseReply: boolean): { exec: CommandRun; mutations: number } {
    const open: object[] = [
      { number: 3, headRefName: "feature", body: "Reverts octo/app#5", isCrossRepository: false },
      {
        number: 4,
        headRefName: "revert-5-factory/x",
        body: "Reverts octo/app#5",
        isCrossRepository: true,
      },
    ];
    const state = { mutations: 0, exec: undefined as unknown as CommandRun };
    state.exec = (_file, args) => {
      if (args[0] === "pr" && args[1] === "list") return Promise.resolve(JSON.stringify(open));
      if (args[0] === "pr") return Promise.resolve('{"id":"PR_5"}');
      if (args[1] === "graphql") {
        state.mutations += 1;
        open.push({
          number: 12,
          headRefName: "revert-5-factory/x",
          body: "Reverts octo/app#5",
          isCrossRepository: false,
        });
        return loseReply
          ? Promise.reject(new Error("gh api graphql failed: timed out"))
          : Promise.resolve('{"data":{"revertPullRequest":{"revertPullRequest":{"number":12}}}}');
      }
      return Promise.resolve("");
    };
    return state;
  }

  it("opens a revert PR and returns its number", async () => {
    const gh = fake(false);
    expect(await new GitHub("gh", gh.exec).revertPullRequest("octo/app", 5)).toBe(12);
    expect(gh.mutations).toBe(1);
  });

  it("takes the revert PR GitHub names beside errors, which gh reports as a failure", async () => {
    const exec: CommandRun = (_file, args) => {
      if (args[0] === "pr" && args[1] === "list") return Promise.resolve("[]");
      if (args[0] === "pr") return Promise.resolve('{"id":"PR_5"}');
      return Promise.reject(
        ghFailure(
          JSON.stringify({
            data: { revertPullRequest: { revertPullRequest: { number: 12 } } },
            errors: [{ message: "Resource not accessible by integration" }],
          }),
        ),
      );
    };
    expect(await new GitHub("gh", exec).revertPullRequest("octo/app", 5)).toBe(12);
  });

  it("fails with GitHub's refusal when no revert PR was opened", async () => {
    const exec: CommandRun = (_file, args) => {
      if (args[0] === "pr" && args[1] === "list") return Promise.resolve("[]");
      if (args[0] === "pr") return Promise.resolve('{"id":"PR_5"}');
      return Promise.reject(
        ghFailure(
          JSON.stringify({
            data: null,
            errors: [{ message: "Revert is not possible" }],
          }),
        ),
      );
    };
    await expect(new GitHub("gh", exec).revertPullRequest("octo/app", 5)).rejects.toThrow(
      "Revert is not possible",
    );
  });

  it("finds the revert PR GitHub opened when the reply was lost, and opens no second one", async () => {
    const gh = fake(true);
    const github = new GitHub("gh", gh.exec);
    expect(await github.revertPullRequest("octo/app", 5)).toBe(12);
    expect(await github.revertPullRequest("octo/app", 5)).toBe(12);
    expect(gh.mutations).toBe(1);
  });
});

describe("GitHub comments whose reply was lost", () => {
  it("says the comment may have been posted", async () => {
    const exec: CommandRun = (_file, args) =>
      args.includes("POST")
        ? Promise.reject(new Error("gh api failed: timed out"))
        : Promise.resolve('{"number":7}');
    await expect(new GitHub("gh", exec).commentOnIssue("octo/app", 7, "Hi")).rejects.toThrow(
      /may have posted/,
    );
  });
});

describe("GitHub project docs", () => {
  /** A gh that answers from `answers` by endpoint, or with a 404, and records every call. */
  function fake(answers: Record<string, string>): { exec: CommandRun; calls: string[][] } {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
      const answer = answers[endpoint];
      return answer === undefined
        ? Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"))
        : Promise.resolve(answer);
    };
    return { exec, calls };
  }

  it("reads the README, the docs list, and a doc from the default branch with GET requests only", async () => {
    const gh = fake({
      "repos/octo/app/readme": "# App",
      "repos/octo/app/contents/docs": "docs/a.md\ndocs/b.md\n",
      "repos/octo/app/contents/docs/a%20b.md": "A doc",
    });
    const github = new GitHub("gh", gh.exec);
    expect(await github.readme("octo/app")).toBe("# App");
    expect(await github.docs("octo/app")).toEqual(["docs/a.md", "docs/b.md"]);
    expect(await github.file("octo/app", "docs/a b.md")).toBe("A doc");
    for (const args of gh.calls) {
      expect(args[0]).toBe("api");
      // No method other than gh api's default GET, no request body, and no ref to another branch.
      expect(args.join(" ")).not.toMatch(/--method|-X\b|--input|--field|-f\b|-F\b|ref=/);
    }
  });

  it("gives no README, no docs, and no file for a 404", async () => {
    const github = new GitHub("gh", fake({}).exec);
    expect(await github.readme("octo/app")).toBeUndefined();
    expect(await github.docs("octo/app")).toEqual([]);
    expect(await github.file("octo/app", "docs/a.md")).toBeUndefined();
  });

  it("passes on any other failure", async () => {
    const exec: CommandRun = () => Promise.reject(new Error("gh api failed: timeout"));
    await expect(new GitHub("gh", exec).readme("octo/app")).rejects.toThrow("timeout");
  });
});

describe("GitHub project code", () => {
  /** A gh that answers from `answers` by endpoint, or with a 404, and records every call. */
  function fake(answers: Record<string, string>): { exec: CommandRun; calls: string[][] } {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      const endpoint = args.find((arg) => /^(repos|search)\//.test(arg)) ?? "";
      const answer = answers[endpoint];
      return answer === undefined
        ? Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"))
        : Promise.resolve(answer);
    };
    return { exec, calls };
  }

  function getOnly(calls: string[][]): void {
    for (const args of calls) {
      expect(args[0]).toBe("api");
      expect(args.join(" ")).not.toMatch(/--method|-X\b|--input|--field|-f\b|-F\b|ref=/);
    }
  }

  it("lists a directory and reads a file from the default branch with GET requests only", async () => {
    const gh = fake({
      "repos/octo/app/contents": JSON.stringify([
        { path: "README.md", type: "file", size: 6 },
        { path: "src", type: "dir", size: 0 },
      ]),
      "repos/octo/app/contents/src/a%20b.ts": JSON.stringify({
        type: "file",
        size: 5,
        encoding: "base64",
        content: Buffer.from("hello")
          .toString("base64")
          .replace(/(.{2})/g, "$1\n"),
      }),
    });
    const github = new GitHub("gh", gh.exec);
    expect(await github.contents("octo/app", "")).toEqual({
      type: "dir",
      entries: [
        { path: "README.md", type: "file", size: 6 },
        { path: "src", type: "dir", size: 0 },
      ],
    });
    expect(await github.contents("octo/app", "src/a b.ts")).toEqual({
      type: "file",
      data: Buffer.from("hello"),
    });
    getOnly(gh.calls);
  });

  it("reads a file too big for the contents API as raw text", async () => {
    const gh = fake({
      "repos/octo/app/contents/big.txt": JSON.stringify({
        type: "file",
        size: 2_000_000,
        encoding: "none",
        content: "",
      }),
    });
    const exec: CommandRun = (file, args, ...rest) =>
      args.includes("Accept: application/vnd.github.raw")
        ? Promise.resolve("big text")
        : gh.exec(file, args, ...rest);
    expect(await new GitHub("gh", exec).contents("octo/app", "big.txt")).toEqual({
      type: "file",
      data: Buffer.from("big text"),
    });
  });

  it("refuses a file larger than a read fetches", async () => {
    const gh = fake({
      "repos/octo/app/contents/huge.bin": JSON.stringify({
        type: "file",
        size: 50 * 1024 * 1024,
        encoding: "none",
        content: "",
      }),
    });
    await expect(new GitHub("gh", gh.exec).contents("octo/app", "huge.bin")).rejects.toThrow(
      "huge.bin is 52428800 bytes, more than the 10485760 a read fetches.",
    );
    expect(gh.calls).toHaveLength(1);
  });

  it("gives nothing for a missing path, and an error when the repo itself cannot be read", async () => {
    const readable = fake({ "repos/octo/app": "{}" });
    expect(await new GitHub("gh", readable.exec).contents("octo/app", "nope")).toBeUndefined();
    await expect(new GitHub("gh", fake({}).exec).contents("octo/gone", "")).rejects.toThrow(
      "Not Found (HTTP 404)",
    );
  });

  it("searches only the project's code for the term, as a phrase, with GET requests only", async () => {
    const q = encodeURIComponent('"merge policy repo:evil/x" repo:octo/app');
    const gh = fake({
      [`search/code?q=${q}&per_page=20`]: JSON.stringify({
        total_count: 2,
        items: [
          {
            path: "src/merge.ts",
            repository: { full_name: "octo/app" },
            text_matches: [
              { property: "content", fragment: "// the merge policy\nconst x = 1;" },
              { property: "path", fragment: "src/merge.ts" },
            ],
          },
          { path: "steal.ts", repository: { full_name: "evil/x" }, text_matches: [] },
        ],
      }),
    });
    expect(
      await new GitHub("gh", gh.exec).searchCode("octo/app", 'merge "policy" repo:evil/x'),
    ).toEqual([{ path: "src/merge.ts", fragments: ["// the merge policy\nconst x = 1;"] }]);
    expect(gh.calls[0]).toContain("Accept: application/vnd.github.text-match+json");
    getOnly(gh.calls);
  });
});

describe("GitHub sub-issue links", () => {
  /** A gh that answers each GraphQL call with the next of `answers`, and records the calls. */
  function graphqlExec(...answers: unknown[]): { exec: CommandRun; calls: string[][] } {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      return Promise.resolve(JSON.stringify({ data: answers[calls.length - 1] }));
    };
    return { exec, calls };
  }
  const variable = (args: string[] | undefined, name: string): string | undefined =>
    args?.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

  it("accepts an issue of the same repo as a parent", async () => {
    const { exec } = graphqlExec({
      repository: {
        issueOrPullRequest: { __typename: "Issue", repository: { nameWithOwner: "Octo/App" } },
      },
    });
    await expect(new GitHub("gh", exec).checkParent("octo/app", 1)).resolves.toBeUndefined();
  });

  it("refuses a parent that is missing, a pull request, or answers from another repo", async () => {
    const missing = graphqlExec({ repository: { issueOrPullRequest: null } });
    await expect(new GitHub("gh", missing.exec).checkParent("octo/app", 9)).rejects.toThrow(
      "Issue octo/app#9 does not exist",
    );
    const pull = graphqlExec({
      repository: {
        issueOrPullRequest: {
          __typename: "PullRequest",
          repository: { nameWithOwner: "octo/app" },
        },
      },
    });
    await expect(new GitHub("gh", pull.exec).checkParent("octo/app", 5)).rejects.toThrow(
      "octo/app#5 is a pull request",
    );
    const moved = graphqlExec({
      repository: {
        issueOrPullRequest: { __typename: "Issue", repository: { nameWithOwner: "octo/lib" } },
      },
    });
    await expect(new GitHub("gh", moved.exec).checkParent("octo/app", 3)).rejects.toThrow(
      "octo/lib",
    );
  });

  it("links a sub-issue by the two issues' node ids", async () => {
    const { exec, calls } = graphqlExec(
      { repository: { parent: { id: "I_parent" }, child: { id: "I_child" } } },
      { addSubIssue: { issue: { number: 1 } } },
    );
    await new GitHub("gh", exec).addSubIssue("octo/app", 1, 7);
    expect(calls).toHaveLength(2);
    expect(variable(calls[0], "parent")).toBe("1");
    expect(variable(calls[0], "child")).toBe("7");
    expect(variable(calls[1], "query")).toContain("addSubIssue");
    expect(variable(calls[1], "issue")).toBe("I_parent");
    expect(variable(calls[1], "sub")).toBe("I_child");
  });

  it("fails when GitHub answers the link with errors and no payload", async () => {
    const calls: string[][] = [];
    const exec: CommandRun = (_file, args) => {
      calls.push(args);
      if (calls.length === 1) {
        return Promise.resolve(
          JSON.stringify({ data: { repository: { parent: { id: "P" }, child: { id: "C" } } } }),
        );
      }
      return Promise.reject(
        Object.assign(new Error("gh: exit 1"), {
          cause: {
            stdout: JSON.stringify({
              data: { addSubIssue: null },
              errors: [{ message: "Parent cannot have more than 100 sub-issues" }],
            }),
          },
        }),
      );
    };
    await expect(new GitHub("gh", exec).addSubIssue("octo/app", 1, 7)).rejects.toThrow(
      "GitHub did not put octo/app#7 under #1",
    );
  });
});

describe("GitHub.evidence", () => {
  const ref = "hephaestus/evidence/0123abcd-task-1";
  /** A gh holding one evidence commit with tree `t1` and two files, which records every call. */
  function fake(): { exec: CommandRun; calls: string[] } {
    const calls: string[] = [];
    const answers: Record<string, unknown> = {
      [`repos/octo/app/git/ref/${ref}`]: { object: { sha: "c1" } },
      "repos/octo/app/git/commits/c1": { tree: { sha: "t1" } },
      "repos/octo/app/git/trees/t1": {
        tree: [
          { path: "a.png", type: "blob", sha: "b1", size: 3 },
          { path: "b.txt", type: "blob", sha: "b2", size: 2 },
        ],
      },
      "repos/octo/app/git/blobs/b1": {
        content: Buffer.from("png").toString("base64"),
        encoding: "base64",
      },
      "repos/octo/app/git/blobs/b2": {
        content: Buffer.from("ok").toString("base64"),
        encoding: "base64",
      },
    };
    const exec: CommandRun = (_file, args) => {
      const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
      calls.push(endpoint);
      const answer = answers[endpoint];
      return answer === undefined
        ? Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"))
        : Promise.resolve(JSON.stringify(answer));
    };
    return { exec, calls };
  }

  it("reads the files of a tree not posted yet", async () => {
    for (const posted of [undefined, "t0"]) {
      const gh = fake();
      const evidence = await new GitHub("gh", gh.exec).evidence("octo/app", ref, posted);
      expect(evidence).toEqual({
        tree: "t1",
        files: [
          { name: "a.png", data: Buffer.from("png") },
          { name: "b.txt", data: Buffer.from("ok") },
        ],
      });
      expect(gh.calls).toContain("repos/octo/app/git/trees/t1");
    }
  });

  it("stops at the commit when its tree is the one already posted", async () => {
    const gh = fake();
    expect(await new GitHub("gh", gh.exec).evidence("octo/app", ref, "t1")).toBe("unchanged");
    expect(gh.calls).toEqual([`repos/octo/app/git/ref/${ref}`, "repos/octo/app/git/commits/c1"]);
  });

  it("gives no evidence when the ref does not exist", async () => {
    const gh = fake();
    expect(
      await new GitHub("gh", gh.exec).evidence("octo/app", "hephaestus/evidence/none", "t1"),
    ).toBeUndefined();
  });
});

describe("GitHub rate limits and concurrency", () => {
  /** A failure shaped as the command runner gives it: its message holds every argument, and gh's stderr is on its cause. */
  const ghFailure = (args: string[], stderr: string): Error =>
    new Error(`gh ${args.join(" ")} failed: ${stderr || "Command failed"}`, {
      cause: Object.assign(new Error(`Command failed: gh ${args.join(" ")}`), {
        stderr,
        stdout: "",
      }),
    });
  const limited = () =>
    Promise.reject(
      ghFailure(["api", "search/code"], "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n"),
    );

  it("runs at most GH_CONCURRENCY gh calls at once, and starts each waiting call as one ends", async () => {
    let running = 0;
    let most = 0;
    const finish: (() => void)[] = [];
    const exec: CommandRun = () => {
      running += 1;
      most = Math.max(most, running);
      return new Promise((resolve) => {
        finish.push(() => {
          running -= 1;
          resolve("https://github.com/octo/app/issues/1\n");
        });
      });
    };
    const github = new GitHub("gh", exec);
    const calls = Array.from({ length: GH_CONCURRENCY * 3 }, () =>
      github.createIssue("octo/app", "t", "b"),
    );
    for (let ended = 0; ended < calls.length; ended++) {
      await new Promise((resolve) => setImmediate(resolve));
      expect(running).toBeLessThanOrEqual(GH_CONCURRENCY);
      finish.shift()?.();
    }
    expect(await Promise.all(calls)).toHaveLength(GH_CONCURRENCY * 3);
    expect(most).toBe(GH_CONCURRENCY);
  });

  it("retries a call GitHub refused for its rate limit with growing waits, and then succeeds", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const exec: CommandRun = () => {
      attempts += 1;
      return attempts <= 2 ? limited() : Promise.resolve(JSON.stringify({ items: [] }));
    };
    const github = new GitHub("gh", exec, {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });

    expect(await github.searchCode("octo/app", "merge")).toEqual([]);
    expect(waits).toEqual(RATE_LIMIT_BACKOFF_MS.slice(0, 2));
    expect(waits[1]).toBeGreaterThan(waits[0] ?? 0);
    expect(github.rateLimitedAt()).toBeDefined();
  });

  it("gives up after a bounded number of retries with an error that names the rate limit", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const exec: CommandRun = () => {
      attempts += 1;
      return limited();
    };
    const github = new GitHub("gh", exec, {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });

    const failed = await github.searchCode("octo/app", "merge").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(GitHubRateLimitError);
    expect(isRateLimited(failed)).toBe(true);
    expect(isRateLimited(new Error("wrapped", { cause: failed }))).toBe(true);
    expect(String(failed)).toMatch(/GitHub's API rate limit/);
    expect(attempts).toBe(RATE_LIMIT_BACKOFF_MS.length + 1);
    expect(waits).toEqual(RATE_LIMIT_BACKOFF_MS);
  });

  it("recognizes secondary rate limits and HTTP 429, and retries no other failure", async () => {
    for (const message of [
      "gh: You have exceeded a secondary rate limit. (HTTP 403)",
      "gh: Too Many Requests (HTTP 429)",
    ]) {
      let attempts = 0;
      const exec: CommandRun = () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(ghFailure(["api"], message))
          : Promise.resolve("https://github.com/octo/app/issues/3\n");
      };
      const github = new GitHub("gh", exec, { sleep: () => Promise.resolve() });
      expect(await github.createIssue("octo/app", "t", "b")).toBe(3);
    }
    let attempts = 0;
    const exec: CommandRun = () => {
      attempts += 1;
      return Promise.reject(ghFailure(["api"], "gh: Not Found (HTTP 404)"));
    };
    const github = new GitHub("gh", exec, { sleep: () => Promise.resolve() });
    await expect(github.createIssue("octo/app", "t", "b")).rejects.toThrow(/Not Found/);
    expect(attempts).toBe(1);
    expect(github.rateLimitedAt()).toBeUndefined();
  });

  it("judges a failure by gh's stderr alone, so arguments that name a rate limit retry nothing", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const exec: CommandRun = (_file, args) => {
      attempts += 1;
      return Promise.reject(ghFailure(args, "gh: Server Error (HTTP 502)"));
    };
    const github = new GitHub("gh", exec, {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });

    await expect(
      github.createIssue("octo/app", "GitHub API rate limits cause failed tasks", "body"),
    ).rejects.toThrow(/HTTP 502/);
    expect(attempts).toBe(1);
    expect(waits).toEqual([]);
    expect(github.rateLimitedAt()).toBeUndefined();
  });

  it("fails a GraphQL read refused for the rate limit after every retry with an error that names it", async () => {
    const exec: CommandRun = (_file, args) =>
      Promise.reject(ghFailure(args, "gh: API rate limit exceeded for user ID 1. (HTTP 403)"));
    const github = new GitHub("gh", exec, { sleep: () => Promise.resolve() });

    const failed = await github.readIssue("octo/app", 1).catch((error: unknown) => error);

    expect(isRateLimited(failed)).toBe(true);
    expect(String(failed)).toMatch(/GitHub's API rate limit was reached.*API rate limit exceeded/);
  });

  it("makes no more gh calls in retry() once the rate limit's own retries are spent", async () => {
    let viewerReads = 0;
    const exec: CommandRun = (_file, args) => {
      if (args.includes("user")) {
        viewerReads += 1;
        return Promise.reject(
          ghFailure(args, "gh: API rate limit exceeded for user ID 1. (HTTP 403)"),
        );
      }
      if (args.some((arg) => arg.includes("/commits/"))) {
        return Promise.resolve("Merged by Hephaestus for task 1.\n");
      }
      return Promise.resolve("someone\n");
    };
    const github = new GitHub("gh", exec, { sleep: () => Promise.resolve() });

    expect(
      await github.mergedWith("octo/app", "abc", "Merged by Hephaestus for task 1.", 7),
    ).toBeUndefined();
    expect(viewerReads).toBe(RATE_LIMIT_BACKOFF_MS.length + 1);
  });

  it("does not hold a call slot while it waits to retry", async () => {
    let release: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let searches = 0;
    const exec: CommandRun = (_file, args) => {
      if (args.some((arg) => arg.startsWith("search/code"))) {
        searches += 1;
        return searches <= GH_CONCURRENCY ? limited() : Promise.resolve('{"items":[]}');
      }
      return Promise.resolve("https://github.com/octo/app/issues/5\n");
    };
    const github = new GitHub("gh", exec, { sleep: () => waiting });
    const searchesDone = Promise.all(
      Array.from({ length: GH_CONCURRENCY }, () => github.searchCode("octo/app", "x")),
    );
    await new Promise((resolve) => setImmediate(resolve));
    // Every slot's call is waiting out the limit, and another call still runs.
    expect(await github.createIssue("octo/app", "t", "b")).toBe(5);
    release();
    await searchesDone;
  });
});

describe("closePullRequest", () => {
  function pulls(state: "open" | "closed"): { github: GitHub; writes: string[] } {
    const writes: string[] = [];
    const exec: CommandRun = (_file, args, _cwd, _timeoutMs, input) => {
      if (args.includes("PATCH")) {
        writes.push(`${args[args.indexOf("PATCH") + 1] ?? ""} ${input ?? ""}`);
        return Promise.resolve("{}");
      }
      return Promise.resolve(
        JSON.stringify({ number: 6, html_url: "u", title: "t", state, head: {}, base: {} }),
      );
    };
    return { github: new GitHub("gh", exec), writes };
  }

  it("closes an open PR", async () => {
    const { github, writes } = pulls("open");
    expect(await github.closePullRequest("octo/app", 6)).toBe(true);
    expect(writes).toEqual(['repos/octo/app/pulls/6 {"state":"closed"}']);
  });

  it("leaves a closed or merged PR as it is", async () => {
    const { github, writes } = pulls("closed");
    expect(await github.closePullRequest("octo/app", 6)).toBe(false);
    expect(writes).toEqual([]);
  });
});
