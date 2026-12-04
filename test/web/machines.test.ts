import { afterEach, describe, expect, it } from "vitest";
import { recordSample, workerSource } from "../../src/metrics.js";
import type { Environment } from "../../src/t3/adapter.js";
import type { WorkerFacts } from "../../src/workers/facts.js";
import type { WorkerView } from "../../src/workers/manager.js";
import { NOW, readyWorker, signInWorker, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const DAY = 86_400_000;
const GIB = 1024 ** 3;

function link(id: string, label: string, days: number, reachable = true): Environment {
  return {
    environmentId: id,
    label,
    reachable,
    status: reachable ? "reachable" : "unreachable",
    access: "full-access",
    expiresAt: new Date(NOW + days * DAY).toISOString(),
    lastCallFailed: !reachable,
  };
}

function facts(at: string, load5: number, memory: number, disk: number): WorkerFacts {
  return {
    at,
    os: { name: "Ubuntu", version: "24.04" },
    arch: "x86_64",
    tools: { docker: { present: true, version: "27.3.1" }, xcode: { present: false } },
    resources: {
      cpu: { load: { oneMinute: load5, fiveMinutes: load5, fifteenMinutes: load5 }, cores: 8 },
      memory: { totalBytes: 64 * GIB, availableBytes: ((100 - memory) / 100) * 64 * GIB },
      disk: { totalBytes: 1000 * GIB, freeBytes: ((100 - disk) / 100) * 1000 * GIB },
    },
  };
}

/** forge (ready, disk near its alert), mac (unreachable, Codex not signed in), and a laptop. */
function machines(): { workers: WorkerView[]; links: Environment[] } {
  const forge: WorkerView = {
    ...readyWorker(),
    environmentId: "w1",
    label: "forge",
    ownerLabels: ["gpu"],
    facts: facts(new Date(NOW - 3 * 60_000).toISOString(), 2.32, 66, 88),
  };
  const mac: WorkerView = {
    ...signInWorker(),
    environmentId: "w2",
    label: "mac",
    claude: "signed-in",
    codex: "signed-out",
    blocker: "Sign in Codex.",
    facts: {
      ...facts("2026-11-25T10:30:00.000Z", 1, 40, 50),
      os: { name: "macOS", version: "15.1" },
    },
  };
  return {
    workers: [forge, mac],
    links: [link("w1", "forge", 26), link("w2", "mac", 3, false), link("w3", "laptop", 40)],
  };
}

async function open(path = "/machines", before?: (started: Dashboard) => void): Promise<string> {
  const { workers, links } = machines();
  dashboard = await startDashboard({
    workers,
    environments: {
      environments: () => Promise.resolve({ localEnvironmentId: "local", environments: links }),
    },
  });
  before?.(dashboard);
  const html = (await dashboard.get(path)).html;
  return html.slice(html.indexOf('<main id="main"'));
}

/** The summary line of the row whose title is `name`. */
function summary(page: string, name: string): string {
  const start = page.indexOf(`<span class="title">${name}</span>`);
  return page.slice(start, page.indexOf("</summary>", start));
}

/** The open part of the row whose title is `name`, up to the next row or the footnote. */
function body(page: string, name: string): string {
  const start = page.indexOf("</summary>", page.indexOf(`<span class="title">${name}</span>`));
  const next = page.indexOf('<details class="xrow', start);
  return page.slice(start, next === -1 ? page.indexOf('<p class="foot', start) : next);
}

describe("Machines rows", () => {
  it("lists the host first, then each linked machine, and counts them in the head", async () => {
    const page = await open();

    expect(page).toContain('<h1 id="page-title">Machines</h1>');
    expect(page).toContain("the host, 2 workers, 1 linked machine");
    expect(page.indexOf(">anvil<")).toBeLessThan(page.indexOf(">forge<"));
    expect(summary(page, "anvil")).toContain("host &middot; Ubuntu 26.04");
    expect(summary(page, "anvil")).toContain("Active");
    expect(summary(page, "forge")).toContain("worker &middot; Ubuntu 24.04");
  });

  it("shows the load average as a percent of cores, and turns a bar amber 5 points under its alert", async () => {
    const page = await open();
    const forge = summary(page, "forge");

    // 2.32 load over 8 cores is 29%; disk 88% is within 5 points of the 90% disk alert.
    expect(forge).toContain(
      '<span class="meter"><span class="tr"><span class="fl" style="width:29%"></span></span>29%</span>',
    );
    expect(forge).toContain(
      '<span class="meter"><span class="tr"><span class="fl" style="width:66%"></span></span>66%</span>',
    );
    expect(forge).toContain('<span class="meter warn">');
    expect(forge).toMatch(/<span class="meter warn">.*88%<\/span>/);
    expect(page).toContain(
      "Load: 5-minute load average as a percent of cores. Amber: within 5 points of its alert.",
    );
  });

  it("names the most severe state and the sign-ins in each row", async () => {
    const page = await open();
    const mac = summary(page, "mac");
    const laptop = summary(page, "laptop");

    expect(summary(page, "forge")).toContain("Ready");
    expect(summary(page, "forge")).toMatch(/t-done">.*Claude<\/span>/);
    expect(mac).toContain("Unreachable");
    expect(mac).toMatch(/since <time[^>]*>10:30 UTC<\/time>, no readings/);
    expect(mac).toContain("Codex: sign in");
    expect(mac).not.toContain('class="meter');
    expect(laptop).toContain("Reachable, not a worker");
    expect(laptop).toContain('action="/machines/w3/enable"');
    // Other machines are workers already, so it is not the page's main step.
    expect(laptop).toContain('<button type="submit">Make worker</button>');
    expect(body(page, "laptop")).not.toContain("/history");
  });

  it("gives a phone each row's readings on one line and its sign-ins and link on the next", async () => {
    const page = await open();
    const narrow = (name: string): string =>
      /<span class="subline narrow">(.*?)<\/span><\/span><span class="state">/.exec(
        summary(page, name),
      )?.[1] ?? "";

    expect(narrow("forge")).toContain(
      'load 29% &middot; memory 66% &middot; <span class="t-you">disk 88%</span><br>Claude and Codex signed in',
    );
    expect(narrow("mac")).toContain(
      '<br><span class="t-you">link expires in 3 days</span> &middot; <span class="t-you">Codex: sign in</span>',
    );
    expect(narrow("mac")).toContain("Claude signed in");
  });

  it("starts an open worker with its actions, then its facts, readings once, and charts", async () => {
    const page = await open("/machines?open=w1", (started) => {
      recordSample(started.h.db, workerSource("w1"), {
        at: new Date(NOW - 60 * 60_000).toISOString(),
        cpuLoad: 2,
        memoryPercent: 66,
        diskPercent: 88,
        ioPressure: null,
      });
    });
    const forge = body(page, "forge");

    expect(forge.indexOf("Deploy config")).toBeLessThan(forge.indexOf("<dl"));
    expect(forge).toContain("<dt>Readings</dt>");
    expect(forge).toContain("about every 30 minutes");
    expect(forge).not.toContain("Reported");
    expect(forge).toContain("<dt>Labels</dt>");
    expect(forge).toContain('<span class="chip">gpu</span>');
    expect(forge).toContain("Load average, % of cores");
    expect(forge).toContain("IO pressure, % stalled");
    expect(forge).not.toContain("CPU load");
    expect(forge).toContain(
      '<a href="/machines/w1/history?period=7d">7 and 30 days, and the table</a>',
    );
  });

  it("leads an unreachable worker with one callout and holds its actions until it answers", async () => {
    const page = await open("/machines?open=w2");
    const mac = body(page, "mac");

    expect(mac.match(/class="box /g)).toHaveLength(1);
    expect(mac).toContain("Unreachable, link expires in 3 days, Codex not signed in");
    expect(mac).toMatch(/Last report <time[^>]*>10:30 UTC<\/time>/);
    expect(mac).toContain("Link the machine again in T3");
    expect(mac).toMatch(/<button type="button" disabled>Deploy config<\/button>/);
    expect(mac).toContain("Waits until mac answers.");
    // The callout gives the last report, so no fact repeats that the worker is offline.
    expect(mac).not.toContain("offline");
    expect(mac).not.toContain("<dt>Load</dt>");
    expect(mac).not.toContain("<dt>Readings</dt>");
    expect(mac).not.toContain("Check sign-in");
    expect(mac).not.toContain("Sign in Codex");
    expect(mac).toContain("Stop using as a worker");
    expect(mac).not.toContain("Sign in Claude again");
  });

  it("opens the host to its services, readings, and charts, with a link to its history", async () => {
    const page = await open("/machines?open=host");
    const host = body(page, "anvil");

    expect(host).toContain("<dt>Services</dt>");
    expect(host).toContain("Hermes gateway");
    expect(host).toContain("<dt>Uptime</dt>");
    expect(host).toContain('<a href="/host/history?period=7d">7 and 30 days, and the table</a>');
  });

  it("shows the host while T3 cannot be reached, under the callout that says so", async () => {
    dashboard = await startDashboard({
      environments: { environments: () => Promise.reject(new Error("T3 unavailable")) },
    });

    const response = await dashboard.get("/machines?open=host");
    const page = response.html.slice(response.html.indexOf('<main id="main"'));

    expect(response.status).toBe(502);
    expect(page.indexOf("T3 could not be reached")).toBeGreaterThan(-1);
    expect(page.indexOf("T3 could not be reached")).toBeLessThan(page.indexOf(">anvil<"));
    expect(body(page, "anvil")).toContain("<dt>Services</dt>");
    expect(summary(page, "anvil")).toContain("Active");
  });

  it("shows the host while T3 has not answered yet", async () => {
    dashboard = await startDashboard({
      environments: { environments: () => new Promise(() => undefined) },
      t3WaitMs: 20,
    });

    const response = await dashboard.get("/machines");
    const page = response.html.slice(response.html.indexOf('<main id="main"'));

    expect(response.status).toBe(200);
    expect(page).toContain("Asking T3 for the linked machines...");
    expect(summary(page, "anvil")).toContain("host &middot; Ubuntu 26.04");
  });

  it("offers the sign-ins as secondary buttons, since each opens a step of its own", async () => {
    dashboard = await startDashboard({
      workers: [{ ...signInWorker(), blocker: "Sign in Claude." }],
      environments: {
        environments: () =>
          Promise.resolve({ localEnvironmentId: "local", environments: [link("w1", "forge", 26)] }),
      },
    });

    const html = (await dashboard.get("/machines?open=w1")).html;
    const row = body(html.slice(html.indexOf('<main id="main"')), "forge");

    expect(row).toContain(
      `<a class="btn" href="/machines/w1/sign-in-claude?back=${encodeURIComponent("/machines?open=w1")}">Sign in Claude</a>`,
    );
    expect(row).toContain('<button type="submit">Sign in Codex</button>');
    expect(row).not.toContain('class="primary"');
    expect(row).not.toContain('class="btn primary"');
  });

  it("sends the old Host page to the host's row", async () => {
    const { workers, links } = machines();
    dashboard = await startDashboard({
      workers,
      environments: {
        environments: () => Promise.resolve({ localEnvironmentId: "local", environments: links }),
      },
    });

    const response = await fetch(`${dashboard.base}/host`, {
      headers: { cookie: dashboard.cookie },
      redirect: "manual",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/machines?open=host");
  });
});
