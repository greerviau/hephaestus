import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fetch } from "../src/discord.js";
import { TaskStore, MERGE_CONFLICT_DETAIL, UNPARKED_DETAIL } from "../src/factory/tasks.js";
import { getMeta } from "../src/meta.js";
import { RequestThreads, milestone, trackingLine } from "../src/request-threads.js";
import { type Database, openStore } from "../src/store.js";

const BOT = "111111111111111111";
const GUILD = "222222222222222222";
const CHANNEL = "333333333333333333";
const THREAD = "444444444444444444";
const OTHER = "555555555555555555";
const STATUS = "666666666666666666";

let db: Database;
let tasks: TaskStore;
let posts: { platform: string; chat: string; text: string; attachments: boolean }[];
let unreadable: Set<string>;
let failPosts: number;
let messages: Record<string, { id: string; content: string; author: { id: string } }[]>;
let evidence: { tree: string; files: { name: string; data: Buffer }[] } | undefined;
let refs: string[] = [];
let postedTrees: (string | undefined)[] = [];
let threads: RequestThreads;
let readAll: boolean;
let threadsDown: boolean;

const fetcher: Fetch = (url) => {
  const path = url.replace("https://discord.com/api/v10", "");
  let body: unknown;
  if (path === "/users/@me") body = { id: BOT };
  else if (path === `/channels/${STATUS}`) body = { guild_id: GUILD };
  else if (path === `/guilds/${GUILD}/threads/active`) {
    body = threadsDown
      ? undefined
      : {
          threads: [
            { id: THREAD, parent_id: CHANNEL },
            { id: OTHER, parent_id: "999999999999999999" },
          ],
        };
  } else if (path.startsWith("/channels/")) {
    const id = path.split("/")[2] ?? "";
    const after = /after=(\d+)/.exec(path)?.[1];
    body = unreadable.has(id)
      ? undefined
      : (messages[id] ?? []).filter(
          (message) => after === undefined || BigInt(message.id) > BigInt(after),
        );
  }
  return Promise.resolve({
    ok: body !== undefined,
    status: 200,
    json: () => Promise.resolve(body),
  });
};

beforeEach(() => {
  db = openStore(":memory:");
  tasks = new TaskStore(db);
  posts = [];
  unreadable = new Set();
  failPosts = 0;
  messages = {};
  evidence = undefined;
  refs = [];
  postedTrees = [];
  readAll = false;
  threadsDown = false;
  threads = new RequestThreads({
    db,
    tasks,
    messaging: {
      // Discord has no request channel: requests are mentions in the channels the bot reads.
      credentials: (platform) =>
        platform === "discord"
          ? {
              token: "token",
              request: undefined,
              status: STATUS,
              reads: readAll ? [] : [CHANNEL],
              readAll,
            }
          : undefined,
      sendTo: (platform, chat, text, attachments) => {
        if (failPosts > 0) {
          failPosts -= 1;
          return Promise.reject(new Error("Discord is down"));
        }
        posts.push({ platform, chat, text, attachments: attachments === true });
        return Promise.resolve();
      },
    },
    github: {
      evidence: (_repo, ref, posted) => {
        refs.push(ref);
        postedTrees.push(posted);
        return Promise.resolve(
          evidence !== undefined && evidence.tree === posted ? "unchanged" : evidence,
        );
      },
    },
    install: "0123abcd-ffff-4fff-8fff-ffffffffffff",
    dashboardUrl: () => "http://host:7700/",
    fetcher,
  });
});

afterEach(() => {
  db.close();
});

/** An issue Hephaestus tracks, and its task. */
function task(number = 7): number {
  db.prepare(
    `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
     VALUES ('octo/app', ?, 't', 'x', 'factory', 'communicator', 'admitted', 'x', 'x')`,
  ).run(number);
  return tasks.create({ repo: "octo/app", issueNumber: number, title: "Add a flag" }).id;
}

describe("RequestThreads", () => {
  it("follows a thread by the bot's tracking line, and posts each milestone there", async () => {
    const id = task();
    await threads.progress();
    messages[THREAD] = [
      { id: "1", content: "Could you add a flag?", author: { id: "777777777777777777" } },
      {
        id: "2",
        content: `Filed https://github.com/octo/app/issues/7\n${trackingLine("octo/app", 7)}`,
        author: { id: BOT },
      },
    ];
    await threads.link();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Merging", "approved at abc");
    tasks.transition(id, "Validating", "merged PR #5 as def");
    tasks.transition(id, "Done", "checks passed on def");
    await threads.progress();

    expect(posts.map((post) => post.chat)).toEqual(Array<string>(6).fill(THREAD));
    expect(posts.some((post) => post.attachments)).toBe(false);
    expect(posts.map((post) => post.text)).toEqual([
      "Following octo/app#7: it is admitted and waiting to start. Progress shows up here.",
      "Work started.",
      "PR opened, now in review: https://github.com/octo/app/pull/5",
      "The review approved it.",
      "Merged. Checks are running on the default branch.",
      "Done: checks passed on the default branch.",
    ]);
    // Nothing is posted twice.
    await threads.progress();
    expect(posts).toHaveLength(6);
  });

  it("does not say checks passed when none ran on the merge commit", async () => {
    const id = task();
    await threads.progress();
    messages[THREAD] = [{ id: "1", content: trackingLine("octo/app", 7), author: { id: BOT } }];
    await threads.link();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Merging", "approved at abc");
    tasks.transition(id, "Validating", "merged PR #5 as def");
    tasks.transition(id, "Done", "no checks ran on def");
    await threads.progress();

    expect(posts.at(-1)?.text).toBe("Done: no checks ran on the default branch.");
  });

  it("says a queued task waits for a free slot when it starts following it", async () => {
    const id = task();
    tasks.transition(id, "Queued", "the lead queued the work");
    await threads.progress();
    messages[THREAD] = [
      {
        id: "2",
        content: `Filed https://github.com/octo/app/issues/7\n${trackingLine("octo/app", 7)}`,
        author: { id: BOT },
      },
    ];
    await threads.link();
    await threads.progress();

    expect(posts.map((post) => post.text)).toEqual([
      "Following octo/app#7: it is queued and starts when a thread slot is free. Progress shows up here.",
    ]);
  });

  it("ignores a tracking line from anyone but the bot, and threads outside the channels the bot reads", async () => {
    task();
    messages[THREAD] = [
      { id: "1", content: trackingLine("octo/app", 7), author: { id: "777777777777777777" } },
    ];
    messages[OTHER] = [{ id: "2", content: trackingLine("octo/app", 7), author: { id: BOT } }];
    await threads.link();
    await threads.progress();
    expect(posts).toEqual([]);
  });

  it("follows a thread in any channel when the bot reads every channel", async () => {
    task();
    readAll = true;
    messages[OTHER] = [{ id: "2", content: trackingLine("octo/app", 7), author: { id: BOT } }];
    await threads.link();
    expect(posts.map((post) => post.chat)).toEqual([OTHER]);
  });

  it("attaches the engineer's evidence once when the PR opens", async () => {
    const id = task();
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    evidence = {
      tree: "t1",
      files: [{ name: "../screen shot.png", data: Buffer.from("png") }],
    };
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    await threads.progress();
    // Scoped to this install, so a reinstall's task 1 never reads the last install's evidence.
    expect(refs).toContain("hephaestus/evidence/0123abcd-task-1");
    const attached = posts.filter((post) => post.text.startsWith("Evidence:"));
    expect(attached).toHaveLength(1);
    expect(attached[0]?.attachments).toBe(true);
    expect(attached[0]?.text).toMatch(
      /^Evidence: __screen_shot\.png\nMEDIA:\/.+\/__screen_shot\.png$/,
    );

    tasks.transition(id, "Implementing", "the reviewer asked for changes");
    tasks.transition(id, "Reviewing", "PR #5 at abd");
    await threads.progress();
    expect(posts.filter((post) => post.text.startsWith("Evidence:"))).toHaveLength(1);
    // The later milestone names the tree already posted, so GitHub can skip reading its files.
    expect(postedTrees).toEqual([undefined, "t1"]);
  });

  it("names no posted tree again until an attachment of it posts", async () => {
    const id = task();
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    evidence = { tree: "t1", files: [{ name: "screen.png", data: Buffer.from("png") }] };
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    // The thread cannot be reached, so neither the milestones nor the attachment post.
    posts = [];
    failPosts = 10;
    await threads.progress();
    expect(posts).toEqual([]);
    failPosts = 0;

    tasks.transition(id, "Implementing", "the reviewer asked for changes");
    tasks.transition(id, "Reviewing", "PR #5 at abd");
    await threads.progress();
    expect(postedTrees).toEqual([undefined, undefined]);
    expect(posts.filter((post) => post.text.startsWith("Evidence:"))).toHaveLength(1);
  });
});

describe("RequestThreads, reading Discord threads", () => {
  it("saves each thread's newest message under its own key, and the first thread to name an issue keeps it", async () => {
    task(7);
    task(8);
    await threads.progress();
    readAll = true;
    messages[THREAD] = [
      {
        id: "20",
        content: `${trackingLine("octo/app", 8)}\n${trackingLine("octo/app", 7)}`,
        author: { id: BOT },
      },
      { id: "21", content: "thanks", author: { id: "777777777777777777" } },
    ];
    messages[OTHER] = [{ id: "30", content: trackingLine("octo/app", 7), author: { id: BOT } }];
    await threads.link();

    expect(posts.map((post) => post.text.split(":")[0])).toEqual([
      "Following octo/app#8",
      "Following octo/app#7",
    ]);
    expect(db.prepare("SELECT number, chat FROM chat_threads ORDER BY number").all()).toEqual([
      { number: 7, chat: THREAD },
      { number: 8, chat: THREAD },
    ]);
    expect(getMeta(db, `thread_seen_${THREAD}`)).toBe("21");
    expect(getMeta(db, `thread_seen_${OTHER}`)).toBe("30");
  });

  it("finds threads and posts progress in one pass, and posts progress when finding threads fails", async () => {
    const id = task();
    await threads.progress();
    messages[THREAD] = [{ id: "2", content: trackingLine("octo/app", 7), author: { id: BOT } }];
    await threads.tick();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    threadsDown = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await threads.tick();

    expect(posts.map((post) => post.text)).toEqual([
      "Following octo/app#7: it is admitted and waiting to start. Progress shows up here.",
      "Work started.",
    ]);
    expect(error).toHaveBeenCalledWith("Finding request threads failed", expect.any(Error));
    error.mockRestore();
  });
});

describe("RequestThreads, under bad input", () => {
  it("follows every issue a request files, including one filed later", async () => {
    task(7);
    task(8);
    task(9);
    await threads.progress();
    messages[THREAD] = [
      {
        id: "10",
        content: `Filed two issues.\n**${trackingLine("octo/app", 7)}**\n\`${trackingLine("octo/app", 8)}\``,
        author: { id: BOT },
      },
    ];
    await threads.link();
    messages[THREAD].push({ id: "11", content: trackingLine("octo/app", 9), author: { id: BOT } });
    await threads.link();
    const rows = db.prepare("SELECT number FROM chat_threads ORDER BY number").all();
    expect(rows).toEqual([{ number: 7 }, { number: 8 }, { number: 9 }]);
  });

  it("ignores a tracking reference inside a sentence and an issue Hephaestus does not track", async () => {
    task(7);
    messages[THREAD] = [
      { id: "1", content: "I am not Tracking octo/app#7 here", author: { id: BOT } },
      { id: "2", content: trackingLine("other/repo", 99), author: { id: BOT } },
    ];
    await threads.link();
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_threads").get()).toEqual({ n: 0 });
  });

  it("reads a retried task's evidence under its task ref, not its branch name", async () => {
    const id = task();
    tasks.update(id, { branch: "factory/task-1-retry-9" });
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    await threads.progress();

    expect(refs).toContain("hephaestus/evidence/0123abcd-task-1");
    expect(refs).not.toContain("hephaestus/evidence/task-1");
  });

  it("keeps posting milestones when evidence cannot be written, and goes past an unreadable thread", async () => {
    const id = task();
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    // A name too long for the file system, as far as the folder is concerned, is cut short.
    evidence = { tree: "t1", files: [{ name: "x".repeat(400), data: Buffer.from("a") }] };
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Merging", "approved at abc");
    await threads.progress();
    await threads.progress();
    const texts = posts.map((post) => post.text.split("\n")[0]);
    expect(texts.filter((text) => text?.startsWith("PR opened"))).toHaveLength(1);
    expect(texts).toContain("The review approved it.");

    unreadable.add(THREAD);
    await expect(threads.link()).resolves.toBeUndefined();
  });

  it("posts the PR link when a policy needs no review", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = store.create({ repo: "octo/app", issueNumber: 7, title: "x" }).id;
    const merging = store.update(id, { prNumber: 5 });
    expect(
      milestone(
        {
          id: 1,
          taskId: id,
          at: "",
          kind: "stage:Merging",
          detail: "PR #5 at abc; the policy needs no review",
        },
        merging,
        "",
      ),
    ).toBe("PR opened; it merges once its checks pass: https://github.com/octo/app/pull/5");
  });
});

describe("milestone", () => {
  it("says the engineer is updating a PR that conflicts with its base", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = store.create({ repo: "octo/app", issueNumber: 7, title: "x" }).id;
    expect(
      milestone(
        { id: 1, taskId: id, at: "", kind: "stage:Implementing", detail: MERGE_CONFLICT_DETAIL },
        store.get(id),
        "",
      ),
    ).toBe("The PR conflicts with changes merged since it opened. The engineer is updating it.");
  });

  it("tells the owner when a task needs them, with a link, and skips lead escalations", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = store.create({ repo: "octo/app", issueNumber: 7, title: "x" }).id;
    const escalated = store.transition(id, "Escalated", "to the owner: approve the merge", {
      escalatedTo: "owner",
      reason: "the PR touches .github/workflows/ci.yml",
    });
    expect(
      milestone(
        {
          id: 1,
          taskId: id,
          at: "",
          kind: "stage:Escalated",
          detail: "to the owner: the PR touches .github/workflows/ci.yml",
        },
        escalated,
        "http://host:7700/",
      ),
    ).toBe(
      `This needs you: the PR touches .github/workflows/ci.yml.\nhttp://host:7700/work/${String(id)}`,
    );
    expect(
      milestone(
        { id: 2, taskId: id, at: "", kind: "stage:Escalated", detail: "to the lead: blocked" },
        escalated,
        "http://host:7700/",
      ),
    ).toBeUndefined();
    // The lead passing the task on to the owner reaches the thread too.
    expect(
      milestone(
        { id: 3, taskId: id, at: "", kind: "escalated:owner", detail: "CI is red!\n" },
        escalated,
        "http://host:7700/",
      ),
    ).toBe(`This needs you: CI is red.\nhttp://host:7700/work/${String(id)}`);
  });
});

describe("milestone, parking", () => {
  it("says when a parked task comes back, and that work goes on after the owner's answer", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = store.create({ repo: "octo/app", issueNumber: 7, title: "x" }).id;
    const task = store.get(id);
    expect(
      milestone(
        {
          id: 1,
          taskId: id,
          at: "",
          kind: "stage:Parked",
          detail: "parked until 2026-11-26 12:00 UTC: asking: the team",
        },
        task,
        "",
      ),
    ).toBe("Set aside. It comes back to you at 2026-11-26 12:00 UTC.");
    expect(
      milestone(
        { id: 2, taskId: id, at: "", kind: "stage:Implementing", detail: UNPARKED_DETAIL },
        task,
        "",
      ),
    ).toBe("Work goes on with your answer.");
  });
});

describe("RequestThreads, linked late", () => {
  it("does not repeat in a milestone what the catch-up already said, and attaches waiting evidence", async () => {
    const id = task();
    await threads.progress();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    evidence = { tree: "t1", files: [{ name: "screen.png", data: Buffer.from("png") }] };
    // The thread links before the next progress pass has seen those events.
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    await threads.progress();
    expect(posts.map((post) => post.text.split("\n")[0])).toEqual([
      "Following octo/app#7: PR #5 is in review. Progress shows up here.",
      "Evidence: screen.png",
    ]);
    tasks.transition(id, "Merging", "approved at abc");
    await threads.progress();
    expect(posts.at(-1)?.text).toBe("The review approved it.");
  });

  it("posts every step of the window when the catch-up itself was not sent", async () => {
    const id = task();
    await threads.progress();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    failPosts = 1;
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    await threads.progress();
    expect(posts.map((post) => post.text)).toEqual(["Work started."]);
  });

  it("gives the reason and link of a task that needs the owner, and no evidence for one sent back", async () => {
    const id = task();
    await threads.progress();
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    evidence = { tree: "t1", files: [{ name: "screen.png", data: Buffer.from("png") }] };
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    expect(posts.map((post) => post.text)).toEqual([
      "Following octo/app#7: the engineer is working on it. Progress shows up here.",
    ]);

    task(8);
    const other = tasks.list().find((item) => item.issueNumber === 8)?.id ?? 0;
    tasks.transition(other, "Escalated", "to the owner: pick", {
      escalatedTo: "owner",
      reason: "pick a database.",
    });
    await threads.follow("octo/app", 8, { platform: "discord", chat: OTHER });
    expect(posts.at(-1)?.text).toBe(
      `Following octo/app#8: it needs you: pick a database. http://host:7700/work/${String(other)} Progress shows up here.`,
    );
  });
});

describe("RequestThreads, catch-up text", () => {
  it("gives a stopped task's and a lead escalation's reason, a revert's PR, and keeps a long reason short", async () => {
    const texts: string[] = [];
    for (const [number, setup] of [
      [
        21,
        (id: number) => tasks.transition(id, "Abandoned", "x", { reason: "Is this still wanted?" }),
      ],
      [
        22,
        (id: number) =>
          tasks.transition(id, "Escalated", "to the lead: x", {
            escalatedTo: "lead",
            reason: "blocked on a key.",
          }),
      ],
      [
        23,
        (id: number) =>
          tasks.transition(id, "Escalated", "to the owner: x", {
            escalatedTo: "owner",
            reason: "y".repeat(400),
          }),
      ],
    ] as const) {
      setup(task(number));
      await threads.follow("octo/app", number, { platform: "discord", chat: THREAD });
      texts.push(posts.at(-1)?.text ?? "");
    }
    expect(texts[0]).toBe(
      "Following octo/app#21: it was stopped: Is this still wanted. Progress shows up here.",
    );
    expect(texts[1]).toBe(
      "Following octo/app#22: it is waiting for a decision: blocked on a key. Progress shows up here.",
    );
    expect(texts[2]).toMatch(
      /^Following octo\/app#23: it needs you: y{300} \(cut short; the task page has it all\)\. http:\/\/host:7700\/work\/\d+ Progress/,
    );

    const parked = task(25);
    tasks.transition(parked, "Escalated", "to the owner: x", {
      escalatedTo: "owner",
      reason: "Which format?",
    });
    tasks.transition(parked, "Parked", "parked", { deferUntil: "2026-11-26T12:00:00.000Z" });
    await threads.follow("octo/app", 25, { platform: "discord", chat: THREAD });
    expect(posts.at(-1)?.text).toBe(
      "Following octo/app#25: it is set aside until 2026-11-26 12:00 UTC, when it comes back to you: Which format. Progress shows up here.",
    );

    const reverting = task(24);
    tasks.update(reverting, { revertPr: 12 });
    db.prepare("UPDATE tasks SET stage = 'Reverting' WHERE id = ?").run(reverting);
    await threads.follow("octo/app", 24, { platform: "discord", chat: THREAD });
    expect(posts.at(-1)?.text).toContain("being reverted with PR #12.");
  });
});

describe("RequestThreads, an updated PR", () => {
  it("says a PR back in review is updated or the same, a new PR is opened, and links each event's own PR", async () => {
    const id = task();
    const other = task(8);
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    // Another task's PR #5 does not count for this one.
    tasks.transition(other, "Queued", "the lead queued the work");
    tasks.transition(other, "Implementing", "work started");
    tasks.transition(other, "Reviewing", "PR #5 at aaa");
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 55 });
    tasks.transition(id, "Reviewing", "PR #55 at abc");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Implementing", "the lead restarted the work");
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Implementing", "the reviewer asked for changes");
    tasks.transition(id, "Reviewing", "PR #5 at abd");
    tasks.transition(id, "Implementing", "the lead restarted the work");
    tasks.transition(id, "Reviewing", "PR #5 at abd");
    tasks.transition(id, "Implementing", MERGE_CONFLICT_DETAIL);
    tasks.transition(id, "Merging", "PR #5 at abe; the policy needs no review");
    tasks.transition(id, "Implementing", MERGE_CONFLICT_DETAIL);
    tasks.transition(id, "Merging", "PR #5 at abf; the policy needs no review");
    tasks.transition(id, "Implementing", "the lead restarted the work");
    tasks.transition(id, "Merging", "PR #5 at abf; the policy needs no review");
    await threads.progress();
    expect(
      posts.map((post) => post.text).filter((text) => /review|merges once/.test(text)),
    ).toEqual([
      "PR opened, now in review: https://github.com/octo/app/pull/55",
      "PR opened, now in review: https://github.com/octo/app/pull/5",
      "The review asked for changes. The engineer is on them.",
      "The PR is updated and back in review: https://github.com/octo/app/pull/5",
      "The PR is back in review: https://github.com/octo/app/pull/5",
      "The PR is updated; it merges once its checks pass: https://github.com/octo/app/pull/5",
      "The PR is updated; it merges once its checks pass: https://github.com/octo/app/pull/5",
      "The PR merges once its checks pass: https://github.com/octo/app/pull/5",
    ]);
  });

  it("posts a revert once, linking the revert PR its event names", async () => {
    const id = task();
    await threads.progress();
    await threads.follow("octo/app", 7, { platform: "discord", chat: THREAD });
    db.prepare("UPDATE tasks SET stage = 'Validating', revert_pr = 20 WHERE id = ?").run(id);
    tasks.transition(id, "Reverting", "checks failed on m1 (ci); opened revert PR #12");
    tasks.transition(id, "Escalated", "to the owner: approve the revert merge", {
      escalatedTo: "owner",
      reason: "approve the revert merge",
    });
    tasks.transition(id, "Reverting", "the owner approved the merge", {
      reason: null,
      escalatedTo: null,
    });
    tasks.transition(id, "Escalated", "to the owner: the revert has not merged after an hour", {
      escalatedTo: "owner",
    });
    tasks.transition(id, "Reverting", "revert PR #12 merged on GitHub");
    // The task's reason by the time the pass runs is a later one; the escalation keeps its own.
    tasks.update(id, { reason: "yes, carry on" });
    await threads.progress();
    const texts = posts.map((post) => post.text);
    expect(texts.filter((text) => text.includes("being reverted"))).toEqual([
      "Checks failed on the default branch after the merge, so it is being reverted with https://github.com/octo/app/pull/12.",
    ]);
    expect(texts.find((text) => text.startsWith("This needs you"))).toMatch(
      /^This needs you: approve the revert merge\./,
    );
  });
});

describe("RequestThreads on Slack", () => {
  const SLACK_BOT = "U0BOT00001";
  const SLACK_CHANNEL = "C0123ABCDEF";
  const ROOT = "1712345678.000100";
  let slackMessages: Record<string, { ts: string; text: string; user: string }[]>;
  type Root = { ts: string; thread_ts?: string; reply_count?: number; latest_reply?: string };
  let roots: Root[];
  /** Top-level messages of channels other than SLACK_CHANNEL. */
  let channelRoots: Record<string, Root[]>;
  /** The channels the bot is in, for a bot that reads them all. */
  let member: string[];
  let calls: string[];
  let slackFails: boolean;
  /** The reactions on each message, by `channel:ts`, as Slack would hold them. */
  let reactions: Record<string, string[]>;
  /** The error Slack answers a reaction call with, by emoji name. */
  let refuse: Record<string, string>;
  let slackCredentials: {
    token: string;
    request: string | undefined;
    status: string | undefined;
    reads: string[];
    readAll: boolean;
  };

  const slackFetcher: Fetch = (url, init) => {
    calls.push(url);
    const parsed = new URL(url);
    const method = parsed.pathname.replace("/api/", "");
    let body: unknown = { ok: false, error: "unknown_method" };
    if (init.headers.Authorization !== "Bearer xoxb-token")
      body = { ok: false, error: "invalid_auth" };
    else if (slackFails) body = { ok: false, error: "ratelimited" };
    else if (method === "auth.test") body = { ok: true, user_id: SLACK_BOT };
    else if (method === "reactions.add" || method === "reactions.remove") {
      const form = new URLSearchParams(init.body);
      const name = form.get("name") ?? "";
      const message = `${form.get("channel") ?? ""}:${form.get("timestamp") ?? ""}`;
      const present = reactions[message] ?? [];
      if (init.method !== "POST") body = { ok: false, error: "invalid_arguments" };
      else if (refuse[name] !== undefined) body = { ok: false, error: refuse[name] };
      else if (method === "reactions.add") {
        body = present.includes(name) ? { ok: false, error: "already_reacted" } : { ok: true };
        reactions[message] = present.includes(name) ? present : [...present, name];
      } else {
        body = present.includes(name) ? { ok: true } : { ok: false, error: "no_reaction" };
        reactions[message] = present.filter((item) => item !== name);
      }
    } else if (method === "conversations.history") {
      const channel = parsed.searchParams.get("channel") ?? "";
      const messages = channel === SLACK_CHANNEL ? roots : channelRoots[channel];
      body =
        messages === undefined ? { ok: false, error: "not_in_channel" } : { ok: true, messages };
    } else if (method === "users.conversations") {
      body = {
        ok: true,
        types: parsed.searchParams.get("types"),
        channels: member.map((id) => ({ id })),
      };
    } else if (method === "conversations.replies") {
      const ts = parsed.searchParams.get("ts") ?? "";
      const oldest = parsed.searchParams.get("oldest");
      body = {
        ok: true,
        messages: (slackMessages[ts] ?? []).filter(
          (message) => oldest === null || Number(message.ts) > Number(oldest),
        ),
      };
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };

  beforeEach(() => {
    slackMessages = {};
    roots = [];
    channelRoots = {};
    member = [];
    calls = [];
    slackFails = false;
    reactions = {};
    refuse = {};
    slackCredentials = {
      token: "xoxb-token",
      request: SLACK_CHANNEL,
      status: undefined,
      reads: [],
      readAll: false,
    };
    threads = new RequestThreads({
      db,
      tasks,
      messaging: {
        credentials: (platform) => (platform === "slack" ? slackCredentials : undefined),
        sendTo: (platform, chat, text, attachments) => {
          posts.push({ platform, chat, text, attachments: attachments === true });
          return Promise.resolve();
        },
      },
      github: { evidence: () => Promise.resolve(evidence) },
      install: "0123abcd-ffff-4fff-8fff-ffffffffffff",
      dashboardUrl: () => "http://host:7700/",
      fetcher: slackFetcher,
    });
  });

  it("follows a request's Slack thread by the bot's tracking line, and posts each milestone there", async () => {
    const id = task();
    await threads.progress();
    roots = [
      { ts: ROOT, thread_ts: ROOT, reply_count: 2, latest_reply: "1712345680.000300" },
      // A message nobody answered has no thread to follow.
      { ts: "1712345690.000100" },
    ];
    slackMessages[ROOT] = [
      { ts: ROOT, text: "Could you add a flag?", user: "U0OWNER001" },
      { ts: "1712345679.000200", text: trackingLine("octo/app", 7), user: "U0OWNER001" },
      {
        ts: "1712345680.000300",
        text: `Filed https://github.com/octo/app/issues/7\n\`${trackingLine("octo/app", 7)}\``,
        user: SLACK_BOT,
      },
    ];
    await threads.link();
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    await threads.progress();

    const chat = `${SLACK_CHANNEL}:${ROOT}`;
    expect(posts).toEqual([
      {
        platform: "slack",
        chat,
        text: "Following octo/app#7: it is admitted and waiting to start. Progress shows up here.",
        attachments: false,
      },
      { platform: "slack", chat, text: "Work started.", attachments: false },
    ]);
    // The token goes only in the header, never in a URL.
    expect(calls.some((url) => url.includes("xoxb"))).toBe(false);
    expect(
      calls.some((url) => url.startsWith("https://slack.com/api/conversations.replies?")),
    ).toBe(true);
  });

  it("reads a thread again only when it has new replies, and follows an issue filed later", async () => {
    task(7);
    task(8);
    await threads.progress();
    roots = [{ ts: ROOT, thread_ts: ROOT, reply_count: 1, latest_reply: "1712345680.000300" }];
    slackMessages[ROOT] = [
      { ts: "1712345680.000300", text: trackingLine("octo/app", 7), user: SLACK_BOT },
    ];
    await threads.link();
    await threads.link();
    expect(calls.filter((url) => url.includes("conversations.replies"))).toHaveLength(1);

    slackMessages[ROOT].push({
      ts: "1712345699.000400",
      text: trackingLine("octo/app", 8),
      user: SLACK_BOT,
    });
    roots = [{ ts: ROOT, thread_ts: ROOT, reply_count: 2, latest_reply: "1712345699.000400" }];
    await threads.link();
    const rows = db
      .prepare("SELECT number, platform, chat FROM chat_threads ORDER BY number")
      .all();
    expect(rows).toEqual([
      { number: 7, platform: "slack", chat: `${SLACK_CHANNEL}:${ROOT}` },
      { number: 8, platform: "slack", chat: `${SLACK_CHANNEL}:${ROOT}` },
    ]);
  });

  it("follows a mention's thread in each channel the bot reads, with no request channel", async () => {
    task(7);
    task(8);
    await threads.progress();
    const OTHER = "C0456GHIJKL";
    const PRIVATE = "G0789MNOPQR";
    slackCredentials = {
      ...slackCredentials,
      request: undefined,
      status: SLACK_CHANNEL,
      reads: [OTHER, PRIVATE],
    };
    // The status channel is not read, so a thread there is not followed.
    roots = [{ ts: ROOT, thread_ts: ROOT, reply_count: 1, latest_reply: "1712345680.000300" }];
    channelRoots[OTHER] = [
      { ts: "1712345700.000100", thread_ts: "1712345700.000100", reply_count: 1 },
    ];
    channelRoots[PRIVATE] = [
      { ts: "1712345800.000100", thread_ts: "1712345800.000100", reply_count: 1 },
    ];
    slackMessages[ROOT] = [
      { ts: "1712345680.000300", text: trackingLine("octo/app", 9), user: SLACK_BOT },
    ];
    slackMessages["1712345700.000100"] = [
      { ts: "1712345701.000200", text: trackingLine("octo/app", 7), user: SLACK_BOT },
    ];
    slackMessages["1712345800.000100"] = [
      { ts: "1712345801.000200", text: trackingLine("octo/app", 8), user: SLACK_BOT },
    ];
    await threads.link();
    expect(
      db.prepare("SELECT number, platform, chat FROM chat_threads ORDER BY number").all(),
    ).toEqual([
      { number: 7, platform: "slack", chat: `${OTHER}:1712345700.000100` },
      { number: 8, platform: "slack", chat: `${PRIVATE}:1712345800.000100` },
    ]);
  });

  it("follows threads in every channel the bot is in when it reads them all", async () => {
    task(7);
    await threads.progress();
    const OTHER = "C0456GHIJKL";
    slackCredentials = { ...slackCredentials, request: undefined, readAll: true };
    member = [OTHER, "C0999GONEXX"];
    channelRoots[OTHER] = [
      { ts: "1712345700.000100", thread_ts: "1712345700.000100", reply_count: 1 },
    ];
    slackMessages["1712345700.000100"] = [
      { ts: "1712345701.000200", text: trackingLine("octo/app", 7), user: SLACK_BOT },
    ];
    // A channel that cannot be read does not stop the others, and fails the pass after them.
    await expect(threads.link()).rejects.toThrow(/not_in_channel/);
    expect(db.prepare("SELECT number, chat FROM chat_threads").all()).toEqual([
      { number: 7, chat: `${OTHER}:1712345700.000100` },
    ]);
    const list = calls.find((url) => url.includes("users.conversations"));
    expect(new URL(list ?? "").searchParams.get("types")).toBe("public_channel,private_channel");
  });

  it("reads only answered thread roots, and saves each thread's newest reply under its own key", async () => {
    task(7);
    task(8);
    await threads.progress();
    const UNANSWERED = "1712345690.000100";
    const BROADCAST = "1712345695.000100";
    roots = [
      { ts: ROOT, thread_ts: ROOT, reply_count: 1, latest_reply: "1712345680.000300" },
      { ts: UNANSWERED, thread_ts: UNANSWERED, reply_count: 0 },
      // A reply also sent to the channel shows in its history but is not a thread's root.
      { ts: BROADCAST, thread_ts: ROOT, reply_count: 1 },
    ];
    slackMessages[ROOT] = [
      { ts: "1712345680.000300", text: trackingLine("octo/app", 7), user: SLACK_BOT },
    ];
    slackMessages[UNANSWERED] = [
      { ts: UNANSWERED, text: trackingLine("octo/app", 8), user: SLACK_BOT },
    ];
    slackMessages[BROADCAST] = [
      { ts: BROADCAST, text: trackingLine("octo/app", 8), user: SLACK_BOT },
    ];
    await threads.link();

    const read = calls
      .filter((url) => url.includes("conversations.replies"))
      .map((url) => new URL(url).searchParams.get("ts"));
    expect(read).toEqual([ROOT]);
    expect(db.prepare("SELECT number FROM chat_threads").all()).toEqual([{ number: 7 }]);
    expect(getMeta(db, `slack_thread_seen_${SLACK_CHANNEL}_${ROOT}`)).toBe("1712345680.000300");
  });

  /** Follows issue 7 in the request channel's thread, with the task at its current stage. */
  async function followSeven(): Promise<void> {
    roots = [{ ts: ROOT, thread_ts: ROOT, reply_count: 1, latest_reply: "1712345680.000300" }];
    slackMessages[ROOT] = [
      { ts: "1712345680.000300", text: trackingLine("octo/app", 7), user: SLACK_BOT },
    ];
    await threads.link();
  }

  /** The reaction calls made so far, as `method name`. */
  function reactionCalls(): string[] {
    return calls
      .filter((url) => url.includes("/reactions."))
      .map((url) => new URL(url).pathname.replace("/api/", ""));
  }

  /** Moves the task from Admitted through its merge, to Validating. */
  function throughMerge(id: number): void {
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Merging", "approved at abc");
    tasks.transition(id, "Validating", "merged PR #5 as def");
  }

  it("shows the task's state as one status reaction on the request's first message", async () => {
    const id = task();
    await threads.progress();
    const message = `${SLACK_CHANNEL}:${ROOT}`;
    await followSeven();
    expect(reactions[message]).toEqual(["hourglass_flowing_sand"]);

    throughMerge(id);
    await threads.progress();
    // Every stage up to and after the merge keeps the reaction already there, with no call to Slack.
    expect(reactions[message]).toEqual(["hourglass_flowing_sand"]);
    expect(reactionCalls()).toEqual(["reactions.add"]);

    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    expect(reactions[message]).toEqual(["white_check_mark"]);
    expect(reactionCalls()).toEqual(["reactions.add", "reactions.remove", "reactions.add"]);
  });

  it("swaps the reaction once for a backlog of stage changes", async () => {
    const id = task();
    await threads.progress();
    await followSeven();
    // The emoji would change twice in this backlog, but the stage it ends on keeps the first one.
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    tasks.transition(id, "Escalated", "to the lead: stuck");
    tasks.transition(id, "Implementing", "the lead restarted the work");
    await threads.progress();
    expect(reactions[`${SLACK_CHANNEL}:${ROOT}`]).toEqual(["hourglass_flowing_sand"]);
    expect(reactionCalls()).toEqual(["reactions.add"]);

    tasks.update(id, { prNumber: 5 });
    tasks.transition(id, "Reviewing", "PR #5 at abc");
    tasks.transition(id, "Merging", "approved at abc");
    tasks.transition(id, "Validating", "merged PR #5 as def");
    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    expect(reactions[`${SLACK_CHANNEL}:${ROOT}`]).toEqual(["white_check_mark"]);
    expect(reactionCalls()).toEqual(["reactions.add", "reactions.remove", "reactions.add"]);
  });

  it("shows the hourglass for a task admitted after its thread is followed", async () => {
    db.prepare(
      `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
       VALUES ('octo/app', 7, 't', 'x', 'factory', 'communicator', 'awaiting-owner', 'x', 'x')`,
    ).run();
    await threads.progress();
    await followSeven();
    expect(reactionCalls()).toEqual([]);
    tasks.create({ repo: "octo/app", issueNumber: 7, title: "Add a flag" });
    await threads.progress();
    expect(reactions[`${SLACK_CHANNEL}:${ROOT}`]).toEqual(["hourglass_flowing_sand"]);
  });

  it("gives a thread linked mid-task the reaction for the task's current stage", async () => {
    const id = task();
    throughMerge(id);
    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    await followSeven();
    expect(reactions[`${SLACK_CHANNEL}:${ROOT}`]).toEqual(["white_check_mark"]);
    expect(reactionCalls()).toEqual(["reactions.add"]);
  });

  it("takes the status reaction off a task that stops", async () => {
    const id = task();
    await threads.progress();
    await followSeven();
    tasks.transition(id, "Abandoned", "not wanted");
    await threads.progress();
    expect(reactions[`${SLACK_CHANNEL}:${ROOT}`]).toEqual([]);
  });

  it("counts a reaction already there, or already gone, as done", async () => {
    const id = task();
    await threads.progress();
    const message = `${SLACK_CHANNEL}:${ROOT}`;
    // Someone else put the same emoji on the message first.
    reactions[message] = ["hourglass_flowing_sand"];
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await followSeven();
    // Someone took it off by hand.
    reactions[message] = [];
    throughMerge(id);
    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    expect(reactions[message]).toEqual(["white_check_mark"]);
    expect(reactionCalls()).toEqual(["reactions.add", "reactions.remove", "reactions.add"]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("logs a reaction Slack refuses with its reason, and still posts the progress", async () => {
    const id = task();
    await threads.progress();
    const message = `${SLACK_CHANNEL}:${ROOT}`;
    refuse["white_check_mark"] = "missing_scope";
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await followSeven();
    throughMerge(id);
    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    // The old reaction is gone, so the message never shows a stale state.
    expect(reactions[message]).toEqual([]);
    expect(String(errors.mock.calls[0]?.[0])).toMatch(/missing_scope/);
    expect(posts.at(-1)?.text).toBe("Done: checks passed on the default branch.");
    expect(tasks.get(id).stage).toBe("Done");
    const newest = db.prepare("SELECT MAX(id) AS id FROM task_events").get() as { id: number };
    expect(getMeta(db, "request_threads_event")).toBe(String(newest.id));
    errors.mockRestore();
  });

  it("adds no new reaction when the old one cannot come off", async () => {
    const id = task();
    await threads.progress();
    const message = `${SLACK_CHANNEL}:${ROOT}`;
    await followSeven();
    expect(reactions[message]).toEqual(["hourglass_flowing_sand"]);
    refuse["hourglass_flowing_sand"] = "ratelimited";
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    throughMerge(id);
    tasks.transition(id, "Done", "checks passed");
    await threads.progress();
    // Adding the check mark now would leave two status reactions on the message.
    expect(reactions[message]).toEqual(["hourglass_flowing_sand"]);
    expect(reactionCalls()).toEqual(["reactions.add", "reactions.remove"]);
    expect(String(errors.mock.calls[0]?.[0])).toMatch(/ratelimited/);
    errors.mockRestore();
  });

  it("fails the pass with Slack's error, and never says the token", async () => {
    slackFails = true;
    const failure = threads.link();
    await expect(failure).rejects.toThrow(/ratelimited/);
    await expect(failure).rejects.not.toThrow(/xoxb/);
  });
});
