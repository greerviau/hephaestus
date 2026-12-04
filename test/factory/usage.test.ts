import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryConfig } from "../../src/config/document.js";
import {
  UsageMonitor,
  claudeHeaderWindows,
  claudeReader,
  codexReader,
  parseUsageRead,
  remainingPercent,
  type UsageReader,
  type UsageWindow,
  type WorkerUsage,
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
  own: Record<string, WorkerUsage> = {},
): {
  usage: UsageMonitor;
  setClock: (ms: number) => void;
  config: FactoryConfig;
  started: string[];
} {
  const started: string[] = [];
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
    workerReads: {
      read: (environmentId) => own[environmentId],
      start: (environmentId) => {
        started.push(environmentId);
        return Promise.resolve();
      },
    },
    now: () => new Date(clock),
  });
  return {
    usage,
    config,
    started,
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
    // Worker w2 has no shared account and no read of its own sign-ins yet.
    expect(usage.instances().filter((instance) => instance.account === undefined)).toEqual([
      {
        environmentId: "env-2",
        label: "w2",
        provider: "claude",
        account: undefined,
        read: undefined,
      },
      {
        environmentId: "env-2",
        label: "w2",
        provider: "codex",
        account: undefined,
        read: undefined,
      },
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

describe("UsageMonitor with workers' own sign-ins", () => {
  const AT = "2026-11-25T11:50:00.000Z";

  it("holds a worker no shared account maps, from the read of its own sign-in", async () => {
    const { usage, started } = monitor({}, () => undefined, {
      "env-2": {
        claude: { at: AT, windows: [window("five-hour", 61), window("weekly", 10)] },
        codex: { at: AT, windows: [window("five-hour", 5), window("weekly", 76)] },
      },
    });
    await usage.poll();
    // Shared accounts map both of w1's instances, and it is still read for its CPU, memory, and disk.
    expect(started).toEqual(["env-1", "env-2"]);
    expect(usage.holdBecause("env-2", "claude")).toBe(
      "Claude on w2 has used 61% of its 5-hour window, which leaves less than its 40% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
    expect(usage.holdBecause("env-2", "codex")).toMatch(
      /^Codex on w2 has used 76% of its weekly window/,
    );
    expect(usage.holds().map((hold) => hold.subject)).toEqual(["Claude on w2", "Codex on w2"]);
  });

  it("lets new threads start on a worker whose own usage is unknown, whatever its reserve", async () => {
    const { usage } = monitor(
      {},
      (config) => {
        config.factory.limits.reserveFiveHourPercent = 100;
        config.factory.limits.reserveWeeklyPercent = 100;
        config.factory.workers = { w2: { reserveFiveHourPercent: 100 } };
      },
      {
        "env-2": {
          claude: { at: AT, error: "Claude answered 429 to the usage request" },
          codex: { at: AT, error: "Codex is not signed in on this worker" },
        },
      },
    );
    await usage.poll();
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();
    expect(usage.holds()).toEqual([]);
  });

  it("lets a shared account that names the worker take the place of its own sign-in", async () => {
    const { usage, started } = monitor(
      { "claude:/accounts/work": [window("five-hour", 10)] },
      (config) => {
        delete config.factory.accounts.openai;
      },
      {
        "env-1": {
          claude: { at: AT, windows: [window("five-hour", 99)] },
          codex: { at: AT, windows: [window("five-hour", 70)] },
        },
      },
    );
    await usage.poll();
    expect(started).toEqual(["env-1", "env-2"]);
    // The account has room, so its 99% own read on the worker holds nothing.
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(
      usage.instances().find((i) => i.environmentId === "env-1" && i.provider === "claude"),
    ).toMatchObject({ account: "work", read: undefined });
    // Codex on w1 has no account any more, so the worker's own read holds it.
    expect(usage.holdBecause("env-1", "codex")).toMatch(/^Codex on w1 has used 70%/);
  });

  it("holds nothing when the worker's read failed or has not happened", async () => {
    const { usage } = monitor({}, () => undefined, {
      "env-2": {
        claude: { at: AT, error: "Claude is not signed in on this worker" },
        codex: { at: AT, error: "the Codex app server did not answer" },
      },
    });
    await usage.poll();
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();
    expect(usage.holds()).toEqual([]);
  });
});

describe("UsageMonitor reserves per account and per worker", () => {
  const AT = "2026-11-25T11:50:00.000Z";
  // 55% used leaves 45% of the 5-hour window, and 70% weekly leaves 30%.
  const reads = { "claude:/accounts/work": [window("five-hour", 55), window("weekly", 70)] };
  const own = {
    "env-2": { claude: { at: AT, windows: [window("five-hour", 55), window("weekly", 70)] } },
  };

  it("holds on the global reserves when no account or worker sets its own", async () => {
    const { usage } = monitor(reads, () => undefined, own);
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
  });

  it("uses an account's own reserve over the global one, for each window on its own", async () => {
    const { usage } = monitor(
      reads,
      (config) => {
        config.factory.accounts.work = {
          provider: "claude",
          home: "/accounts/work",
          workers: ["w1"],
          reserveFiveHourPercent: 50,
        };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBe(
      "Claude account work has used 55% of its 5-hour window, which leaves less than its 50% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
    expect(usage.holds().map((hold) => hold.subject)).toEqual(["Claude account work"]);
    // The worker on its own sign-in keeps the global reserve.
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
  });

  it("uses a worker's own reserve over its account's and the global one", async () => {
    const { usage, config } = monitor(
      reads,
      (config) => {
        config.factory.accounts.work = {
          provider: "claude",
          home: "/accounts/work",
          workers: ["w1"],
          reserveFiveHourPercent: 50,
          reserveWeeklyPercent: 0,
        };
        config.factory.workers = {
          w1: { reserveFiveHourPercent: 0, reserveWeeklyPercent: 35 },
          "env-2": { reserveWeeklyPercent: 31 },
        };
      },
      own,
    );
    await usage.poll();
    // 0 is a reserve of its own, so the account's 50% does not apply on w1.
    expect(usage.holdBecause("env-1", "claude")).toBe(
      "Claude account work on w1 has used 70% of its weekly window, which leaves less than its 35% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
    expect(usage.holdBecause("env-2", "claude")).toBe(
      "Claude on w2 has used 70% of its weekly window, which leaves less than its 31% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
    expect(usage.holds().map((hold) => hold.subject)).toEqual([
      "Claude account work on w1",
      "Claude on w2",
    ]);

    // A worker that sets only one reserve takes the other from its account.
    config.factory.workers = { "env-1": { reserveWeeklyPercent: 30 } };
    expect(usage.holdBecause("env-1", "claude")).toBe(
      "Claude account work on w1 has used 55% of its 5-hour window, which leaves less than its 50% reserve, and it resets at 2026-11-25 15:00 UTC.",
    );
  });
});

describe("UsageMonitor.reserves", () => {
  it("gives each window's reserve for an account and for a worker's own sign-in, as the holds use them", () => {
    const { usage } = monitor({}, (config) => {
      config.factory.accounts.work = {
        provider: "claude",
        home: "/accounts/work",
        workers: ["w1"],
        reserveFiveHourPercent: 50,
      };
      config.factory.workers = { "env-2": { reserveWeeklyPercent: 31 } };
    });
    expect(usage.reserves({ account: "work" })).toEqual({ "five-hour": 50, weekly: 25 });
    expect(usage.reserves({ environmentId: "env-2", provider: "claude" })).toEqual({
      "five-hour": 40,
      weekly: 31,
    });
    expect(usage.reserves({ account: "none" })).toBeUndefined();
  });
});

describe("UsageMonitor reserves per provider", () => {
  const AT = "2026-11-25T11:50:00.000Z";
  // 55% used leaves 45% of the 5-hour window, and 70% weekly leaves 30%; neither is below
  // the 40% and 25% in limits.
  const both = [window("five-hour", 55), window("weekly", 70)];
  const reads = { "claude:/accounts/work": both, "codex:/accounts/openai": both };
  const own = { "env-2": { claude: { at: AT, windows: both }, codex: { at: AT, windows: both } } };
  const RESETS = "and it resets at 2026-11-25 15:00 UTC.";

  it("uses a provider's default over limits, for that provider's accounts and workers only", async () => {
    const { usage, config } = monitor(
      reads,
      (config) => {
        config.factory.providerReserves = { claude: { reserveFiveHourPercent: 50 } };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBe(
      `Claude account work has used 55% of its 5-hour window, which leaves less than the 50% default Claude reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-2", "claude")).toBe(
      `Claude on w2 has used 55% of its 5-hour window, which leaves less than the 50% default Claude reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-1", "codex")).toBeUndefined();
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();
    expect(usage.holds().map((hold) => [hold.subject, hold.source])).toEqual([
      ["Claude account work", "provider"],
      ["Claude on w2", "provider"],
    ]);

    // 0 is a reserve of its own, so the 35% weekly in limits does not apply to Codex.
    config.factory.limits.reserveWeeklyPercent = 35;
    config.factory.providerReserves = { codex: { reserveWeeklyPercent: 0 } };
    expect(usage.holdBecause("env-1", "codex")).toBeUndefined();
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();
    expect(usage.holdBecause("env-2", "claude")).toBe(
      `Claude on w2 has used 70% of its weekly window, which leaves less than its 35% reserve, ${RESETS}`,
    );
  });

  it("uses an account's reserve over its provider's default", async () => {
    const { usage } = monitor(
      reads,
      (config) => {
        config.factory.providerReserves = { claude: { reserveFiveHourPercent: 50 } };
        config.factory.accounts.work = {
          provider: "claude",
          home: "/accounts/work",
          workers: ["w1"],
          reserveFiveHourPercent: 0,
        };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-2", "claude")).toMatch(/the 50% default Claude reserve/);
  });

  it("uses a worker's reserve for both providers over its account's and its provider's default", async () => {
    const { usage } = monitor(
      reads,
      (config) => {
        config.factory.providerReserves = { claude: { reserveFiveHourPercent: 50 } };
        config.factory.workers = {
          w1: { reserveWeeklyPercent: 35 },
          "env-2": { reserveFiveHourPercent: 0 },
        };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBe(
      `Claude account work on w1 has used 55% of its 5-hour window, which leaves less than the 50% default Claude reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-1", "codex")).toBe(
      `Codex account openai on w1 has used 70% of its weekly window, which leaves less than its 35% reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
  });

  it("uses a worker's reserve for one provider over its reserve for both", async () => {
    const { usage, config } = monitor(
      reads,
      (config) => {
        config.factory.workers = {
          w2: { reserveFiveHourPercent: 0, claude: { reserveFiveHourPercent: 50 } },
        };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-2", "claude")).toBe(
      `Claude on w2 has used 55% of its 5-hour window, which leaves less than its 50% Claude reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();

    // 0 for one provider stands over the worker's 50% for both, and only for that provider.
    config.factory.workers = {
      w2: { reserveFiveHourPercent: 50, codex: { reserveFiveHourPercent: 0 } },
    };
    expect(usage.holdBecause("env-2", "codex")).toBeUndefined();
    expect(usage.holdBecause("env-2", "claude")).toBe(
      `Claude on w2 has used 55% of its 5-hour window, which leaves less than its 50% reserve, ${RESETS}`,
    );

    // A reserve for one provider under either key comes before one for both under the other.
    config.factory.workers = {
      "env-2": { reserveFiveHourPercent: 0 },
      w2: { claude: { reserveFiveHourPercent: 50 } },
    };
    expect(usage.holdBecause("env-2", "claude")).toMatch(/its 50% Claude reserve/);
  });

  it("holds a worker with a reserve for one provider apart from its shared account", async () => {
    const { usage } = monitor(
      reads,
      (config) => {
        config.factory.accounts.work = {
          provider: "claude",
          home: "/accounts/work",
          workers: ["w1", "w2"],
        };
        config.factory.workers = { w1: { claude: { reserveWeeklyPercent: 35 } } };
      },
      own,
    );
    await usage.poll();
    expect(usage.holdBecause("env-1", "claude")).toBe(
      `Claude account work on w1 has used 70% of its weekly window, which leaves less than its 35% Claude reserve, ${RESETS}`,
    );
    expect(usage.holdBecause("env-2", "claude")).toBeUndefined();
    expect(usage.holdBecause("env-1", "codex")).toBeUndefined();
    expect(usage.holds().map((hold) => hold.subject)).toEqual(["Claude account work on w1"]);
  });
});

describe("remainingPercent", () => {
  it("gives what a window has left, kept between 0 and 100", () => {
    expect(remainingPercent(0)).toBe(100);
    expect(remainingPercent(2)).toBe(98);
    expect(remainingPercent(100)).toBe(0);
    expect(remainingPercent(104)).toBe(0);
    expect(remainingPercent(-3)).toBe(100);
  });
});

describe("parseUsageRead", () => {
  const AT = "2026-11-25T12:00:00.000Z";

  it("reads the usage endpoint's reply, the rate-limit headers, and the Codex app server's reply", () => {
    const usage = JSON.stringify({
      five_hour: { utilization: 12, resets_at: "2026-11-25T15:00:00Z" },
    });
    const codex = JSON.stringify({
      rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1764082800 } },
    });
    expect(
      parseUsageRead(`\`\`\`\nUSAGE claude-usage ${usage}\nUSAGE codex ${codex}\n\`\`\``, AT),
    ).toEqual({
      claude: { at: AT, windows: [window("five-hour", 12)] },
      codex: { at: AT, windows: [window("five-hour", 30, "2025-11-25T15:00:00.000Z")] },
    });
    const headers = JSON.stringify({
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1795618800",
      "anthropic-ratelimit-unified-status": "allowed",
    });
    expect(parseUsageRead(`USAGE claude-headers ${headers}`, AT).claude).toEqual({
      at: AT,
      windows: [window("five-hour", 25, "2026-11-25T15:00:00.000Z")],
    });
  });

  it("names the reason a provider could not be read, or that the worker did not report it", () => {
    expect(
      parseUsageRead(
        "USAGE-FAILED claude Claude is not signed in on this worker\nUSAGE codex {oops",
        AT,
      ),
    ).toEqual({
      claude: { at: AT, error: "Claude is not signed in on this worker" },
      codex: {
        at: AT,
        error: "the worker reported Codex's usage in a form Hephaestus cannot read",
      },
    });
    expect(parseUsageRead("I could not run that.", AT)).toEqual({
      claude: { at: AT, error: "the usage read on the worker did not report Claude" },
      codex: { at: AT, error: "the usage read on the worker did not report Codex" },
    });
  });
});

describe("claudeHeaderWindows", () => {
  it("reads the 5-hour, weekly, and per-model weekly windows, and skips other claims", () => {
    expect(
      claudeHeaderWindows({
        "anthropic-ratelimit-unified-5h-utilization": "0.61",
        "anthropic-ratelimit-unified-5h-reset": "1795618800",
        "anthropic-ratelimit-unified-7d-utilization": "0.1",
        "anthropic-ratelimit-unified-7d_opus-utilization": "0.76",
        "anthropic-ratelimit-unified-overage-utilization": "0",
      }),
    ).toEqual([
      window("five-hour", 61, "2026-11-25T15:00:00.000Z"),
      window("weekly", 10, null),
      window("weekly", 76, null, "weekly Opus"),
    ]);
  });

  it("fails on a window whose percent cannot be read, so it shows as unknown, not as room", () => {
    expect(() => claudeHeaderWindows({ "anthropic-ratelimit-unified-5h-utilization": "" })).toThrow(
      "Claude reported its 5-hour window without a readable percent used",
    );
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
