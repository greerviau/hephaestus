import { describe, expect, it } from "vitest";
import type { Fetch } from "../../src/discord.js";
import {
  ChatSearch,
  MAX_SEARCHED_THREADS,
  SearchUnavailable,
  type SearchPlatform,
} from "../../src/factory/chat-search.js";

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
  const api = fake(answers);
  return {
    api,
    chat: new ChatSearch({ token: (platform) => tokens[platform], fetcher: api.fetcher }),
  };
}

const SLACK = "https://slack.com/api/";
const history = (cursor?: string) =>
  `${SLACK}conversations.history?channel=C0123ABCD${cursor === undefined ? "" : `&cursor=${cursor}`}&limit=200`;
const replies = (ts: string) =>
  `${SLACK}conversations.replies?channel=C0123ABCD&ts=${ts}&limit=200`;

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
    expect(result.note).toMatch(
      /Only the newest 1000 messages[^.]*of its newest 20 threads were searched/,
    );
  });

  it("refuses an ID that is not a Slack channel's, before asking Slack", async () => {
    const { chat, api } = search({});
    await expect(chat.search("slack", "../auth.test", "x")).rejects.toThrow(
      /is not a Slack channel ID/,
    );
    expect(api.calls).toEqual([]);
  });
});

const DISCORD = "https://discord.com/api/v10";
const message = (id: string, content: string, at: string, name = "ana") => ({
  id,
  content,
  timestamp: at,
  author: { id: "1", username: name },
});

describe("ChatSearch on Discord", () => {
  it("searches the channel a request thread is in and the channel's threads", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/300`]: {
        body: { id: "300", type: 11, guild_id: "9", parent_id: "200" },
      },
      [`${DISCORD}/channels/200/messages?limit=100`]: {
        body: [message("210", "Login is broken again", "2026-11-20T10:00:00.000Z")],
      },
      [`${DISCORD}/guilds/9/threads/active`]: {
        body: {
          threads: [
            { id: "300", parent_id: "200" },
            { id: "400", parent_id: "555" },
          ],
        },
      },
      [`${DISCORD}/channels/200/threads/archived/public?limit=50`]: {
        body: { threads: [{ id: "250", parent_id: "200" }] },
      },
      [`${DISCORD}/channels/300/messages?limit=100`]: {
        body: [message("301", "where was the login bug?", "2026-11-28T10:00:00.000Z", "bo")],
      },
      [`${DISCORD}/channels/250/messages?limit=100`]: {
        body: [message("251", "The login page 500s", "2026-11-21T10:00:00.000Z")],
      },
    });
    const result = await chat.search("discord", "300", "login");
    expect(result.matches).toEqual([
      {
        at: "2026-11-28 10:00 UTC",
        author: "bo",
        text: "where was the login bug?",
        thread: "300",
        link: "https://discord.com/channels/9/300/301",
      },
      {
        at: "2026-11-21 10:00 UTC",
        author: "ana",
        text: "The login page 500s",
        thread: "250",
        link: "https://discord.com/channels/9/250/251",
      },
      {
        at: "2026-11-20 10:00 UTC",
        author: "ana",
        text: "Login is broken again",
        link: "https://discord.com/channels/9/200/210",
      },
    ]);
    expect(result).toMatchObject({ searched_messages: 1, searched_threads: 2 });
  });

  it("searches the threads of a forum channel, which has no messages of its own", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/300`]: {
        body: { id: "300", type: 11, guild_id: "9", parent_id: "200" },
      },
      [`${DISCORD}/channels/200/messages?limit=100`]: {
        status: 400,
        body: { message: "Cannot execute action on this channel type", code: 50024 },
      },
      [`${DISCORD}/guilds/9/threads/active`]: { body: { threads: [] } },
      [`${DISCORD}/channels/200/threads/archived/public?limit=50`]: { body: { threads: [] } },
      [`${DISCORD}/channels/300/messages?limit=100`]: {
        body: [message("301", "The login page 500s", "2026-11-21T10:00:00.000Z")],
      },
    });
    const result = await chat.search("discord", "300", "login");
    expect(result.matches.map((match) => match.text)).toEqual(["The login page 500s"]);
    expect(result).toMatchObject({ searched_messages: 0, searched_threads: 1 });
  });

  it("names Read Message History when Discord gives no messages or refuses with Missing Permissions", async () => {
    const empty = search({
      [`${DISCORD}/channels/200`]: { body: { id: "200", type: 0 } },
      [`${DISCORD}/channels/200/messages?limit=100`]: { body: [] },
      [`${DISCORD}/channels/200/threads/archived/public?limit=50`]: { body: { threads: [] } },
    });
    await expect(empty.chat.search("discord", "200", "x")).rejects.toThrow(
      /Discord gave no messages[^.]*Read Message History permission/,
    );
    const refused = search({
      [`${DISCORD}/channels/200`]: { body: { id: "200", type: 0 } },
      [`${DISCORD}/channels/200/messages?limit=100`]: {
        status: 403,
        body: { message: "Missing Permissions", code: 50013 },
      },
    });
    const refusal = refused.chat.search("discord", "200", "x");
    await expect(refusal).rejects.toBeInstanceOf(SearchUnavailable);
    await expect(refusal).rejects.toThrow(/lacks the Read Message History permission/);
  });

  it("names View Channels when the bot cannot see the channel", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/200`]: {
        status: 403,
        body: { message: "Missing Access", code: 50001 },
      },
    });
    await expect(chat.search("discord", "200", "x")).rejects.toThrow(
      /cannot see this channel\. It needs the View Channels and Read Message History permissions/,
    );
  });

  it("names the Message Content intent when every person's message comes without text", async () => {
    const { chat } = search({
      [`${DISCORD}/channels/200`]: { body: { id: "200", type: 0 } },
      [`${DISCORD}/channels/200/messages?limit=100`]: {
        body: [message("201", "", "2026-11-20T10:00:00.000Z")],
      },
      [`${DISCORD}/channels/200/threads/archived/public?limit=50`]: { body: { threads: [] } },
    });
    await expect(chat.search("discord", "200", "x")).rejects.toThrow(/Message Content intent/);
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
    await expect(chat.search("discord", "200", "x")).rejects.toThrow(
      "Search is not available: no Discord bot is connected to the factory.",
    );
  });
});
