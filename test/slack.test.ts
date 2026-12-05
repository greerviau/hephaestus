import { describe, expect, it } from "vitest";
import type { Fetch } from "../src/discord.js";
import { SlackApi, tsMillis, tsOrder } from "../src/slack.js";

function api(bodies: Record<string, unknown>[]): { slack: SlackApi; calls: string[] } {
  const calls: string[] = [];
  const fetcher: Fetch = (url) => {
    calls.push(url);
    const body = bodies.shift() ?? { ok: true, messages: [] };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
  return { slack: new SlackApi("xoxb-token", fetcher), calls };
}

describe("SlackApi pages", () => {
  it("reads a channel's history from a cursor and gives the next cursor", async () => {
    const { slack, calls } = api([
      { ok: true, messages: [{ ts: "2.0" }], response_metadata: { next_cursor: "abc" } },
      { ok: true, messages: [{ ts: "1.0" }], response_metadata: { next_cursor: "" } },
    ]);
    expect(await slack.history("C0123ABCD", { limit: 100 })).toEqual({
      messages: [{ ts: "2.0" }],
      next: "abc",
    });
    expect(await slack.history("C0123ABCD", { cursor: "abc" })).toEqual({
      messages: [{ ts: "1.0" }],
    });
    expect(calls).toEqual([
      "https://slack.com/api/conversations.history?channel=C0123ABCD&limit=100",
      "https://slack.com/api/conversations.history?channel=C0123ABCD&cursor=abc&limit=200",
    ]);
  });

  it("reads a thread's replies from a cursor or after a timestamp", async () => {
    const { slack, calls } = api([
      { ok: true, messages: [{ ts: "1.5" }], response_metadata: { next_cursor: "p2" } },
      { ok: true, messages: [{ ts: "1.7" }] },
    ]);
    expect(await slack.replies("C0123ABCD", "1.0", { cursor: "p1" })).toEqual({
      messages: [{ ts: "1.5" }],
      next: "p2",
    });
    expect(await slack.replies("C0123ABCD", "1.0", { oldest: "1.6" })).toEqual({
      messages: [{ ts: "1.7" }],
    });
    expect(calls).toEqual([
      "https://slack.com/api/conversations.replies?channel=C0123ABCD&ts=1.0&cursor=p1&limit=200",
      "https://slack.com/api/conversations.replies?channel=C0123ABCD&ts=1.0&oldest=1.6&limit=200",
    ]);
  });
});

describe("Slack timestamps", () => {
  it("orders timestamps by their microseconds, however many digits they are written with", () => {
    expect(tsOrder("1700000000.5")).toBe(tsOrder("1700000000.500000"));
    expect(tsOrder("1700000000.000010") > tsOrder("1700000000.000009")).toBe(true);
    expect(tsOrder("1700000001") > tsOrder("1700000000.999999")).toBe(true);
  });

  it("gives a timestamp's milliseconds with their fraction, so it keeps the timestamp's order", () => {
    expect(tsMillis("1700000000.123456")).toBe(1700000000123.456);
    expect(tsMillis("1700000000.123999")).toBeGreaterThan(tsMillis("1700000000.123001"));
    expect(tsMillis("1700000000")).toBe(1700000000000);
  });
});
