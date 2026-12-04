import { afterEach, describe, expect, it } from "vitest";
import type { FactoryConfig } from "../../src/config/document.js";
import { UsageMonitor } from "../../src/factory/usage.js";
import { accountsSection } from "../../src/web/usage.js";
import { sampleConfig } from "../config/fixtures.js";
import { NOW, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

/** A time as the page writes it before the browser shows it in the viewer's zone. */
function local(iso: string, label: string): string {
  const exact = new Date(iso).toISOString();
  return `<time datetime="${exact}" data-local title="${exact.slice(0, 10)} ${exact.slice(11, 19)} UTC">${label} UTC</time>`;
}

/** A window's reset as the Accounts table writes it: the time left, with the exact time as its title. */
function left(iso: string, label: string): string {
  const exact = new Date(iso).toISOString();
  return `<time datetime="${exact}" data-local="title" title="${exact.slice(0, 10)} ${exact.slice(11, 19)} UTC">${label}</time>`;
}

const AT_15 = local("2026-11-25T15:00:00Z", "15:00");
const AT_1630 = local("2026-11-25T16:30:00Z", "16:30");

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

describe("Accounts on Machines", () => {
  it("names each shared account's usage, each worker's own usage, and why new threads wait", async () => {
    const config = sampleConfig();
    config.factory.accounts = {
      work: { provider: "claude", home: "/accounts/work", workers: ["worker one"] },
      openai: { provider: "codex", home: "/accounts/openai", workers: ["w1"] },
    };
    const usage = new UsageMonitor({
      config: () => config,
      readers: {
        claude: () =>
          Promise.resolve([
            {
              kind: "five-hour",
              name: "5-hour",
              usedPercent: 61,
              resetsAt: "2026-11-25T15:00:00Z",
            },
            { kind: "weekly", name: "weekly Opus", usedPercent: 12, resetsAt: null },
          ]),
        codex: () => Promise.reject(new Error("codex account authentication required")),
      },
      workers: () => [
        { environmentId: "w1", label: "worker one" },
        { environmentId: "w2", label: "worker two" },
      ],
      workerReads: {
        read: (environmentId) =>
          environmentId === "w2"
            ? {
                claude: {
                  at: "2026-11-25T11:50:00Z",
                  windows: [
                    {
                      kind: "weekly",
                      name: "weekly",
                      usedPercent: 80,
                      resetsAt: "2026-11-28T00:00:00Z",
                    },
                  ],
                },
                codex: {
                  at: "2026-11-25T11:50:00Z",
                  error: "Codex is not signed in on this worker",
                },
              }
            : undefined,
        start: () => Promise.resolve(),
      },
      now: () => new Date(NOW),
    });
    await usage.poll();
    dashboard = await startDashboard({ usage });

    const { html } = await dashboard.get("/machines");

    expect(html).toContain("New threads wait on Claude account work");
    expect(html).toContain(
      `Claude account work has used 61% of its 5-hour window, which leaves less than its 40% reserve, and it resets at ${AT_15}.`,
    );
    expect(html).toContain("<th>Account</th><th>5-hour</th><th>Weekly</th><th>Weekly Opus</th>");
    expect(html).toContain(
      '<span class="title">Claude account work</span><span class="subline">worker one</span>',
    );
    // 61% used leaves 39% remaining, short of the tick at the 40% reserve.
    expect(html).toContain(
      `<div class="ubar warn"><span>39%</span><span class="tr"><span class="fl" style="width:39%"></span><span class="rs" style="left:40%"></span></span></div><span class="subline t-you">new threads wait; ${left("2026-11-25T15:00:00Z", "resets in 3h")}</span>`,
    );
    expect(html).toContain(
      '<div class="ubar"><span>88%</span><span class="tr"><span class="fl" style="width:88%"></span><span class="rs" style="left:25%"></span></span></div>',
    );
    expect(html).toContain("Usage unknown");
    expect(html).toContain(
      "codex account authentication required. Its reserve is not enforced until a read succeeds.",
    );
    // Worker two has no shared account, so its own sign-ins report its usage and hold its threads.
    expect(html).toContain("Claude on worker two");
    expect(html).toContain(
      `<div class="ubar warn"><span>20%</span><span class="tr"><span class="fl" style="width:20%"></span><span class="rs" style="left:25%"></span></span></div><span class="subline t-you">new threads wait; ${left("2026-11-28T00:00:00Z", "resets in 2d 12h")}</span>`,
    );
    expect(html).toContain("New threads wait on Claude on worker two");
    expect(html).toContain(
      `Claude on worker two has used 80% of its weekly window, which leaves less than its 25% reserve, and it resets at ${local("2026-11-28T00:00:00Z", "Nov 28 00:00")}.`,
    );
    expect(html).toContain("Codex on worker two");
    expect(html).toContain(
      "Codex is not signed in on this worker. Its reserve is not enforced until a read succeeds.",
    );
    expect(html).toContain(
      '% remaining; the tick is where new threads stop &middot; <a href="/settings#reserves">Reserves</a>',
    );
    expect(html).not.toContain("UTC</time>,");
    expect(html).not.toContain("factory.accounts");
  });

  it("shows a window at 0% used as full and one at 100% used as empty", async () => {
    const config = sampleConfig();
    config.factory.accounts = {
      work: { provider: "claude", home: "/accounts/work", workers: ["worker one"] },
    };
    const usage = new UsageMonitor({
      config: () => config,
      readers: {
        claude: () =>
          Promise.resolve([
            { kind: "five-hour", name: "5-hour", usedPercent: 0, resetsAt: null },
            { kind: "weekly", name: "weekly", usedPercent: 100, resetsAt: null },
          ]),
        codex: () => Promise.resolve([]),
      },
      workers: () => [],
      now: () => new Date(NOW),
    });
    await usage.poll();
    dashboard = await startDashboard({ usage });

    const { html } = await dashboard.get("/machines");

    expect(html).toContain(
      '<div class="ubar"><span>100%</span><span class="tr"><span class="fl" style="width:100%"></span><span class="rs" style="left:40%"></span></span></div>',
    );
    expect(html).toContain(
      '<div class="ubar warn"><span>0%</span><span class="tr"><span class="fl" style="width:0%"></span><span class="rs" style="left:25%"></span></span></div>',
    );
  });

  it("shows the time left until each window resets, counted from when the panel renders", async () => {
    const config = sampleConfig();
    config.factory.accounts = {
      work: { provider: "claude", home: "/accounts/work", workers: ["worker one"] },
    };
    const usage = new UsageMonitor({
      config: () => config,
      readers: {
        claude: () =>
          Promise.resolve([
            {
              kind: "five-hour",
              name: "5-hour",
              usedPercent: 10,
              resetsAt: "2026-11-25T12:42:00Z",
            },
            { kind: "weekly", name: "weekly", usedPercent: 10, resetsAt: "2026-11-26T19:14:00Z" },
            { kind: "weekly", name: "weekly Opus", usedPercent: 10, resetsAt: "soon <b>" },
          ]),
        codex: () => Promise.resolve([]),
      },
      workers: () => [],
      now: () => new Date(NOW),
    });
    await usage.poll();

    const first = accountsSection(usage, NOW);
    expect(first).toContain(
      `<span class="subline">${left("2026-11-25T12:42:00Z", "resets in 42m")}</span>`,
    );
    expect(first).toContain(
      `<span class="subline">${left("2026-11-26T19:14:00Z", "resets in 1d 7h")}</span>`,
    );

    expect(first).toContain('<span class="subline">resets soon &lt;b&gt;</span>');

    const later = accountsSection(usage, NOW + 42 * 60_000 + 30_000);
    expect(later).toContain(
      `<span class="subline">${left("2026-11-25T12:42:00Z", "resetting")}</span>`,
    );
    expect(later).toContain(
      `<span class="subline">${left("2026-11-26T19:14:00Z", "resets in 1d 6h")}</span>`,
    );
    expect(accountsSection(usage, NOW + 42 * 60_000)).toContain(
      left("2026-11-25T12:42:00Z", "resetting"),
    );
    expect(accountsSection(usage, NOW + 41 * 60_000 + 30_000)).toContain(
      left("2026-11-25T12:42:00Z", "resets in <1m"),
    );
  });

  describe("usage holds on several workers", () => {
    const AT = "2026-11-25T11:50:00Z";
    const RESET = "2026-11-25T15:00:00Z";
    type Read = { usedPercent: number; resetsAt: string | null };

    /** A dashboard whose workers have no shared account, with each worker's own 5-hour reads. */
    async function holdsOn(
      reads: Map<string, Read>,
      claudeReads = new Map<string, Read>(),
      configure: (config: FactoryConfig) => void = () => undefined,
    ): Promise<UsageMonitor> {
      const config = sampleConfig();
      config.factory.accounts = {};
      configure(config);
      const usage = new UsageMonitor({
        config: () => config,
        readers: { claude: () => Promise.resolve([]), codex: () => Promise.resolve([]) },
        workers: () => [
          { environmentId: "w1", label: "worker one" },
          { environmentId: "w2", label: "worker two" },
          { environmentId: "w3", label: "worker three" },
        ],
        workerReads: {
          read: (environmentId) => {
            const windows = (read: Read | undefined) => ({
              at: AT,
              windows:
                read === undefined ? [] : [{ kind: "five-hour" as const, name: "5-hour", ...read }],
            });
            return {
              claude: windows(claudeReads.get(environmentId)),
              codex: windows(reads.get(environmentId)),
            };
          },
          start: () => Promise.resolve(),
        },
        now: () => new Date(NOW),
      });
      await usage.poll();
      return usage;
    }

    function cards(html: string): string[] {
      return html.match(/New threads wait on [^<]*/g) ?? [];
    }

    it("shows one card that names every worker, with the shared details once", async () => {
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 97, resetsAt: RESET }],
          ["w2", { usedPercent: 97, resetsAt: RESET }],
        ]),
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(cards(html)).toEqual(["New threads wait on Codex on worker one and worker two"]);
      expect(html).toContain(
        `Codex on worker one and worker two have used 97% of their 5-hour window, which leaves less than their 40% reserve, and it resets at ${AT_15}. Their waiting tasks start on their own once the window resets.`,
      );
      // Once in the card; each worker's bar gives the 3% remaining as its label and its width.
      expect(html.match(/97%/g)).toHaveLength(1);
      expect(html.match(/>3%<|width:3%/g)).toHaveLength(2 * 2);
    });

    it("keeps a short line per worker for a detail that differs", async () => {
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 97, resetsAt: RESET }],
          ["w2", { usedPercent: 97, resetsAt: "2026-11-25T16:30:00Z" }],
          ["w3", { usedPercent: 99, resetsAt: RESET }],
        ]),
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(cards(html)).toEqual([
        "New threads wait on Codex on worker one, worker two, and worker three",
      ]);
      expect(html).toContain(
        `Codex on worker one, worker two, and worker three have used so much of their 5-hour window that it leaves less than their 40% reserve.<br>worker one: 97% used, resets ${AT_15}<br>worker two: 97% used, resets ${AT_1630}<br>worker three: 99% used, resets ${AT_15}<br>Their waiting tasks start on their own once the window resets.`,
      );
    });

    it("names only the detail that differs on each worker's line", async () => {
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 97, resetsAt: RESET }],
          ["w2", { usedPercent: 97, resetsAt: "2026-11-25T16:30:00Z" }],
        ]),
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(html).toContain(
        `Codex on worker one and worker two have used 97% of their 5-hour window, which leaves less than their 40% reserve.<br>worker one: resets ${AT_15}<br>worker two: resets ${AT_1630}<br>Their waiting tasks`,
      );
    });

    it("keeps each provider's hold on a worker held on both in its own card", async () => {
      const usage = await holdsOn(
        new Map([["w1", { usedPercent: 97, resetsAt: RESET }]]),
        new Map([
          ["w1", { usedPercent: 97, resetsAt: RESET }],
          ["w2", { usedPercent: 97, resetsAt: RESET }],
        ]),
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(cards(html)).toEqual([
        "New threads wait on Claude on worker one and worker two",
        "New threads wait on Codex on worker one",
      ]);
      expect(html).toContain(
        `Codex on worker one has used 97% of its 5-hour window, which leaves less than its 40% reserve, and it resets at ${AT_15}.`,
      );
    });

    it("says a worker's window has no reset time when only the reset time differs", async () => {
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 97, resetsAt: null }],
          ["w2", { usedPercent: 97, resetsAt: RESET }],
        ]),
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(html).toContain(
        `which leaves less than their 40% reserve.<br>worker one: no reset time<br>worker two: resets ${AT_15}<br>`,
      );
    });

    it("shows a single worker's hold as its own card, and drops a worker that leaves the hold", async () => {
      const reads = new Map([
        ["w1", { usedPercent: 97, resetsAt: RESET }],
        ["w2", { usedPercent: 97, resetsAt: RESET }],
      ]);
      const usage = await holdsOn(reads);
      dashboard = await startDashboard({ usage });
      expect(cards((await dashboard.get("/machines")).html)).toEqual([
        "New threads wait on Codex on worker one and worker two",
      ]);

      reads.set("w2", { usedPercent: 10, resetsAt: RESET });
      await usage.poll();
      const { html } = await dashboard.get("/machines");
      expect(cards(html)).toEqual(["New threads wait on Codex on worker one"]);
      expect(html).toContain(
        `Codex on worker one has used 97% of its 5-hour window, which leaves less than its 40% reserve, and it resets at ${AT_15}. Its waiting tasks start on their own once the window resets.`,
      );

      reads.delete("w1");
      await usage.poll();
      expect(cards((await dashboard.get("/machines")).html)).toEqual([]);
    });

    it("groups workers whose holds read the same, wherever each reserve comes from", async () => {
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 70, resetsAt: RESET }],
          ["w2", { usedPercent: 70, resetsAt: RESET }],
        ]),
        new Map(),
        (config) => {
          config.factory.limits.reserveFiveHourPercent = 40;
          config.factory.workers = { w1: { reserveFiveHourPercent: 40 } };
        },
      );
      dashboard = await startDashboard({ usage });

      expect(cards((await dashboard.get("/machines")).html)).toEqual([
        "New threads wait on Codex on worker one and worker two",
      ]);
    });

    it("names the provider reserve that holds each set of workers", async () => {
      // 70% used leaves 30%: below the 35% Codex default, and below worker three's own 35% Codex
      // reserve, which reads differently, so worker three gets a box of its own.
      // Claude keeps the 40% in limits, which 55% used does not reach.
      const usage = await holdsOn(
        new Map([
          ["w1", { usedPercent: 70, resetsAt: RESET }],
          ["w2", { usedPercent: 70, resetsAt: RESET }],
          ["w3", { usedPercent: 70, resetsAt: RESET }],
        ]),
        new Map([["w1", { usedPercent: 55, resetsAt: RESET }]]),
        (config) => {
          config.factory.providerReserves = { codex: { reserveFiveHourPercent: 35 } };
          config.factory.workers = { w3: { codex: { reserveFiveHourPercent: 35 } } };
        },
      );
      dashboard = await startDashboard({ usage });

      const { html } = await dashboard.get("/machines");

      expect(cards(html)).toEqual([
        "New threads wait on Codex on worker one and worker two",
        "New threads wait on Codex on worker three",
      ]);
      expect(html).toContain(
        `Codex on worker one and worker two have used 70% of their 5-hour window, which leaves less than the 35% default Codex reserve, and it resets at ${AT_15}.`,
      );
      expect(html).toContain(
        `Codex on worker three has used 70% of its 5-hour window, which leaves less than its 35% Codex reserve, and it resets at ${AT_15}.`,
      );
    });
  });

  it("names a worker with its own reserve on a shared account apart from the account", async () => {
    const config = sampleConfig();
    config.factory.accounts = {
      team: {
        provider: "claude",
        home: "/accounts/team",
        workers: ["worker one", "worker two"],
        reserveFiveHourPercent: 30,
      },
    };
    config.factory.workers = { w2: { reserveFiveHourPercent: 50 } };
    const usage = new UsageMonitor({
      config: () => config,
      readers: {
        claude: () =>
          Promise.resolve([
            {
              kind: "five-hour",
              name: "5-hour",
              usedPercent: 75,
              resetsAt: "2026-11-25T15:00:00Z",
            },
          ]),
        codex: () => Promise.resolve([]),
      },
      workers: () => [
        { environmentId: "w1", label: "worker one" },
        { environmentId: "w2", label: "worker two" },
      ],
      now: () => new Date(NOW),
    });
    await usage.poll();
    dashboard = await startDashboard({ usage });

    const { html } = await dashboard.get("/machines");

    // 75% used leaves 25%: below the account's 30% for worker one and worker two's own 50%.
    expect(html).toContain("New threads wait on Claude account team<");
    expect(html).toContain(
      `Claude account team has used 75% of its 5-hour window, which leaves less than its 30% reserve, and it resets at ${AT_15}.`,
    );
    expect(html).toContain("New threads wait on Claude account team on worker two");
    expect(html).toContain(
      `Claude account team on worker two has used 75% of its 5-hour window, which leaves less than its 50% reserve, and it resets at ${AT_15}.`,
    );
  });

  it("says a worker's usage is not read yet before its first read", async () => {
    const usage = new UsageMonitor({
      config: () => sampleConfig(),
      readers: { claude: () => Promise.resolve([]), codex: () => Promise.resolve([]) },
      workers: () => [{ environmentId: "w1", label: "worker one" }],
      workerReads: { read: () => undefined, start: () => Promise.resolve() },
      now: () => new Date(NOW),
    });
    dashboard = await startDashboard({ usage });

    const { html } = await dashboard.get("/machines");

    expect(html).toContain("Claude on worker one");
    expect(html).toContain("Not read yet, so its reserve is not enforced.");
    expect(html).not.toContain("factory.accounts");
  });
});
