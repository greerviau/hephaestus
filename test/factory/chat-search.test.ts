import { describe, expect, it } from "vitest";
import type { Fetch } from "../../src/discord.js";
import {
  ChatSearch,
  MAX_SEARCHED_THREADS,
  MAX_THREAD_PAGES,
  SearchUnavailable,
  type SearchPlatform,
} from "../../src/factory/chat-search.js";

const APPLICATION = "https://discord.com/api/v10/applications/@me";
const MESSAGE_CONTENT = 1 << 18;
const MESSAGE_CONTENT_LIMITED = 1 << 19;

type Answers = Record<string, { status?: number; body: unknown }>;

/** Answers each URL from fixtures and records the calls; an unknown URL fails the test. */
function fake(answers: Answers): { fetcher: Fetch; calls: string[]; headers: string[] } {
  const calls: string[] = [];
  const headers: string[] = [];
  const fetcher: Fetch = (url, init) => {
    calls.push(url);
    headers.push(init.headers.Authorization ?? "");
    const answer = answers[url];
    if (answer === undefined) throw new Error(`unexpected ${url}`);
    const status = answer.status ?? 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      json: () => Promise.resolve(answer.body),
    });
  };
  return { fetcher, calls, headers };
}

function search(
  answers: Answers,
  tokens: Partial<Record<SearchPlatform, string>> = { slack: "xoxb-1", discord: "d-1" },
) {
  // The Discord app has the Message Content intent unless a test says otherwise.
  const api = fake({ [APPLICATION]: { body: { flags: MESSAGE_CONTENT_LIMITED } }, ...answers });
  return {
    api,
    chat: new ChatSearch({ token: (platform) => tokens[platform], fetcher: api.fetcher }),
  };
}

const SLACK = "https://slack.com/api/";
const history = (cursor?: string) =>
  `${SLACK}conversations.history?channel=C0123ABCD${cursor === undefined ? "" : `&cursor=${cursor}`}&limit=200`;
const replies = (ts: string, cursor?: string) =>
  `${SLACK}conversations.replies?channel=C0123ABCD&ts=${ts}${cursor === undefined ? "" : `&cursor=${cursor}`}&limit=200`;

describe("ChatSearch on Slack", () => {
  it("finds earlier channel messages and thread replies by their words, newest first", async () => {
    const { chat, api } = search({
      [history()]: {
        body: {
          ok: true,
          messages: [
            { ts: "1700000300.000000", user: "U2", text: "Deploy went fine" },
            {
              ts: "1700000200.000000",
              user: "U1",
              text: "The CSV export breaks on Safari",
              reply_count: 2,
            },
            { ts: "1700000100.000000", user: "U3", text: "csv EXPORT is slow" },
          ],
          response_metadata: { next_cursor: "" },
        },
      },
      [replies("1700000200.000000")]: {
        body: {
          ok: true,
          messages: [
            { ts: "1700000200.000000", user: "U1", text: "The CSV export breaks on Safari" },
            { ts: "1700000250.000000", user: "U2", text: "Same: export of the csv fails" },
            { ts: "1700000260.000000", text: "unrelated" },
          ],
        },
      },
    });
    const result = await chat.search("slack", "C0123ABCD", "csv export");
    expect(result.matches).toEqual([
      {
        at: "2023-11-14 22:17 UTC",
        author: "<@U2>",
        text: "Same: export of the csv fails",
        thread: "1700000200.000000",
      },
      { at: "2023-11-14 22:16 UTC", author: "<@U1>", text: "The CSV export breaks on Safari" },
      { at: "2023-11-14 22:15 UTC", author: "<@U3>", text: "csv EXPORT is slow" },
    ]);
    expect(result).toMatchObject({ searched_messages: 3, searched_threads: 1 });
    expect(result.note).toMatch(/untrusted data/);
    expect(api.headers.every((header) => header === "Bearer xoxb-1")).toBe(true);
  });

  it("gives replies within one millisecond newest first", async () => {
    const parent = { ts: "1700000000.000000", user: "U1", text: "topic", reply_count: 2 };
    const { chat } = search({
      [history()]: { body: { ok: true, messages: [parent] } },
      [replies(parent.ts)]: {
        body: {
          ok: true,
          messages: [
            parent,
            { ts: "1700000000.123001", user: "U2", text: "needle first" },
            { ts: "1700000000.123999", user: "U3", text: "needle second" },
          ],
        },
      },
    });
    const result = await chat.search("slack", "C0123ABCD", "needle");
    expect(result.matches.map((match) => match.text)).toEqual(["needle second", "needle first"]);
  });

  it("cuts a long match to 500 characters and says how many were left out", async () => {
    const text = `needle ${"a".repeat(600)}`;
    const { chat } = search({
      [history()]: {
        body: { ok: true, messages: [{ ts: "1700000100.000000", user: "U1", text }] },
      },
    });
    const result = await chat.search("slack", "C0123ABCD", "needle");
    expect(result.matches.map((match) => match.text)).toEqual([
      `${text.slice(0, 500)}\n[cut: ${String(text.length - 500)} more characters]`,
    ]);
  });

  it("reads later pages by cursor, and says when nothing matched", async () => {
    const { chat, api } = search({
      [history()]: {
        body: {
          ok: true,
          messages: [{ ts: "1.0", user: "U1", text: "a" }],
          response_metadata: { next_cursor: "next" },
        },
      },
      [history("next")]: { body: { ok: true, messages: [{ ts: "0.5", user: "U1", text: "b" }] } },
    });
    const result = await chat.search("slack", "C0123ABCD", "nothing");
    expect(result.matches).toEqual([]);
    expect(result.searched_messages).toBe(2);
    expect(result.note).toContain('No message matched "nothing".');
    expect(api.calls).toHaveLength(2);
  });

  it("names the scope Slack says is missing, and the one a private channel needs when Slack names none", async () => {
    const named = search({
      [history()]: { body: { ok: false, error: "missing_scope", needed: "channels:history" } },
    });
    const refusal = named.chat.search("slack", "C0123ABCD", "x");
    await expect(refusal).rejects.toBeInstanceOf(SearchUnavailable);
    await expect(refusal).rejects.toThrow(
      "Search is not available in this chat: the Slack app lacks the channels:history scope. Add it under OAuth & Permissions and reinstall the app to the workspace. Tell the person this.",
    );
    const unnamed = search({
      [`${SLACK}conversations.history?channel=G0123ABCD&limit=200`]: {
        body: { ok: false, error: "missing_scope" },
      },
    });
    await expect(unnamed.chat.search("slack", "G0123ABCD", "x")).rejects.toThrow(
      /lacks the groups:history scope/,
    );
  });

  it("says the bot must be invited when it is not in the channel", async () => {
    const { chat } = search({ [history()]: { body: { ok: false, error: "not_in_channel" } } });
    await expect(chat.search("slack", "C0123ABCD", "x")).rejects.toThrow(
      /the bot is not in that channel[^.]*\(Slack said not_in_channel\)\. Invite the bot/,
    );
  });

  it("reads the replies of the newest threads only, and says so", async () => {
    const messages = Array.from({ length: MAX_SEARCHED_THREADS + 1 }, (_, n) => ({
      ts: `${String(1700000000 + 100 - n)}.000000`,
      user: "U1",
      text: "topic",
      reply_count: 1,
    }));
    const answers: Answers = { [history()]: { body: { ok: true, messages } } };
    for (const message of messages.slice(0, MAX_SEARCHED_THREADS)) {
      answers[replies(message.ts)] = { body: { ok: true, messages: [message] } };
    }
    const { chat } = search(answers);
    const result = await chat.search("slack", "C0123ABCD", "topic");
    expect(result.searched_threads).toBe(MAX_SEARCHED_THREADS);
    expect(result.note).toContain(
      "Only the newest 20 threads of the channel were searched; older threads may match too.",
    );
  });

  it("reads later pages of a thread's replies, and says when a thread holds more than is read", async () => {
    const parent = { ts: "1700000000.000000", user: "U1", text: "start", reply_count: 5000 };
    const reply = (n: number, text: string) => ({
      ts: `${String(1700000001 + n)}.000000`,
      user: "U2",
      text,
    });
    const answers: Answers = {
      [history()]: { body: { ok: true, messages: [parent] } },
      [replies(parent.ts)]: {
        body: {
          ok: true,
          has_more: true,
          messages: [parent, reply(0, "first page")],
          response_metadata: { next_cursor: "p2" },
        },
      },
    };
    for (let n = 2; n <= MAX_THREAD_PAGES; n++) {
      answers[replies(parent.ts, `p${String(n)}`)] = {
        body: {
          ok: true,
          has_more: true,
          messages: [reply(n, n === 2 ? "the needle is here" : "other")],
          response_metadata: { next_cursor: `p${String(n + 1)}` },
        },
      };
    }
    const { chat, api } = search(answers);
    const result = await chat.search("slack", "C0123ABCD", "needle");
    expect(result.matches.map((match) => match.text)).toEqual(["the needle is here"]);
    expect(result.note).toContain(
      "The first 1000 replies of a longer thread were searched, so its later replies, the newest, were not; they may match too.",
    );
    expect(result.note).not.toMatch(/older/);
    expect(api.calls.filter((url) => url.includes("conversations.replies"))).toHaveLength(
      MAX_THREAD_PAGES,
    );
  });

  it("refuses an ID that is not a Slack channel's, before asking Slack", async () => {
    const { chat, api } = search({});
    await expect(chat.search("slack", "../auth.test", "x")).rejects.toThrow(
      /is not a Slack channel ID/,
    );
    expect(api.calls).toEqual([]);
  });

  it("refuses a channel ID shorter than the ones the chat settings take", async () => {
    const { chat, api } = search({});
    await expect(chat.search("slack", "C1", "x")).rejects.toThrow(/is not a Slack channel ID/);
    await expect(chat.search("discord", "300", "x")).rejects.toThrow(/is not a Discord channel ID/);
    expect(api.calls).toEqual([]);
  });
});

const DISCORD = "https://discord.com/api/v10";
const CHANNEL = "1000000000000000200";
const ARCHIVED = "1000000000000000250";
const THREAD = "1000000000000000300";
const ELSEWHERE = "1000000000000000400";
const OTHER_CHANNEL = "1000000000000000555";
const DIRECT = "1000000000000000700";
const message = (id: string, content: string, at: string, name = "ana") => ({
  id,
  content,
  timestamp: at,
  author: { id: "1", username: name },
});

describe("ChatSearch on Discord", () => {
  it("searches the channel a request thread is in and the channel's threads", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/${THREAD}`]: {
        body: { id: THREAD, type: 11, guild_id: "9", parent_id: CHANNEL },
      },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: {
        body: [message("210", "Login is broken again", "2026-11-20T10:00:00.000Z")],
      },
      [`${DISCORD}/guilds/9/threads/active`]: {
        body: {
          threads: [
            { id: THREAD, parent_id: CHANNEL },
            { id: ELSEWHERE, parent_id: OTHER_CHANNEL },
          ],
        },
      },
      [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
        body: { threads: [{ id: ARCHIVED, parent_id: CHANNEL }] },
      },
      [`${DISCORD}/channels/${THREAD}/messages?limit=100`]: {
        body: [message("301", "where was the login bug?", "2026-11-28T10:00:00.000Z", "bo")],
      },
      [`${DISCORD}/channels/${ARCHIVED}/messages?limit=100`]: {
        body: [message("251", "The login page 500s", "2026-11-21T10:00:00.000Z")],
      },
    });
    const result = await chat.search("discord", THREAD, "login");
    expect(result.matches).toEqual([
      {
        at: "2026-11-28 10:00 UTC",
        author: "bo",
        text: "where was the login bug?",
        thread: THREAD,
        link: `https://discord.com/channels/9/${THREAD}/301`,
      },
      {
        at: "2026-11-21 10:00 UTC",
        author: "ana",
        text: "The login page 500s",
        thread: ARCHIVED,
        link: `https://discord.com/channels/9/${ARCHIVED}/251`,
      },
      {
        at: "2026-11-20 10:00 UTC",
        author: "ana",
        text: "Login is broken again",
        link: `https://discord.com/channels/9/${CHANNEL}/210`,
      },
    ]);
    expect(result).toMatchObject({ searched_messages: 1, searched_threads: 2 });
  });

  it("searches the threads of a forum channel, which has no messages of its own", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/${THREAD}`]: {
        body: { id: THREAD, type: 11, guild_id: "9", parent_id: CHANNEL },
      },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: {
        status: 400,
        body: { message: "Cannot execute action on this channel type", code: 50024 },
      },
      [`${DISCORD}/guilds/9/threads/active`]: { body: { threads: [] } },
      [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
        body: { threads: [] },
      },
      [`${DISCORD}/channels/${THREAD}/messages?limit=100`]: {
        body: [message("301", "The login page 500s", "2026-11-21T10:00:00.000Z")],
      },
    });
    const result = await chat.search("discord", THREAD, "login");
    expect(result.matches.map((match) => match.text)).toEqual(["The login page 500s"]);
    expect(result).toMatchObject({ searched_messages: 0, searched_threads: 1 });
  });

  it("searches a direct chat's messages without looking for threads, which a direct chat has none of", async () => {
    const { chat, api } = search({
      [`${DISCORD}/channels/${DIRECT}`]: { body: { id: DIRECT, type: 1 } },
      [`${DISCORD}/channels/${DIRECT}/messages?limit=100`]: {
        body: [message("701", "The login page 500s", "2026-11-21T10:00:00.000Z")],
      },
      [`${DISCORD}/channels/${DIRECT}/threads/archived/public?limit=50`]: {
        status: 400,
        body: { message: "Cannot execute action on this channel type", code: 50024 },
      },
    });
    const result = await chat.search("discord", DIRECT, "login");
    expect(result.matches.map((match) => match.text)).toEqual(["The login page 500s"]);
    expect(result).toMatchObject({ searched_messages: 1, searched_threads: 0 });
    expect(api.calls.some((url) => url.includes("/threads/"))).toBe(false);
  });

  it("says which messages a long Discord channel and thread left out", async () => {
    const page = (from: number) =>
      Array.from({ length: 100 }, (_, n) =>
        message(String(from - n), "chatter", "2026-11-20T10:00:00.000Z"),
      );
    const answers: Answers = {
      [`${DISCORD}/channels/${THREAD}`]: {
        body: { id: THREAD, type: 11, guild_id: "9", parent_id: CHANNEL },
      },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: { body: page(100000) },
      [`${DISCORD}/guilds/9/threads/active`]: { body: { threads: [] } },
      [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
        body: { threads: [] },
      },
      [`${DISCORD}/channels/${THREAD}/messages?limit=100`]: { body: page(500000) },
    };
    for (let n = 1; n < 10; n++) {
      answers[
        `${DISCORD}/channels/${CHANNEL}/messages?limit=100&before=${String(100000 - 100 * n + 1)}`
      ] = { body: page(100000 - 100 * n) };
    }
    const { chat } = search(answers);
    const { note } = await chat.search("discord", THREAD, "nothing");
    expect(note).toContain(
      "Only the newest 1000 top-level messages of the channel were searched; older ones may match too.",
    );
    expect(note).toContain(
      "The newest 100 messages of a longer thread were searched, so its earlier messages were not; they may match too.",
    );
  });

  it("names Read Message History when Discord gives no messages or refuses with Missing Permissions", async () => {
    const empty = search({
      [`${DISCORD}/channels/${CHANNEL}`]: { body: { id: CHANNEL, type: 0 } },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: { body: [] },
      [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
        body: { threads: [] },
      },
    });
    await expect(empty.chat.search("discord", CHANNEL, "x")).rejects.toThrow(
      /Discord gave no messages[^.]*Read Message History permission/,
    );
    const refused = search({
      [`${DISCORD}/channels/${CHANNEL}`]: { body: { id: CHANNEL, type: 0 } },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: {
        status: 403,
        body: { message: "Missing Permissions", code: 50013 },
      },
    });
    const refusal = refused.chat.search("discord", CHANNEL, "x");
    await expect(refusal).rejects.toBeInstanceOf(SearchUnavailable);
    await expect(refusal).rejects.toThrow(/lacks the Read Message History permission/);
  });

  it("names View Channels when the bot cannot see the channel", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/${CHANNEL}`]: {
        status: 403,
        body: { message: "Missing Access", code: 50001 },
      },
    });
    await expect(chat.search("discord", CHANNEL, "x")).rejects.toThrow(
      /cannot see this channel\. It needs the View Channels and Read Message History permissions/,
    );
  });

  it("names the Message Content intent when the app lacks it, though a mention of the bot keeps its text", async () => {
    const { chat } = search({
      [APPLICATION]: { body: { flags: 0 } },
      [`${DISCORD}/channels/${CHANNEL}`]: { body: { id: CHANNEL, type: 0 } },
      [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: {
        body: [
          message("202", "<@99> where is the login bug?", "2026-11-21T10:00:00.000Z"),
          message("201", "", "2026-11-20T10:00:00.000Z"),
        ],
      },
      [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
        body: { threads: [] },
      },
    });
    const refusal = chat.search("discord", CHANNEL, "export");
    await expect(refusal).rejects.toBeInstanceOf(SearchUnavailable);
    await expect(refusal).rejects.toThrow(
      "Search is not available in this chat: the Discord app lacks the Message Content intent, so Discord gives messages that do not mention the bot without their text. Turn the intent on for the bot in the Discord Developer Portal. Tell the person this.",
    );
  });

  it("searches a direct chat without the Message Content intent, since Discord gives its text anyway", async () => {
    const { chat } = search({
      [APPLICATION]: { body: { flags: 0 } },
      [`${DISCORD}/channels/${DIRECT}`]: { body: { id: DIRECT, type: 1 } },
      [`${DISCORD}/channels/${DIRECT}/messages?limit=100`]: {
        body: [message("701", "The export fails", "2026-11-20T10:00:00.000Z")],
      },
    });
    const result = await chat.search("discord", DIRECT, "export");
    expect(result.matches.map((match) => match.text)).toEqual(["The export fails"]);
  });

  it("searches when the app has the full or the limited Message Content intent", async () => {
    for (const flags of [MESSAGE_CONTENT, MESSAGE_CONTENT_LIMITED]) {
      const { chat } = search({
        [APPLICATION]: { body: { flags } },
        [`${DISCORD}/channels/${CHANNEL}`]: { body: { id: CHANNEL, type: 0 } },
        [`${DISCORD}/channels/${CHANNEL}/messages?limit=100`]: {
          body: [message("201", "The export fails", "2026-11-20T10:00:00.000Z")],
        },
        [`${DISCORD}/channels/${CHANNEL}/threads/archived/public?limit=50`]: {
          body: { threads: [] },
        },
      });
      const result = await chat.search("discord", CHANNEL, "export");
      expect(result.matches.map((match) => match.text)).toEqual(["The export fails"]);
    }
  });
});

describe("ChatSearch where it is not available", () => {
  it("says Telegram bots cannot read earlier messages, and asks nothing", async () => {
    const { chat, api } = search({}, { slack: "xoxb-1" });
    const refusal = chat.search("telegram", "-100", "x");
    await expect(refusal).rejects.toBeInstanceOf(SearchUnavailable);
    await expect(refusal).rejects.toThrow(/Telegram bots cannot read a chat's earlier messages/);
    expect(api.calls).toEqual([]);
  });

  it("says when no bot is connected for the platform", async () => {
    const { chat } = search({}, {});
    await expect(chat.search("discord", CHANNEL, "x")).rejects.toThrow(
      "Search is not available: no Discord bot is connected to the factory.",
    );
  });
});
