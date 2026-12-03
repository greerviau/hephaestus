import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { GitHub } from "../../src/factory/github.js";
import { MAX_ISSUE_TEXT } from "../../src/factory/issue-tools.js";
import { FactoryMcp } from "../../src/factory/mcp.js";
import type { CommandRun } from "../../src/workers/config-repo.js";
import { sampleConfig } from "../config/fixtures.js";
import { harness } from "./harness.js";

const TOKENS = { communicator: "c-token", lead: "l-token", improver: "i-token" };

interface Item {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason?: string | null;
  labels: { name: string }[];
  pull?: boolean;
  /** Belongs to another repo, as a search can return. */
  elsewhere?: boolean;
  /** The issue of octo/app this one is a sub-issue of. */
  parent?: number;
  comments: { body: string; user: { login: string }; html_url: string; created_at: string }[];
}

/**
 * A gh that answers the REST and GraphQL calls the issue tools make, from one repo's items. Like
 * GitHub, the REST issues endpoints answer for pull requests too, which carry `pull_request`.
 */
class FakeRest {
  items = new Map<number, Item>();
  repoLabels = ["bug", "enhancement", "needs owner"];
  /** Every call that changes something, as method and path. */
  writes: string[] = [];
  /** What each write sent on stdin. */
  inputs: unknown[] = [];
  /** Every argument list, so a test can check what reached the command line. */
  calls: string[][] = [];

  add(item: Partial<Item> & { number: number }): Item {
    const full: Item = {
      title: `Item ${String(item.number)}`,
      body: "",
      state: "open",
      labels: [],
      comments: [],
      ...item,
    };
    this.items.set(item.number, full);
    return full;
  }

  private rest(item: Item): Record<string, unknown> {
    return {
      number: item.number,
      title: item.title,
      body: item.body,
      state: item.state,
      state_reason: item.state_reason ?? null,
      labels: item.labels,
      user: { login: "someone" },
      html_url: `https://github.com/octo/app/${item.pull === true ? "pull" : "issues"}/${String(item.number)}`,
      comments: item.comments.length,
      updated_at: "2026-11-27T10:00:00Z",
      repository_url: `https://api.github.com/repos/${item.elsewhere === true ? "other/thing" : "octo/app"}`,
      ...(item.pull === true ? { pull_request: { url: "x" } } : {}),
    };
  }

  exec: CommandRun = (_file, args, _cwd, _timeout, input) => {
    this.calls.push(args);
    const notFound = (): Promise<string> =>
      Promise.reject(new Error("gh api failed: gh: Not Found (HTTP 404)"));
    const methodAt = args.indexOf("--method");
    const method = methodAt === -1 ? "GET" : (args[methodAt + 1] ?? "GET");
    const path = (
      args.find((arg) => arg.startsWith("repos/") || arg.startsWith("search/")) ?? ""
    ).replace(/\?.*$/, "");
    const field = (name: string): string | undefined =>
      args
        .filter((_arg, index) => args[index - 1] === "-f")
        .find((arg) => arg.startsWith(`${name}=`))
        ?.slice(name.length + 1);
    if (method !== "GET") {
      this.writes.push(`${method} ${path}`);
      this.inputs.push(input === undefined ? undefined : JSON.parse(input));
    }
    let match: RegExpExecArray | null;
    if (args[1] === "graphql") {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const int = (name: string): number =>
        Number(
          args
            .find((arg, index) => args[index - 1] === "-F" && arg.startsWith(`${name}=`))
            ?.slice(name.length + 1),
        );
      const linked = (item: Item): Record<string, unknown> => ({
        number: item.number,
        title: item.title,
        state: item.state.toUpperCase(),
        repository: { nameWithOwner: "octo/app" },
      });
      const summary = (item: Item): Record<string, unknown> => ({
        number: item.number,
        title: item.title,
        state: item.state.toUpperCase(),
        url: `https://github.com/octo/app/issues/${String(item.number)}`,
        updatedAt: "2026-11-27T10:00:00Z",
        author: { __typename: "User", login: "someone" },
        labels: { nodes: item.labels },
      });
      if (query.includes("issues(states: OPEN")) {
        // Like GitHub, the issues connection holds no pull requests.
        const open = [...this.items.values()]
          .filter((item) => item.state === "open" && item.pull !== true)
          .sort((a, b) => b.number - a.number);
        const nodes = open.slice(0, int("first")).map((item) => ({
          ...summary(item),
          comments: { totalCount: item.comments.length },
        }));
        return Promise.resolve(
          JSON.stringify({
            data: { repository: { issues: { totalCount: open.length, nodes } } },
          }),
        );
      }
      const number = int("number");
      const item = this.items.get(number);
      const parent = item?.parent === undefined ? undefined : this.items.get(item.parent);
      const subs = [...this.items.values()].filter((sub) => sub.parent === number);
      return Promise.resolve(
        JSON.stringify({
          data: {
            repository: {
              issueOrPullRequest:
                item === undefined
                  ? null
                  : item.pull === true
                    ? { __typename: "PullRequest" }
                    : {
                        __typename: "Issue",
                        ...summary(item),
                        body: item.body,
                        stateReason: item.state_reason?.toUpperCase() ?? null,
                        comments: {
                          totalCount: item.comments.length,
                          nodes: item.comments.slice(0, 100).map((comment) => ({
                            author: { __typename: "User", login: comment.user.login },
                            body: comment.body,
                            url: comment.html_url,
                            createdAt: comment.created_at,
                          })),
                        },
                        parent: parent === undefined ? null : linked(parent),
                        subIssues: { nodes: subs.map(linked) },
                      },
            },
          },
        }),
      );
    }
    if (path === "repos/octo/app/labels") {
      return Promise.resolve(
        this.repoLabels.map((name) => JSON.stringify({ name })).join("\n") + "\n",
      );
    }
    if (path === "search/issues") {
      const q = field("q") ?? "";
      const labels = [...q.matchAll(/label:"([^"]*)"/g)].map((m) => m[1] ?? "");
      const states = new Set(
        [...q.matchAll(/(?:^|\s)(?:is|state):(open|closed)\b/g)].map((m) => m[1] ?? ""),
      );
      const words = q
        .replace(/label:"[^"]*"/g, "")
        .split(/\s+/)
        .filter((word) => word !== "" && !word.includes(":"));
      const found = [...this.items.values()]
        .filter((item) => !q.includes("is:issue") || item.pull !== true)
        // Like GitHub, a second state qualifier widens the search instead of narrowing it.
        .filter((item) => states.size === 0 || states.has(item.state))
        .filter((item) => labels.every((l) => item.labels.some((x) => x.name === l)))
        .filter((item) => words.every((w) => `${item.title} ${item.body}`.includes(w)))
        .sort((a, b) => b.number - a.number);
      return Promise.resolve(
        JSON.stringify({ total_count: found.length, items: found.map((i) => this.rest(i)) }),
      );
    }
    if ((match = /^repos\/octo\/app\/issues\/(\d+)$/.exec(path))) {
      const item = this.items.get(Number(match[1]));
      if (item === undefined) return notFound();
      if (method === "PATCH") Object.assign(item, JSON.parse(input ?? "{}"));
      return Promise.resolve(JSON.stringify(this.rest(item)));
    }
    if ((match = /^repos\/octo\/app\/issues\/(\d+)\/comments$/.exec(path))) {
      const item = this.items.get(Number(match[1]));
      return item === undefined ? notFound() : Promise.resolve(JSON.stringify(item.comments));
    }
    if ((match = /^repos\/octo\/app\/issues\/(\d+)\/labels$/.exec(path))) {
      const item = this.items.get(Number(match[1]));
      if (item === undefined) return notFound();
      for (const name of (JSON.parse(input ?? "{}") as { labels: string[] }).labels) {
        if (!item.labels.some((label) => label.name === name)) item.labels.push({ name });
      }
      return Promise.resolve(JSON.stringify(item.labels));
    }
    if ((match = /^repos\/octo\/app\/issues\/(\d+)\/labels\/(.+)$/.exec(path))) {
      const item = this.items.get(Number(match[1]));
      const name = decodeURIComponent(match[2] ?? "");
      if (item?.labels.some((label) => label.name === name) !== true) return notFound();
      item.labels = item.labels.filter((label) => label.name !== name);
      return Promise.resolve(JSON.stringify(item.labels));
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

async function start(): Promise<{ gh: FakeRest; call: Call; mcp: FactoryMcp; url: string }> {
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
    issues: new GitHub("gh", gh.exec),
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
  return { gh, call, mcp, url };
}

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

const MUTATIONS: [string, Record<string, unknown>][] = [
  ["edit_issue", { title: "New title" }],
  ["set_issue_state", { state: "closed" }],
  ["label_issue", { add: ["bug"] }],
];

describe("list_issues", () => {
  it("lists open issues newest first with their URLs and skips pull requests", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Old bug", labels: [{ name: "bug" }] });
    gh.add({ number: 2, title: "A PR", pull: true });
    gh.add({ number: 3, title: "Closed one", state: "closed" });
    gh.add({ number: 4, title: "New feature" });
    const { error, value } = await call("list_issues", { repo: "octo/app" });
    expect(error).toBe(false);
    expect(value.issues).toEqual([
      expect.objectContaining({
        issue: 4,
        url: "https://github.com/octo/app/issues/4",
        title: "New feature",
        state: "open",
      }),
      expect.objectContaining({ issue: 1, labels: ["bug"] }),
    ]);
    expect(value.more).toBeUndefined();
  });

  it("filters by a search term and by labels, and never lists a pull request that matches", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Login fails", labels: [{ name: "bug" }] });
    gh.add({ number: 2, title: "Login page redesign" });
    gh.add({ number: 3, title: "Login fix", pull: true, labels: [{ name: "bug" }] });
    gh.add({ number: 4, title: "Dark mode" });
    const searched = await call("list_issues", { repo: "octo/app", search: "Login" });
    expect((searched.value.issues as { issue: number }[]).map((i) => i.issue)).toEqual([2, 1]);
    const labeled = await call("list_issues", { repo: "octo/app", labels: ["bug"] });
    expect((labeled.value.issues as { issue: number }[]).map((i) => i.issue)).toEqual([1]);
    const q = gh.calls.flat().find((arg) => arg.startsWith("q=") && arg.includes("label:"));
    expect(q).toContain('label:"bug"');
    expect(q).toContain("is:issue");
  });

  it("lists in one call, never a pull request, even when newer open PRs outnumber the limit", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Behind the PRs" });
    for (let n = 2; n <= 101; n++) gh.add({ number: n, pull: true });
    gh.add({ number: 102, title: "Newest" });
    const { value } = await call("list_issues", { repo: "octo/app", limit: 2 });
    expect((value.issues as { issue: number }[]).map((i) => i.issue)).toEqual([102, 1]);
    expect(value.more).toBeUndefined();
    expect(gh.calls).toHaveLength(1);
  });

  it("returns at most the limit and says more match", async () => {
    const { gh, call } = await start();
    for (let n = 1; n <= 5; n++) gh.add({ number: n });
    const { value } = await call("list_issues", { repo: "octo/app", limit: 2 });
    expect((value.issues as { issue: number }[]).map((i) => i.issue)).toEqual([5, 4]);
    expect(value.more).toMatch(/More open issues match/);
  });

  it("refuses a search that names another repo, org, or user, before any call to GitHub", async () => {
    const { gh, call } = await start();
    for (const search of ["repo:other/thing", "crash -org:octo", "(user:someone)"]) {
      const { error, value } = await call("list_issues", { repo: "octo/app", search });
      expect(error).toBe(true);
      expect(value.error).toMatch(/cannot name a repo, org, or user/);
    }
    expect(gh.calls).toEqual([]);
  });

  it("refuses a search that names a state or kind, so closed issues are never listed", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Login fails", state: "closed" });
    gh.add({ number: 2, title: "Login open" });
    for (const search of ["is:closed", "Login state:closed", "Login -is:open", "(is:pr)"]) {
      const { error, value } = await call("list_issues", { repo: "octo/app", search });
      expect(error).toBe(true);
      expect(value.error).toMatch(/cannot name a state or kind/);
    }
    expect(gh.calls).toEqual([]);
  });

  it("never returns a closed issue from the client, even for a search that asks for one", async () => {
    const gh = new FakeRest();
    gh.add({ number: 1, title: "Login fails", state: "closed" });
    gh.add({ number: 2, title: "Login open" });
    const { issues } = await new GitHub("gh", gh.exec).listIssues("octo/app", {
      search: "Login is:closed",
      limit: 30,
    });
    expect(issues.map((issue) => issue.number)).toEqual([2]);
  });

  it("keeps only the project's own issues from a search", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Login fails" });
    gh.add({ number: 2, title: "Login elsewhere", elsewhere: true });
    const { value } = await call("list_issues", { repo: "octo/app", search: "Login" });
    expect((value.issues as { issue: number }[]).map((i) => i.issue)).toEqual([1]);
    expect(value.more).toBeUndefined();
  });

  it("refuses a label with a double quote", async () => {
    const { call } = await start();
    const { error, value } = await call("list_issues", { repo: "octo/app", labels: ['a"b'] });
    expect(error).toBe(true);
    expect(value.error).toMatch(/cannot contain a double quote/);
  });
});

describe("read_issue", () => {
  it("returns the issue with its body and comments, oldest first", async () => {
    const { gh, call } = await start();
    gh.add({
      number: 7,
      title: "Crash",
      body: "It crashes.",
      comments: [
        {
          body: "Seen too.",
          user: { login: "a" },
          html_url: "https://github.com/octo/app/issues/7#issuecomment-1",
          created_at: "2026-11-27T09:00:00Z",
        },
        {
          body: "x".repeat(MAX_ISSUE_TEXT + 5),
          user: { login: "b" },
          html_url: "https://github.com/octo/app/issues/7#issuecomment-2",
          created_at: "2026-11-27T09:30:00Z",
        },
      ],
    });
    const { error, value } = await call("read_issue", { repo: "octo/app", issue_number: 7 });
    expect(error).toBe(false);
    // The issue, its comments, and its links come in one call.
    expect(gh.calls).toHaveLength(1);
    expect(value).toMatchObject({
      issue: 7,
      url: "https://github.com/octo/app/issues/7",
      title: "Crash",
      body: "It crashes.",
    });
    const comments = value.comments as { author: string; body: string }[];
    expect(comments.map((c) => c.author)).toEqual(["a", "b"]);
    expect(comments[0]?.body).toBe("Seen too.");
    expect(comments[1]?.body).toMatch(/\[cut: 5 more characters\]$/);
  });
});

describe("read_issue links", () => {
  it("returns the issue's parent and its sub-issues, each with its number, title, and state", async () => {
    const { gh, call } = await start();
    gh.add({ number: 1, title: "Epic" });
    gh.add({ number: 7, title: "Part", parent: 1 });
    gh.add({ number: 8, title: "Step", parent: 7, state: "closed" });
    gh.add({ number: 9, title: "Other step", parent: 7 });

    const { error, value } = await call("read_issue", { repo: "octo/app", issue_number: 7 });

    expect(error).toBe(false);
    expect(value.parent).toEqual({ repo: "octo/app", issue: 1, title: "Epic", state: "open" });
    expect(value.sub_issues).toEqual([
      { repo: "octo/app", issue: 8, title: "Step", state: "closed" },
      { repo: "octo/app", issue: 9, title: "Other step", state: "open" },
    ]);
  });

  it("refuses a pull request's number as a pull request, even though its links cannot be read", async () => {
    const { gh, call } = await start();
    gh.add({ number: 8, title: "A PR", pull: true });

    const { error, value } = await call("read_issue", { repo: "octo/app", issue_number: 8 });

    expect(error).toBe(true);
    expect(String(value.error)).toContain("is a pull request");
  });
});

describe("edit_issue", () => {
  it("sends the new title and body on stdin and returns the issue URL", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7, title: "Old", body: "Old body" });
    const { error, value } = await call("edit_issue", {
      repo: "octo/app",
      issue_number: 7,
      title: " New ",
      body: "New $(body)",
    });
    expect(error).toBe(false);
    expect(value).toMatchObject({ url: "https://github.com/octo/app/issues/7", title: "New" });
    expect(gh.writes).toEqual(["PATCH repos/octo/app/issues/7"]);
    expect(gh.inputs).toEqual([{ title: "New", body: "New $(body)" }]);
    expect(gh.calls.flat().join(" ")).not.toContain("New $(body)");
  });

  it("refuses a call with neither title nor body, or an empty title, and changes nothing", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7 });
    const none = await call("edit_issue", { repo: "octo/app", issue_number: 7 });
    expect(none.value.error).toMatch(/Pass a new title, a new body, or both/);
    const empty = await call("edit_issue", { repo: "octo/app", issue_number: 7, title: "  " });
    expect(empty.value.error).toMatch(/new title is empty/);
    expect(gh.writes).toEqual([]);
  });
});

describe("set_issue_state", () => {
  it("closes an issue as not planned and reopens it, returning its URL", async () => {
    const { gh, call } = await start();
    const item = gh.add({ number: 7 });
    const closed = await call("set_issue_state", {
      repo: "octo/app",
      issue_number: 7,
      state: "closed",
      reason: "not_planned",
    });
    expect(closed.value).toMatchObject({
      url: "https://github.com/octo/app/issues/7",
      state: "closed",
    });
    expect(item.state_reason).toBe("not_planned");
    const reopened = await call("set_issue_state", {
      repo: "octo/app",
      issue_number: 7,
      state: "open",
    });
    expect(reopened.value).toMatchObject({ state: "open" });
    expect(gh.inputs).toEqual([
      { state: "closed", state_reason: "not_planned" },
      { state: "open" },
    ]);
  });

  it("leaves an issue already in that state alone and says so", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7 });
    const { value } = await call("set_issue_state", {
      repo: "octo/app",
      issue_number: 7,
      state: "open",
    });
    expect(value.note).toMatch(/already open/);
    expect(gh.writes).toEqual([]);
  });

  it("refuses a reason when reopening", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7, state: "closed" });
    const { value } = await call("set_issue_state", {
      repo: "octo/app",
      issue_number: 7,
      state: "open",
      reason: "completed",
    });
    expect(value.error).toMatch(/only for closing/);
    expect(gh.writes).toEqual([]);
  });
});

describe("label_issue", () => {
  it("adds and removes labels in the repo's spelling and returns the URL and labels", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7, labels: [{ name: "needs owner" }] });
    const { error, value } = await call("label_issue", {
      repo: "octo/app",
      issue_number: 7,
      add: ["Bug"],
      remove: ["Needs Owner", "enhancement"],
    });
    expect(error).toBe(false);
    expect(value).toMatchObject({
      url: "https://github.com/octo/app/issues/7",
      labels: ["bug"],
      not_on_issue: ["enhancement"],
    });
    expect(gh.writes).toEqual([
      "POST repos/octo/app/issues/7/labels",
      "DELETE repos/octo/app/issues/7/labels/needs%20owner",
    ]);
  });

  it("refuses a label the repo does not have, creating nothing", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7 });
    const { error, value } = await call("label_issue", {
      repo: "octo/app",
      issue_number: 7,
      add: ["bgu"],
    });
    expect(error).toBe(true);
    expect(value.error).toMatch(/octo\/app has no label named "bgu"/);
    expect(gh.writes).toEqual([]);
  });

  it("refuses no labels, or one label both added and removed", async () => {
    const { gh, call } = await start();
    gh.add({ number: 7 });
    const none = await call("label_issue", { repo: "octo/app", issue_number: 7 });
    expect(none.value.error).toMatch(/Pass labels to add/);
    const both = await call("label_issue", {
      repo: "octo/app",
      issue_number: 7,
      add: ["bug"],
      remove: ["BUG"],
    });
    expect(both.value.error).toMatch(/added and removed at once/);
    expect(gh.writes).toEqual([]);
  });
});

describe("the issue tools' refusals", () => {
  it("refuse a pull request's number with a clear message and change nothing", async () => {
    const { gh, call } = await start();
    gh.add({ number: 8, pull: true });
    for (const [name, args] of [["read_issue", {}], ...MUTATIONS] as const) {
      const { error, value } = await call(name, { repo: "octo/app", issue_number: 8, ...args });
      expect(error).toBe(true);
      expect(value.error).toBe(
        "octo/app#8 is a pull request, not an issue. These tools work on issues only.",
      );
    }
    expect(gh.writes).toEqual([]);
  });

  it("refuse a number that does not exist and change nothing", async () => {
    const { gh, call } = await start();
    for (const [name, args] of [["read_issue", {}], ...MUTATIONS] as const) {
      const { error, value } = await call(name, { repo: "octo/app", issue_number: 404, ...args });
      expect(error).toBe(true);
      expect(value.error).toBe("Issue octo/app#404 does not exist.");
    }
    expect(gh.writes).toEqual([]);
  });

  it("refuse a repo that is not a factory project before any call to GitHub", async () => {
    const { gh, call } = await start();
    const calls: [string, Record<string, unknown>][] = [
      ["list_issues", {}],
      ["read_issue", { issue_number: 7 }],
      ...MUTATIONS.map(([name, args]): [string, Record<string, unknown>] => [
        name,
        { issue_number: 7, ...args },
      ]),
    ];
    for (const [name, args] of calls) {
      const { error, value } = await call(name, { repo: "other/thing", ...args });
      expect(error).toBe(true);
      expect(value.error).toBe("other/thing is not a factory project.");
    }
    expect(gh.calls).toEqual([]);
  });

  it("offer the readers to the communicator and the lead, the changes to the communicator only, and record every call", async () => {
    const { call, mcp, url } = await start();
    await call("list_issues", { repo: "octo/app" });
    expect(mcp.calls()[0]).toMatchObject({ role: "communicator", tool: "list_issues", ok: true });
    for (const [role, token] of Object.entries(TOKENS)) {
      const c = await client(url, token);
      const names = new Set((await c.listTools()).tools.map((tool) => tool.name));
      await c.close();
      for (const tool of ["list_issues", "read_issue"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(role !== "improver");
      }
      for (const tool of ["edit_issue", "set_issue_state", "label_issue"]) {
        expect(names.has(tool), `${role} ${tool}`).toBe(role === "communicator");
      }
    }
  });

  it("lets the lead read an issue's body and acceptance criteria for its brief", async () => {
    const { gh, call, mcp } = await start();
    gh.add({ number: 9, title: "Retry", body: "## Acceptance criteria\n1. It retries." });
    const { error, value } = await call(
      "read_issue",
      { repo: "octo/app", issue_number: 9 },
      TOKENS.lead,
    );
    expect(error).toBe(false);
    expect(value).toMatchObject({ issue: 9, body: "## Acceptance criteria\n1. It retries." });
    expect(mcp.calls()[0]).toMatchObject({ role: "lead", tool: "read_issue", ok: true });
  });
});
