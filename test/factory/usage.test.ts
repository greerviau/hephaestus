import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryConfig } from "../../src/config/document.js";
import {
  UsageMonitor,
  claudeReader,
  codexReader,
  type UsageReader,
  type UsageWindow,
} from "../../src/factory/usage.js";
import { sampleConfig } from "../config/fixtures.js";

const NOW = Date.parse("2026-11-25T12:00:00Z");

function window(
  kind: UsageWindow["kind"],
  usedPercent: number,
  resetsAt: string | null = "2026-11-25T15:00:00.000Z",
  name = kind === "five-hour" ? "5-hour" : "weekly",
): UsageWindow {
  return { kind, name, usedPercent, resetsAt };
}

function monitor(
  windows: Record<string, UsageWindow[] | Error>,
  configure: (config: FactoryConfig) => void = () => undefined,
): { usage: UsageMonitor; setClock: (ms: number) => void; config: FactoryConfig } {
  let clock = NOW;
  const config = sampleConfig();
  config.factory.accounts = {
    work: { provider: "claude", home: "/accounts/work", workers: ["w1"] },
    openai: { provider: "codex", home: "/accounts/openai", workers: ["env-1"] },
  };
  configure(config);
  const reader =
    (provider: string): UsageReader =>
    (home) => {
      const found = windows[`${provider}:${home}`];
      if (found === undefined || found instanceof Error) {
        return Promise.reject(found ?? new Error("not signed in"));
      }
      return Promise.resolve(found);
    };
  const usage = new UsageMonitor({
    config: () => config,
    readers: { claude: reader("claude"), codex: reader("codex") },
    workers: () => [
      { environmentId: "env-1", label: "w1" },
      { environmentId: "env-2", label: "w2" },
    ],
    now: () => new Date(clock),
  });
  return {
    usage,
    config,
    setClock: (ms) => {
      clock = ms;
    },
  };
}

describe("UsageMonitor", () => {
  it("holds an account below the 5-hour or weekly reserve, and only that account", async () => {
    // 61% used leaves 39%, under the 40% 5-hour reserve; 74% weekly leaves 26%, over 25%.
    const { usage } = monitor({
      "claude:/accounts/work": [window("five-hour", 61), window("weekly", 74)],
      "codex:/accounts/openai": [window("five-hour", 59), window("weekly", 74)],
    });
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBe(
      "Claude account work has used 61% of its 5-hour window, which leaves less than its 40% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
    expect(usage.holdBecause("env-1", "codex")).toBeUndefined();
  });

  it("holds nothing on a window left at exactly its reserve", async () => {
    const { usage } = monitor({
      "claude:/accounts/work": [window("five-hour", 60), window("weekly", 75)],
    });
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
  });

  it("holds an account below the weekly reserve, including a per-model weekly window", async () => {
    const { usage, config } = monitor({
      "claude:/accounts/work": [
        window("five-hour", 10),
        window("weekly", 50),
        window("weekly", 76, "2026-11-28T00:00:00.000Z", "weekly Opus"),
      ],
      "codex:/accounts/openai": [window("five-hour", 0), window("weekly", 76)],
    });
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toMatch(
      /^Claude account work has used 76% of its weekly Opus window, which leaves less than its 25% reserve, and it resets at 2026-11-28 00:00 UTC\.$/,
    );
    expect(usage.holdBecause("env-1", "codex")).toMatch(/^Codex account openai .*weekly window/);

    // The reserves are the owner's to set.
    config.factory.limits.reserveWeeklyPercent = 20;
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
  });

  it("holds nothing on an account whose usage is unknown or failed to read, or an unmapped instance", async () => {
    const { usage } = monitor({
      "claude:/accounts/work": new Error("Claude answered 401"),
    });
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-1", "codex")).toBeUndefined();
    expect(usage.usage()).toEqual([
      {
        name: "work",
        provider: "claude",
        read: { at: "2026-11-25T12:00:00.000Z", error: "Claude answered 401" },
      },
      {
        name: "openai",
        provider: "codex",
        read: { at: "2026-11-25T12:00:00.000Z", error: "not signed in" },
      },
    ]);
    // Worker w2 is signed into accounts the config maps to nothing.
    expect(usage.instances().filter((instance) => instance.account === undefined)).toEqual([
      { environmentId: "env-2", label: "w2", provider: "claude", account: undefined },
      { environmentId: "env-2", label: "w2", provider: "codex", account: undefined },
    ]);
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
  });

  it("releases the hold once the reset time passes, and keeps only the latest read", async () => {
    const reads: Record<string, UsageWindow[] | Error> = {
      "claude:/accounts/work": [window("five-hour", 90, "2026-11-25T13:00:00.000Z")],
    };
    const { usage, setClock } = monitor(reads);
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toMatch(/resets at 2026-11-25 13:00 UTC/);

    setClock(Date.parse("2026-11-25T13:00:00Z"));
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();

    // A new read replaces the old reset time, even one that holds no window.
    reads["claude:/accounts/work"] = [window("five-hour", 95, "2026-11-25T18:00:00.000Z")];
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toMatch(/95% .*resets at 2026-11-25 18:00 UTC/);
    reads["claude:/accounts/work"] = new Error("Claude answered 500");
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(usage.usage()[0]?.read).toEqual({
      at: "2026-11-25T13:00:00.000Z",
      error: "Claude answered 500",
    });
  });

  it("drops an account's read when the config points it at another sign-in", async () => {
    const { usage, config } = monitor({
      "claude:/accounts/work": [window("five-hour", 90)],
    });
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeDefined();
    config.factory.accounts.work = { provider: "claude", home: "/accounts/new", workers: ["w1"] };
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(usage.usage()[0]?.read).toBeUndefined();
  });
});

describe("claudeReader", () => {
  let home: string | undefined;
  afterEach(() => {
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
  });

  it("reads the 5-hour, weekly, and per-model weekly windows with the stored access token", async () => {
    home = mkdtempSync(join(tmpdir(), "hephaestus-claude-"));
    const credentials = JSON.stringify({
      claudeAiOauth: { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 1 },
    });
    writeFileSync(join(home, ".credentials.json"), credentials);
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchUsage = ((url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return Promise.resolve(
        Response.json({
          five_hour: { utilization: 37, resets_at: "2026-11-25T15:00:00+00:00" },
          seven_day: { utilization: 12.5, resets_at: "2026-11-30T09:00:00+00:00" },
          seven_day_opus: null,
          limits: [
            { kind: "session", utilization: 99 },
            {
              kind: "weekly_scoped",
              percent: 80,
              resets_at: "2026-11-30T09:00:00+00:00",
              scope: { model: { display_name: "Opus" } },
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    expect(await claudeReader(fetchUsage)(home)).toEqual([
      { kind: "five-hour", name: "5-hour", usedPercent: 37, resetsAt: "2026-11-25T15:00:00.000Z" },
      { kind: "weekly", name: "weekly", usedPercent: 12.5, resetsAt: "2026-11-30T09:00:00.000Z" },
      {
        kind: "weekly",
        name: "weekly Opus",
        usedPercent: 80,
        resetsAt: "2026-11-30T09:00:00.000Z",
      },
    ]);
    expect(calls).toEqual([
      {
        url: "https://api.anthropic.com/api/oauth/usage",
        headers: { authorization: "Bearer access-1", "anthropic-beta": "oauth-2025-04-20" },
      },
    ]);
  });

  it("fails the read on a per-model weekly row without its percent, instead of skipping it", async () => {
    home = mkdtempSync(join(tmpdir(), "hephaestus-claude-"));
    writeFileSync(
      join(home, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "access-1" } }),
    );
    const fetchUsage = (() =>
      Promise.resolve(
        Response.json({
          five_hour: { utilization: 10, resets_at: null },
          limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Opus" } } }],
        }),
      )) as unknown as typeof fetch;
    await expect(claudeReader(fetchUsage)(home)).rejects.toThrow(
      "Claude reported a per-model weekly limit without its percent used",
    );
  });

  it("fails on a 401 and leaves the credentials file as it was", async () => {
    home = mkdtempSync(join(tmpdir(), "hephaestus-claude-"));
    const credentials = JSON.stringify({ claudeAiOauth: { accessToken: "expired" } });
    writeFileSync(join(home, ".credentials.json"), credentials);
    const fetchUsage = (() =>
      Promise.resolve(new Response("", { status: 401 }))) as unknown as typeof fetch;
    await expect(claudeReader(fetchUsage)(home)).rejects.toThrow("Claude answered 401");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(home, ".credentials.json"), "utf8")).toBe(credentials);
  });
});

/** A stand-in for `codex app-server`: answers initialize, then account/rateLimits/read with `reply`. */
function fakeAppServer(reply: object): string[] {
  const script = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: { home: process.env.CODEX_HOME } }));
  if (m.method === "account/rateLimits/read") console.log(JSON.stringify({ id: m.id, ...${JSON.stringify(reply)} }));
});`;
  return [process.execPath, "-e", script];
}

describe("codexReader", () => {
  it("reads every metered limit's windows through the app server", async () => {
    const windows = await codexReader(
      fakeAppServer({
        result: {
          rateLimits: {},
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              limitName: null,
              primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1795600800 },
              secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1796000000 },
            },
            codex_bengalfox: {
              limitId: "codex_bengalfox",
              limitName: "GPT-6.2-Sol",
              primary: null,
              secondary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: null },
            },
          },
        },
      }),
    )("/accounts/openai");
    expect(windows).toEqual([
      { kind: "five-hour", name: "5-hour", usedPercent: 42, resetsAt: "2026-11-25T10:00:00.000Z" },
      { kind: "weekly", name: "weekly", usedPercent: 9, resetsAt: "2026-11-30T00:53:20.000Z" },
      { kind: "weekly", name: "weekly GPT-6.2-Sol", usedPercent: 80, resetsAt: null },
    ]);
  });

  it("fails when the app server refuses the read", async () => {
    await expect(
      codexReader(
        fakeAppServer({
          error: { code: -32600, message: "codex account authentication required" },
        }),
      )("/accounts/openai"),
    ).rejects.toThrow("codex account authentication required");
  });
});
