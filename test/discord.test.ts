import { describe, expect, it } from "vitest";
import { compareIds, DiscordApi, type Fetch } from "../src/discord.js";

function api(): { discord: DiscordApi; calls: string[] } {
  const calls: string[] = [];
  const fetcher: Fetch = (url) => {
    calls.push(url);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  };
  return { discord: new DiscordApi("token", fetcher), calls };
}

describe("DiscordApi.messages", () => {
  it("reads a channel's messages after, before, or from the newest", async () => {
    const { discord, calls } = api();
    await discord.messages("100000000000000001", { after: "100000000000000005" }, 50);
    await discord.messages("100000000000000001", { before: "100000000000000009" });
    await discord.messages("100000000000000001", {});
    expect(calls).toEqual([
      "https://discord.com/api/v10/channels/100000000000000001/messages?limit=50&after=100000000000000005",
      "https://discord.com/api/v10/channels/100000000000000001/messages?limit=100&before=100000000000000009",
      "https://discord.com/api/v10/channels/100000000000000001/messages?limit=100",
    ]);
  });
});

describe("compareIds", () => {
  it("orders IDs by their value, past the precision of a number, and gives equal IDs 0", () => {
    expect(compareIds("1000000000000000001", "1000000000000000000")).toBe(1);
    expect(compareIds("1000000000000000000", "1000000000000000001")).toBe(-1);
    expect(compareIds("999999999999999999", "1000000000000000000")).toBe(-1);
    expect(compareIds("1000000000000000001", "1000000000000000001")).toBe(0);
  });
});
