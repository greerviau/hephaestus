import type { Server } from "node:https";
import { TEST_TLS } from "../tls.js";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, writePasswordHash } from "../../src/auth.js";
import { createDashboardServer } from "../../src/server.js";
import { type Database, openStore } from "../../src/store.js";
import type { Environments } from "../../src/t3/adapter.js";
import { workersRoutes } from "../../src/web/workers.js";
import { ConfigStore } from "../../src/config/store.js";
import { ThreadEvents } from "../../src/t3/events.js";
import { FactoryThreads } from "../../src/t3/threads.js";
import type { LaunchOptions, T3Adapter } from "../../src/t3/adapter.js";
import type { WorkerFacts } from "../../src/workers/facts.js";
import { WorkerManager } from "../../src/workers/manager.js";
import { sampleConfig } from "../config/fixtures.js";

const PASSWORD = "correct horse battery";
const NOW = Date.parse("2026-11-25T00:00:00Z");
const DAY = 86_400_000;

let db: Database | undefined;
let server: Server | undefined;

afterEach(async () => {
  const running = server;
  if (running) await new Promise((resolve) => running.close(resolve));
  db?.close();
});

function environments(): Environments {
  return {
    localEnvironmentId: "local",
    environments: [
      {
        environmentId: "w1",
        label: "worker <one>",
        reachable: true,
        status: "reachable",
        access: "full-access",
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
        lastCallFailed: false,
      },
      {
        environmentId: "w2",
        label: "worker two",
        reachable: false,
        status: "unreachable",
        access: "full-access",
        expiresAt: new Date(NOW + 5 * DAY).toISOString(),
        lastCallFailed: true,
      },
    ],
  };
}

let manager: WorkerManager | undefined;
const launches: LaunchOptions[] = [];

async function start(
  source: {
    environments(): Promise<Environments>;
  },
  withWorkers = false,
  options: { t3WaitMs?: number; brokenStore?: boolean } = {},
): Promise<{ base: string; cookie: string }> {
  db = openStore(":memory:");
  writePasswordHash(db, hashPassword(PASSWORD));
  launches.length = 0;
  const store = new ConfigStore(db);
  store.createVersion({ document: sampleConfig(), author: "t", message: "first" });
  const t3 = {
    launchThread: (options: LaunchOptions) => {
      launches.push(options);
      return Promise.resolve({
        threadId: `t${String(launches.length)}`,
        runId: null,
        projectId: "p",
      });
    },
  } as unknown as T3Adapter;
  const events = new ThreadEvents(db);
  manager = new WorkerManager({
    db,
    store,
    t3,
    threads: new FactoryThreads(t3, events),
    events,
    configRepo: () => undefined,
  });
  const controls = {
    manager:
      options.brokenStore === true
        ? ({
            views: () => {
              throw new Error("SQLITE_CORRUPT: database disk image is malformed");
            },
          } as unknown as WorkerManager)
        : manager,
  };
  server = createDashboardServer({
    db,
    instanceId: "test",
    tls: TEST_TLS,
    routes: workersRoutes({
      source,
      now: () => NOW,
      workers: withWorkers ? controls : undefined,
      t3WaitMs: options.t3WaitMs,
    }),
  });
  const running = server;
  await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve));
  const base = `https://127.0.0.1:${String((running.address() as AddressInfo).port)}`;
  const login = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: "manual",
  });
  return { base, cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
}

describe("Workers page", () => {
  const source = { environments: () => Promise.resolve(environments()) };

  async function page(base: string, cookie: string, path = "/machines"): Promise<string> {
    return (await fetch(`${base}${path}`, { headers: { cookie } })).text();
  }

  it("shows each machine as a row that opens, with its T3 link state, access and link expiry", async () => {
    const { base, cookie } = await start(source);

    const html = await page(base, cookie);

    expect(html).toContain('<span class="title">worker &lt;one&gt;</span>');
    expect(html.match(/<details class="xrow mrow"/g)).toHaveLength(2);
    expect(html).toContain("Unreachable");
    expect(html).toContain("full access");
    expect(html).toContain(new Date(NOW + 5 * DAY).toISOString());
    expect(html).toContain('<span class="t-you">5 d</span>');
    expect(html).toContain(">30 d<");
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it("reloads every 10 seconds", async () => {
    const { base, cookie } = await start(source);

    expect(await page(base, cookie)).toContain('<meta http-equiv="refresh" content="10">');
  });

  it("is gone from the old path", async () => {
    const { base, cookie } = await start(source);

    expect((await fetch(`${base}/environments`, { headers: { cookie } })).status).toBe(404);
  });

  it("opens only the row the address names, so a reload keeps it open", async () => {
    const { base, cookie } = await start(source);

    const plain = await page(base, cookie);
    const named = await page(base, cookie, "/machines?open=w1");

    // w2's link expires within the week, which its row says without opening.
    expect(plain).not.toContain('<details class="xrow mrow" open>');
    expect(named.match(/<details class="xrow mrow" open>/g)).toHaveLength(1);
    expect(named.indexOf('<details class="xrow mrow" open>')).toBeLessThan(
      named.indexOf("worker &lt;one&gt;"),
    );
    expect(named.indexOf("worker &lt;one&gt;")).toBeLessThan(named.indexOf("worker two"));
  });

  it("warns in the row when the T3 link expires soon", async () => {
    const { base, cookie } = await start(source);

    expect(await page(base, cookie)).toContain("The T3 link expires in 5 days");
  });

  it("serves the same data as JSON", async () => {
    const { base, cookie } = await start(source);

    const body = (await (
      await fetch(`${base}/api/environments`, { headers: { cookie } })
    ).json()) as Environments;

    expect(body.environments.map((environment) => environment.environmentId)).toEqual(["w1", "w2"]);
  });

  it("says when T3 cannot be reached, without repeating upstream error text", async () => {
    const { base, cookie } = await start({
      environments: () => Promise.reject(new Error("401 body: Bearer secret-token-value")),
    });

    const response = await fetch(`${base}/machines`, { headers: { cookie } });
    const html = await response.text();

    expect(response.status).toBe(502);
    expect(html).toContain("T3 could not be reached");
    expect(html).toContain('<a class="btn" href="/machines">Reload</a>');
    expect(html).not.toContain("secret-token-value");
    const api = await (await fetch(`${base}/api/environments`, { headers: { cookie } })).text();
    expect(api).not.toContain("secret-token-value");
  });

  it("says when no machine is linked", async () => {
    const { base, cookie } = await start({
      environments: () => Promise.resolve({ localEnvironmentId: "local", environments: [] }),
    });

    expect(await page(base, cookie)).toContain("No machine is linked to this host's T3 yet.");
  });

  it("shows the page as loading and refreshes while T3 has not answered", async () => {
    const { base, cookie } = await start(
      { environments: () => new Promise(() => undefined) },
      false,
      { t3WaitMs: 20 },
    );

    const response = await fetch(`${base}/machines`, { headers: { cookie } });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<meta http-equiv="refresh" content="5">');
    expect(html).toContain("Asking T3 for the linked machines...");
  });

  it("shows the store error and no worker actions when workers cannot be read", async () => {
    const { base, cookie } = await start(source, true, { brokenStore: true });

    const response = await fetch(`${base}/machines`, { headers: { cookie } });
    const html = await response.text();

    expect(response.status).toBe(503);
    expect(html).toContain("Hephaestus could not read its store");
    expect(html).not.toContain("SQLITE_CORRUPT");
    expect(html).not.toContain("/machines/w1/");
  });

  it("needs a session", async () => {
    const { base } = await start(source);

    expect((await fetch(`${base}/machines`, { redirect: "manual" })).status).toBe(303);
    expect((await fetch(`${base}/api/environments`)).status).toBe(401);
  });

  it("says a link's last call failed without showing T3's error text", async () => {
    const { base, cookie } = await start(source);

    const html = await page(base, cookie);
    const api = await (await fetch(`${base}/api/environments`, { headers: { cookie } })).text();

    expect(html).not.toContain("connection refused");
    expect(api).not.toContain("connection refused");
    expect(html).toContain("last call failed");
  });
});

describe("worker setup", () => {
  const source = { environments: () => Promise.resolve(environments()) };

  async function post(
    base: string,
    cookie: string,
    path: string,
    form: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      redirect: "manual",
    });
  }

  async function page(base: string, cookie: string, path = "/machines"): Promise<string> {
    return (await fetch(`${base}${path}`, { headers: { cookie } })).text();
  }

  it("opens every row while no machine is a worker yet", async () => {
    const { base, cookie } = await start(source, true);

    const html = await page(base, cookie);

    expect(html.match(/<details class="xrow mrow" open>/g)).toHaveLength(2);
    expect(html).toContain("Reachable, not a worker");
    expect(html).toMatch(
      /<form class="inline" method="post" action="\/machines\/w1\/enable"><button type="submit" class="primary">Make worker<\/button>/,
    );
  });

  it("marks a machine as a worker, returns to its open row, and names its next step", async () => {
    const { base, cookie } = await start(source, true);

    const response = await post(base, cookie, "/machines/w1/enable");
    const html = await page(base, cookie);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/machines?open=w1");
    expect(manager?.worker("w1")).toMatchObject({ label: "worker <one>", enabled: true });
    expect(html).toContain("<dt>Next step</dt><dd>No config version is deployed yet.</dd>");
    expect(html).toContain('action="/machines/w2/enable"');
    expect(html).toContain('action="/machines/w1/deploy"');
    expect(html).toContain('action="/machines/w1/check"');
  });

  it("asks before it stops using a machine as a worker", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");

    const html = await page(base, cookie);

    expect(html).toMatch(
      /<details class="menu"[^>]*>.*popovertarget="stop-0">Stop using as a worker<\/button>/s,
    );
    expect(html).toMatch(
      /id="stop-0" popover[^>]*><form method="post" action="\/machines\/w1\/disable">/,
    );
    expect(html).toContain("No new thread starts on it.");
    expect((await post(base, cookie, "/machines/w1/disable")).status).toBe(303);
    expect(manager?.worker("w1")).toMatchObject({ enabled: false });
  });

  it("starts a Codex sign-in and shows the device code once the thread prints it", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    await post(base, cookie, "/machines/w1/sign-in-codex");
    expect(launches.at(-1)?.message).toContain("codex login --device-auth");

    new ThreadEvents(db as Database).upsertItems("w1", "t1", [
      {
        itemId: "c",
        position: 1,
        type: "command_execution",
        status: "completed",
        text: "   https://auth.openai.com/codex/device\n   ABCD-12345",
      },
    ]);
    await manager?.tick();
    const html = await page(base, cookie);

    expect(html).toContain("Approve the Codex sign-in");
    expect(html).toContain('<span class="code-big">ABCD-12345</span>');
    expect(html).toContain(
      '<a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">',
    );
  });

  it("explains the Claude sign-in on a page of its own that does not reload", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");

    const list = await page(base, cookie);
    const form = await fetch(`${base}/machines/w1/sign-in-claude?back=%2Fmachines%3Fopen%3Dw1`, {
      headers: { cookie },
    });
    const html = await form.text();

    expect(list).toContain('href="/machines/w1/sign-in-claude?back=%2Fmachines%3Fopen%3Dw1"');
    expect(form.status).toBe(200);
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain("claude setup-token");
    expect(html).toContain("worker &lt;one&gt;");
    expect(html).toContain('<form method="post" action="/machines/w1/sign-in-claude">');
    expect(html).toContain('<input type="hidden" name="back" value="/machines?open=w1">');
    expect(html).toContain('<a class="btn" href="/machines?open=w1">Cancel</a>');
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain('<h1 id="page-title">Sign in Claude</h1>');
    for (const text of [list, html]) expect(text).not.toMatch(/Factory (Claude|Codex)/i);
  });

  it("starts the Claude sign-in and returns to where the form was opened from", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    const before = launches.length;

    const response = await post(base, cookie, "/machines/w1/sign-in-claude", {
      back: "/machines?open=w1",
    });
    const outside = await post(base, cookie, "/machines/w1/sign-in-claude", {
      back: "https://evil.example/",
    });

    expect(response.headers.get("location")).toBe("/machines?open=w1");
    expect(outside.headers.get("location")).toBe("/machines?open=w1");
    expect(launches).toHaveLength(before + 1);
    expect(await page(base, cookie)).toContain("Hephaestus: sign in Claude");
  });

  it("answers 404 for the Claude sign-in page of a machine T3 does not link", async () => {
    const { base, cookie } = await start(source, true);

    const response = await fetch(`${base}/machines/nope/sign-in-claude`, { headers: { cookie } });

    expect(response.status).toBe(404);
  });

  it("no longer holds the config repo form", async () => {
    const { base, cookie } = await start(source, true);

    const html = await page(base, cookie);

    expect(html).not.toContain('name="slug"');
    expect(html).not.toContain("config repo");
  });

  it("shows a worker's OS, architecture, and tools, and says when it has not reported them", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    const unreported = await page(base, cookie);
    expect(unreported).toMatch(/<dt>System<\/dt><dd><span class="muted">Not reported<\/span>/);
    expect(unreported).toContain(
      '<dt>Address</dt><dd><span class="muted">Not reported</span></dd>',
    );

    const facts: WorkerFacts = {
      at: "2026-11-24T09:30:00.000Z",
      os: { name: "macOS", version: "15.1" },
      arch: "arm64",
      tools: {
        xcode: { present: true, version: "16.1" },
        msvc: { present: false },
        docker: { present: true, version: null },
        node: { present: true, version: "22.11.0" },
        git: { present: true, version: "2.39.5" },
      },
    };
    (db as Database)
      .prepare("UPDATE workers SET facts = ? WHERE environment_id = 'w1'")
      .run(JSON.stringify(facts));
    const html = await page(base, cookie);

    expect(html).toContain('<span class="subline">worker &middot; macOS 15.1</span>');
    expect(html).toContain("<dt>System</dt><dd>macOS 15.1 (arm64)</dd>");
    expect(html).toContain(
      '<dt>Tools</dt><dd>Xcode 16.1, Docker, Node.js 22.11.0, git 2.39.5 <span class="muted">(no MSVC)</span> <span class="muted">(not reported: Python)</span></dd>',
    );
    // An older report has no addresses, which the row says instead of breaking.
    expect(html).toContain('<dt>Address</dt><dd><span class="muted">Not reported</span></dd>');
    // The report carried no readings, so the row says it has none instead of the report's time.
    expect(html).toContain('<dt>Readings</dt><dd><span class="muted">not reported yet</span></dd>');
  });

  it("shows the addresses a worker reported next to System", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    const facts: WorkerFacts = {
      at: "2026-11-24T09:30:00.000Z",
      os: { name: "Ubuntu", version: "24.04" },
      arch: "x86_64",
      tools: {},
      addresses: ["192.0.2.20", "198.51.100.7", "2001:db8::5"],
    };
    (db as Database)
      .prepare("UPDATE workers SET facts = ? WHERE environment_id = 'w1'")
      .run(JSON.stringify(facts));
    const html = await page(base, cookie);

    expect(html).toMatch(
      /<dt>System<\/dt><dd>[^<]*<\/dd><dt>Address<\/dt><dd>192\.0\.2\.20, 198\.51\.100\.7, 2001:db8::5<\/dd>/,
    );
  });

  it("shows a worker's load average, memory, and disk with when each was reported", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    const at = new Date(NOW - 10 * 60 * 1000).toISOString();
    const facts: WorkerFacts = {
      at,
      os: { name: "Ubuntu", version: "24.04" },
      arch: "x86_64",
      tools: {},
      resources: {
        cpu: { load: { oneMinute: 0.5, fiveMinutes: 0.75, fifteenMinutes: 1 }, cores: 8 },
        memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
        disk: null,
      },
    };
    (db as Database)
      .prepare("UPDATE workers SET facts = ? WHERE environment_id = 'w1'")
      .run(JSON.stringify(facts));
    const html = await page(base, cookie);

    // A 5-minute load of 0.75 on 8 cores is 9%; the disk the worker could not read is a dash.
    expect(html).toContain('style="width:9%"></span></span>9%</span>');
    expect(html).toContain('style="width:75%"></span></span>75%</span>');
    expect(html).toContain('<span class="cell"><span class="muted">-</span></span>');
    expect(html).toContain("<dt>Load</dt><dd>load 0.50, 0.75, 1.00 (1, 5, 15 min)</dd>");
    expect(html).toContain("<dt>Free</dt><dd>4.0 GiB memory</dd>");
    expect(html).toMatch(
      /<dt>Readings<\/dt><dd><span class="muted"><time[^>]*>23:50 UTC<\/time>, about every 30 minutes/,
    );
  });

  it("shows no load average, memory, or disk value for a worker that has not reported, is offline, or stopped reporting", async () => {
    const { base, cookie } = await start(source, true);
    await post(base, cookie, "/machines/w1/enable");
    await post(base, cookie, "/machines/w2/enable");
    const unreported = await page(base, cookie);
    expect(unreported).toContain('<span class="span3 muted">not reported yet</span>');
    expect(unreported).toContain('<span class="span3 muted">no readings</span>');

    const facts = (at: string): string =>
      JSON.stringify({
        at,
        os: { name: null, version: null },
        arch: null,
        tools: {},
        resources: {
          cpu: { load: { oneMinute: 3, fiveMinutes: 3, fifteenMinutes: 3 }, cores: 2 },
          memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 1024 ** 3 },
          disk: { totalBytes: 100 * 1024 ** 3, freeBytes: 5 * 1024 ** 3 },
        },
      });
    const update = (db as Database).prepare(
      "UPDATE workers SET facts = ? WHERE environment_id = ?",
    );
    update.run(facts(new Date(NOW - 3 * 60 * 60 * 1000).toISOString()), "w1");
    update.run(facts(new Date(NOW - 5 * 60 * 1000).toISOString()), "w2");
    const html = await page(base, cookie);

    expect(html).not.toContain('class="meter');
    expect(html).not.toContain("95%");
    expect(html).not.toContain("88%");
    expect(html).toMatch(/<span class="span3 muted">no report since <time/);
    expect(html).toMatch(/<span class="span3 muted">since <time[^>]*>[^<]*<\/time>, no readings/);
    expect(html).toContain('<dt>Load</dt><dd><span class="muted">No report since <time');
    expect(html).not.toContain("The worker is offline");
  });

  it("adds and removes the owner's labels on a worker", async () => {
    const { base, cookie } = await start(source, true);
    expect((await post(base, cookie, "/machines/w1/add-label", { label: "gpu" })).status).toBe(409);
    await post(base, cookie, "/machines/w1/enable");

    const added = await post(base, cookie, "/machines/w1/add-label", { label: "  gpu " });
    await post(base, cookie, "/machines/w1/add-label", { label: "<big disk>" });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/machines?open=w1");
    expect(manager?.worker("w1")?.ownerLabels).toEqual(["gpu", "<big disk>"]);
    let html = await page(base, cookie);
    expect(html).toContain('<span class="chip">gpu</span>');
    expect(html).toContain('<span class="chip">&lt;big disk&gt;</span>');
    expect(html).toMatch(
      /<form class="inline" method="post" action="\/machines\/w1\/remove-label"><input type="hidden" name="label" value="gpu"><button type="submit" class="chip-x" aria-label="Remove label gpu">/,
    );
    expect(html).toContain('action="/machines/w1/add-label"');

    await post(base, cookie, "/machines/w1/remove-label", { label: "gpu" });
    html = await page(base, cookie);
    expect(manager?.worker("w1")?.ownerLabels).toEqual(["<big disk>"]);
    expect(html).not.toContain('<span class="chip">gpu</span>');
  });

  it("refuses a machine T3 does not link, and an action it does not know", async () => {
    const { base, cookie } = await start(source, true);

    expect((await post(base, cookie, "/machines/nope/enable")).status).toBe(404);
    expect((await post(base, cookie, "/machines/w1/explode")).status).toBe(404);
  });
});
