import { afterEach, describe, expect, it } from "vitest";
import type { FactoryConfig } from "../../src/config/document.js";
import { EFFORT, MODELS, MODEL_EFFORT } from "../../src/config/effort.js";
import { jobChoice, jobProvider, providersInUse } from "../../src/config/jobs.js";
import type { WorkerView } from "../../src/workers/manager.js";
import { scheduleSummary } from "../../src/web/factory-settings.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { STYLESHEET } from "../../src/web/style.js";
import { sampleConfig } from "../config/fixtures.js";
import { startDashboard, type Dashboard, type DashboardOptions } from "./dashboard.js";

let dashboard: Dashboard;
let deployed: number[];

/** A dashboard whose deploy step marks the version deployed, as the real one does. */
async function start(options: DashboardOptions = {}, withDeploy = false): Promise<Dashboard> {
  deployed = [];
  dashboard = await startDashboard({
    configRepo: "octo/hephaestus-config",
    ...options,
    ...(withDeploy
      ? {
          deploy: (id) => {
            deployed.push(id);
            dashboard.store.markDeployed(id);
            return Promise.resolve({});
          },
        }
      : {}),
  });
  return dashboard;
}

afterEach(async () => {
  await dashboard.close();
});

const TABS = [
  "/settings",
  "/settings/models",
  "/settings/agents",
  "/settings/versions",
  "/settings/json",
] as const;

const ROLE_NAME_SCREENER = /\bscreener\b/i;

const FACTORY_FIELDS = {
  parentId: "1",
  "limits.tasksPerWorker": "2",
  "limits.threadsPerWorker": "2",
  "limits.threads": "4",
  "limits.startsPerDay": "40",
  "limits.reserveFiveHourPercent": "40",
  "limits.reserveWeeklyPercent": "25",
  triageAlertMinutes: "30",
  suggestions: "1",
};

/** The inner HTML of the select with this aria-label. */
function selectOf(html: string, label: string): string {
  return new RegExp(`<select [^>]*aria-label="${label}"[^>]*>(.*?)</select>`).exec(html)?.[1] ?? "";
}

/** The values a select offers, leaving out a disabled placeholder. */
function optionValues(html: string, label: string): string[] {
  return [...selectOf(html, label).matchAll(/<option value="([^"]*)"(?![^>]*disabled)/g)].map(
    (match) => match[1] ?? "",
  );
}

/** The aria-labels of the controls in a job's row, in order. */
function rowControls(html: string, job: string): string[] {
  const row =
    new RegExp(
      `<li class="row job"[^>]*><div class="main"><span class="title">${job}</span>.*?</li>`,
    ).exec(html)?.[0] ?? "";
  return [...row.matchAll(/<(?:select|input) [^>]*aria-label="([^"]*)"/g)].map(
    (match) => match[1] ?? "",
  );
}

/** The value a select shows as chosen. */
function selected(html: string, label: string): string | undefined {
  return /<option value="([^"]*)"[^>]* selected>/.exec(selectOf(html, label))?.[1];
}

const MODEL_FIELDS = {
  parentId: "1",
  "claude.model": "claude-sonnet-5-5",
  "codex.model": "gpt-6.2-sol",
  "setup.model": "claude-sonnet-5-5",
  "setup.instanceId": "claudeAgent",
};

function deployVersion(document = sampleConfig(), parentId = 1): number {
  const version = dashboard.store.createVersion({
    document,
    author: "owner",
    message: "",
    parentId,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  return version.id;
}

describe("Config page", () => {
  it.each(TABS)("shows the config repo above the tabs on %s", async (path) => {
    await start();

    const { status, html } = await dashboard.get(path);

    expect(status).toBe(200);
    expect(html).toContain("<code>octo/hephaestus-config</code>");
    expect(html).toContain('action="/settings/repo"');
    expect(html.indexOf("octo/hephaestus-config")).toBeLessThan(
      html.indexOf('aria-label="Settings sections"'),
    );
    expect(html).toContain(`<a href="${path}" aria-current="page">`);
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it.each(TABS)("asks for the config repo in a warning on %s when none is named", async (path) => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get(path);

    expect(html).toContain('<div class="box warn">');
    expect(html).toContain("Name the config repo");
    expect(html).toContain('action="/settings/repo"');
    expect(html).toContain('name="slug"');
  });

  it("saves the config repo and returns to the tab it was changed on", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/settings/repo", {
      slug: " octo/config ",
      back: "/settings/models",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/models");
    expect((await dashboard.get("/settings")).html).toContain("<code>octo/config</code>");
  });

  it("refuses a config repo that is not owner/name", async () => {
    await start();

    const response = await dashboard.post("/settings/repo", { slug: "not a repo" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Name the repo as owner/name.");
    expect((await dashboard.get("/settings")).html).toContain("octo/hephaestus-config");
  });

  it("serves nothing at the old paths", async () => {
    await start();

    expect((await dashboard.get("/model")).status).toBe(404);
    expect((await dashboard.post("/environments/config-repo", { slug: "a/b" })).status).toBe(404);
  });
});

describe("Factory tab", () => {
  it("shows the limits and schedules, and leaves the models to the Models tab", async () => {
    await start();
    const withCron = sampleConfig();
    withCron.roles.improver.cron = [{ name: "nightly", schedule: "0 3 * * *", prompt: "Improve." }];
    const id = deployVersion(withCron);

    const { html } = await dashboard.get("/settings");

    expect(html).toContain('action="/settings/factory"');
    expect(html).toContain('name="limits.threads" min="0" step="1" value="4"');
    expect(html).toContain('name="triageAlertMinutes" min="0" step="1" value="30"');
    expect(html).toContain('name="cron.improver.nightly.time" value="03:00"');
    expect(html).toContain('<label for="f-threads">Threads in total</label>');
    expect(html).toContain("Deploy now");
    expect(html).toContain(`Builds on v${String(id)}.`);
    expect(html).not.toContain('name="claude.model"');
  });

  it("shows the research level, allowlist, and caps, with one line per level and no risk paragraph", async () => {
    await start();
    const config = sampleConfig();
    config.factory.research = {
      access: "allowlist",
      allowlist: ["github.com", "docs.python.org"],
      fetchesPerConversation: 7,
      fetchesPerDay: 70,
    };
    deployVersion(config);

    const { html } = await dashboard.get("/settings");

    expect(html).toContain("<legend>Research</legend>");
    expect(html).toMatch(/<select id="f-research-access" name="research.access">/);
    expect(html).toContain('<option value="allowlist" selected>Allowlist only</option>');
    expect(html).toContain('<option value="open">Open</option>');
    expect(html).toContain(">github.com\ndocs.python.org</textarea>");
    expect(html).toContain("github.com covers api.github.com, but not githubusercontent.com");
    expect(html).toContain('name="research.fetchesPerConversation" min="0" step="1" value="7"');
    expect(html).toContain('name="research.fetchesPerDay" min="0" step="1" value="70"');
    expect(html).toContain(
      "or source.<br>Off: the chat agent cannot search or fetch anything.<br>Allowlist only:",
    );
    expect(html).toContain("Open: no limit on where it goes.</");
    expect(html).not.toContain("Risk of open");
    expect(html).not.toContain("reaches local and private network addresses");
    expect(html).not.toContain("Research is open");
    expect(html).not.toMatch(/name="research.private"[^>]*checked/);
  });

  it("shows research as off for a config without it, and warns while it is open", async () => {
    await start();
    expect((await dashboard.get("/settings")).html).toContain(
      '<option value="off" selected>Off</option>',
    );
    expect((await dashboard.get("/settings")).html).not.toContain("Research is open");
    const readOnly = sampleConfig();
    readOnly.factory.research = { access: "read-only" };
    const readOnlyId = deployVersion(readOnly);
    expect((await dashboard.get("/settings")).html).not.toContain("Research is open");
    const open = sampleConfig();
    open.factory.research = { access: "open" };
    deployVersion(open, readOnlyId);
    const { html } = await dashboard.get("/settings");
    expect(html).toContain("Research is open");
    expect(html).toContain(
      "Open also reaches local and private network addresses, such as this dashboard, Hermes, and other services on the Hephaestus host&#39;s network.",
    );
    expect(html.match(/reaches local and private network addresses/g)).toHaveLength(1);
  });

  it("saves the research settings as a version, and keeps none for a form left at the defaults", async () => {
    await start({}, true);

    const unchanged = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "6",
      "research.access": "off",
      "research.allowlist": "",
      "research.fetchesPerConversation": "20",
      "research.fetchesPerDay": "100",
      deploy: "on",
    });
    expect(unchanged.status).toBe(303);
    expect(dashboard.store.get(2).document.factory.research).toBeUndefined();

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: "2",
      "limits.threads": "6",
      "research.access": "allowlist",
      "research.allowlist": "GitHub.com\r\ndocs.python.org, github.com",
      "research.fetchesPerConversation": "5",
      "research.fetchesPerDay": "50",
      "research.private": "1",
    });
    expect(response.status).toBe(303);
    expect(dashboard.store.get(3).document.factory.research).toEqual({
      access: "allowlist",
      allowlist: ["github.com", "docs.python.org"],
      fetchesPerConversation: 5,
      fetchesPerDay: 50,
      sendPrivateContent: true,
    });
  });

  it("refuses a bad research domain, level, or cap, and saves nothing", async () => {
    await start();
    const bad = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "research.access": "everything",
      "research.allowlist": "https://example.com/docs",
      "research.fetchesPerConversation": "-1",
      "research.fetchesPerDay": "",
    });
    const html = await bad.text();
    expect(bad.status).toBe(400);
    expect(html).toContain("Internet research: choose one of off, allowlist, read-only, open.");
    expect(html).toContain(
      "Allowlist: &quot;https://example.com/docs&quot; is not a domain such as github.com.",
    );
    expect(html).toContain("Requests per conversation: give a whole number of 0 or more.");
    expect(html).toContain("Requests per day: give a whole number of 0 or more.");
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("shows each resource alert threshold for the host and for workers, with 0 for off", async () => {
    await start();
    const config = sampleConfig();
    config.factory.resourceAlerts = { host: { diskPercent: 85 }, workers: { cpuPercent: 300 } };
    deployVersion(config);

    const { html } = await dashboard.get("/settings");

    expect(html).toContain("<legend>Resource alerts</legend>");
    expect(html).toContain(
      'name="resourceAlerts.host.diskPercent" min="0" max="100" step="1" value="85"',
    );
    expect(html).toContain(
      'name="resourceAlerts.host.memoryPercent" min="0" max="100" step="1" value="90"',
    );
    expect(html).toContain(
      'name="resourceAlerts.host.cpuPercent" min="0" max="1000" step="1" value="0"',
    );
    expect(html).toContain(
      'name="resourceAlerts.workers.cpuPercent" min="0" max="1000" step="1" value="300"',
    );
    expect(html).toContain("0 turns it off.");
  });

  it("saves resource alert thresholds as a version, and keeps none for a form left at the defaults", async () => {
    await start({}, true);
    const fields = (host: string[], workers: string[]): Record<string, string> => ({
      "resourceAlerts.host.diskPercent": host[0] ?? "",
      "resourceAlerts.host.memoryPercent": host[1] ?? "",
      "resourceAlerts.host.cpuPercent": host[2] ?? "",
      "resourceAlerts.workers.diskPercent": workers[0] ?? "",
      "resourceAlerts.workers.memoryPercent": workers[1] ?? "",
      "resourceAlerts.workers.cpuPercent": workers[2] ?? "",
    });

    const unchanged = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "6",
      ...fields(["90", "90", "0"], ["90", "90", "0"]),
      deploy: "on",
    });
    expect(unchanged.status).toBe(303);
    expect(dashboard.store.get(2).document.factory.resourceAlerts).toBeUndefined();

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: "2",
      "limits.threads": "6",
      ...fields(["80", "0", "150"], ["95", "90", "0"]),
    });
    expect(response.status).toBe(303);
    expect(dashboard.store.get(3).document.factory.resourceAlerts).toEqual({
      host: { diskPercent: 80, memoryPercent: 0, cpuPercent: 150 },
      workers: { diskPercent: 95, memoryPercent: 90, cpuPercent: 0 },
    });
  });

  it("refuses a resource alert threshold out of range, and saves nothing", async () => {
    await start();
    const bad = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "resourceAlerts.host.diskPercent": "101",
      "resourceAlerts.host.memoryPercent": "90",
      "resourceAlerts.host.cpuPercent": "",
      "resourceAlerts.workers.diskPercent": "90",
      "resourceAlerts.workers.memoryPercent": "-5",
      "resourceAlerts.workers.cpuPercent": "0",
    });
    const html = await bad.text();
    expect(bad.status).toBe(400);
    expect(html).toContain("Host disk used (%): give a whole number from 0 to 100.");
    expect(html).toContain("Host CPU load (%): give a whole number from 0 to 1000.");
    expect(html).toContain("Worker memory used (%): give a whole number from 0 to 100.");
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("saves changed limits and a schedule as an approved version, and keeps the models", async () => {
    await start();
    const withCron = sampleConfig();
    withCron.roles.improver.cron = [{ name: "nightly", schedule: "0 3 * * *", prompt: "Improve." }];
    withCron.factory.models.codex = { model: "gpt-6.2-sol", options: { effort: "high" } };
    const id = deployVersion(withCron);

    const response = await dashboard.post("/settings/factory", {
      parentId: String(id),
      "limits.tasksPerWorker": "3",
      "limits.threadsPerWorker": "1",
      "limits.threads": "2",
      "limits.startsPerDay": "10",
      "limits.reserveFiveHourPercent": "50",
      "limits.reserveWeeklyPercent": "10",
      triageAlertMinutes: "0",
      "cron.improver.nightly.on": "1",
      "cron.improver.nightly.time": "03:00",
      "cron.improver.nightly.custom": "every 12h",
      deploy: "on",
    });

    expect(response.status).toBe(303);
    // Without a deploy step, the approved version's page offers the deploy.
    expect(response.headers.get("location")).toBe(`/settings/versions/${String(id + 1)}`);
    const saved = dashboard.store.list()[0];
    expect(saved?.state).toBe("approved");
    expect(saved?.message).toBe("Change the factory settings");
    expect(saved?.document.factory.limits).toEqual({
      tasksPerWorker: 3,
      threadsPerWorker: 1,
      threads: 2,
      startsPerDay: 10,
      reserveFiveHourPercent: 50,
      reserveWeeklyPercent: 10,
    });
    expect(saved?.document.factory.triageAlertMinutes).toBe(0);
    expect(saved?.document.factory.models.codex).toEqual(withCron.factory.models.codex);
    expect(saved?.document.roles.improver.cron?.[0]?.schedule).toBe("every 12h");
  });

  it("shows and saves the usage reserves of each shared account and worker", async () => {
    const worker = (environmentId: string, label: string): WorkerView => ({
      environmentId,
      label,
      enabled: true,
      home: "/home/w",
      deployedVersion: 1,
      deployedSha: "abc",
      instances: {},
      tasks: {},
      claude: "signed-in",
      codex: "signed-in",
      runnable: ["claude", "codex"],
      jobs: { implement: "claude", review: "codex" },
      ready: true,
      blocker: undefined,
      ownerStep: false,
      facts: null,
      ownerLabels: [],
    });
    await start({ workers: [worker("env-1", "w1"), worker("env-2", "w2")] }, true);
    const config = sampleConfig();
    config.factory.accounts = {
      work: {
        provider: "claude",
        home: "/accounts/work",
        workers: ["w1"],
        reserveFiveHourPercent: 30,
      },
    };
    config.factory.workers = { w1: { reserveWeeklyPercent: 0 }, gone: { reserveWeeklyPercent: 5 } };
    const id = deployVersion(config);

    const { html } = await dashboard.get("/settings");
    // Accounts on Machines links here.
    expect(html).toContain('<fieldset class="sec" id="reserves"><legend>Usage reserves</legend>');
    expect(html).toMatch(
      /<input type="number" id="f-reserve-accounts-work-5h" name="accounts\.work\.reserveFiveHourPercent" min="0" max="100" step="1" value="30" placeholder="40" aria-label="Claude account work 5-hour reserve \(%\)">/,
    );
    expect(html).toContain(
      'name="accounts.work.reserveWeeklyPercent" min="0" max="100" step="1" value=""',
    );
    // A worker's saved entry keeps its key, one without an entry is keyed by environment id,
    // and an entry for a worker Hephaestus does not know still shows.
    expect(html).toContain(
      'name="workers.w1.reserveWeeklyPercent" min="0" max="100" step="1" value="0"',
    );
    expect(html).toContain(
      'name="workers.env-2.reserveFiveHourPercent" min="0" max="100" step="1" value=""',
    );
    expect(html).toContain(
      'name="workers.gone.reserveWeeklyPercent" min="0" max="100" step="1" value="5"',
    );

    const bad = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "accounts.work.reserveFiveHourPercent": "101",
      "workers.env-2.reserveWeeklyPercent": "2.5",
    });
    expect(bad.status).toBe(400);
    const refused = await bad.text();
    expect(refused).toContain(
      "Claude account work, 5-hour reserve (%): give a whole number from 0 to 100, or leave it blank.",
    );
    expect(refused).toContain(
      "w2, Weekly reserve (%): give a whole number from 0 to 100, or leave it blank.",
    );
    expect(dashboard.store.list()[0]?.id).toBe(id);

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "accounts.work.reserveFiveHourPercent": "",
      "accounts.work.reserveWeeklyPercent": "15",
      "workers.w1.reserveFiveHourPercent": "",
      "workers.w1.reserveWeeklyPercent": "",
      "workers.env-2.reserveFiveHourPercent": "0",
      "workers.env-2.reserveWeeklyPercent": "",
      "workers.gone.reserveFiveHourPercent": "",
      "workers.gone.reserveWeeklyPercent": "5",
    });
    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0];
    expect(saved?.id).toBe(id + 1);
    expect(saved?.document.factory.accounts.work).toEqual({
      provider: "claude",
      home: "/accounts/work",
      workers: ["w1"],
      reserveWeeklyPercent: 15,
    });
    expect(saved?.document.factory.workers).toEqual({
      "env-2": { reserveFiveHourPercent: 0 },
      gone: { reserveWeeklyPercent: 5 },
    });
  });

  it("shows and saves each provider's default reserves and a worker's reserves for each provider", async () => {
    const worker = (environmentId: string, label: string): WorkerView => ({
      environmentId,
      label,
      enabled: true,
      home: "/home/w",
      deployedVersion: 1,
      deployedSha: "abc",
      instances: {},
      tasks: {},
      claude: "signed-in",
      codex: "signed-in",
      runnable: ["claude", "codex"],
      jobs: { implement: "claude", review: "codex" },
      ready: true,
      blocker: undefined,
      ownerStep: false,
      facts: null,
      ownerLabels: [],
    });
    await start({ workers: [worker("env-1", "w1"), worker("env-2", "w2")] }, true);
    const config = sampleConfig();
    config.factory.accounts = {
      work: {
        provider: "claude",
        home: "/accounts/work",
        workers: ["w1"],
        reserveWeeklyPercent: 5,
      },
    };
    config.factory.providerReserves = { claude: { reserveFiveHourPercent: 30 } };
    config.factory.workers = {
      w1: { reserveFiveHourPercent: 20, codex: { reserveWeeklyPercent: 0 } },
    };
    const id = deployVersion(config);

    const { html } = await dashboard.get("/settings");
    const field = (name: string, value: string, placeholder: string, label: string) =>
      `name="${name}" min="0" max="100" step="1" value="${value}" placeholder="${placeholder}" aria-label="${label}"`;
    // Each provider's default falls back to Limits.
    expect(html).toContain(
      field(
        "providerReserves.claude.reserveFiveHourPercent",
        "30",
        "40",
        "Claude default 5-hour reserve (%)",
      ),
    );
    expect(html).toContain(
      field(
        "providerReserves.codex.reserveWeeklyPercent",
        "",
        "25",
        "Codex default Weekly reserve (%)",
      ),
    );
    // An account falls back to its provider's default.
    expect(html).toContain(
      field(
        "accounts.work.reserveFiveHourPercent",
        "",
        "30",
        "Claude account work 5-hour reserve (%)",
      ),
    );
    // A worker's line for both providers shows each one's next reserve where they differ.
    expect(html).toContain(
      field("workers.w1.reserveWeeklyPercent", "", "5/25", "w1 Weekly reserve (%)"),
    );
    expect(html).toContain(
      field("workers.env-2.reserveFiveHourPercent", "", "30/40", "w2 5-hour reserve (%)"),
    );
    // A worker's line for one provider falls back to its line for both, then on down.
    expect(html).toContain(
      field("workers.w1.claude.reserveFiveHourPercent", "", "20", "w1 Claude 5-hour reserve (%)"),
    );
    expect(html).toContain(
      field("workers.w1.claude.reserveWeeklyPercent", "", "5", "w1 Claude Weekly reserve (%)"),
    );
    expect(html).toContain(
      field("workers.w1.codex.reserveWeeklyPercent", "0", "25", "w1 Codex Weekly reserve (%)"),
    );
    expect(html).toContain(
      field("workers.env-2.codex.reserveFiveHourPercent", "", "40", "w2 Codex 5-hour reserve (%)"),
    );

    const bad = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "providerReserves.codex.reserveFiveHourPercent": "101",
      "workers.env-2.claude.reserveWeeklyPercent": "-1",
    });
    expect(bad.status).toBe(400);
    const refused = await bad.text();
    expect(refused).toContain(
      "Codex default, 5-hour reserve (%): give a whole number from 0 to 100, or leave it blank.",
    );
    expect(refused).toContain(
      "w2 Claude, Weekly reserve (%): give a whole number from 0 to 100, or leave it blank.",
    );
    expect(dashboard.store.list()[0]?.id).toBe(id);

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "providerReserves.claude.reserveFiveHourPercent": "",
      "providerReserves.claude.reserveWeeklyPercent": "",
      "providerReserves.codex.reserveFiveHourPercent": "0",
      "providerReserves.codex.reserveWeeklyPercent": "",
      "workers.w1.reserveFiveHourPercent": "20",
      "workers.w1.reserveWeeklyPercent": "",
      "workers.w1.claude.reserveFiveHourPercent": "",
      "workers.w1.claude.reserveWeeklyPercent": "",
      "workers.w1.codex.reserveFiveHourPercent": "",
      "workers.w1.codex.reserveWeeklyPercent": "",
      "workers.env-2.reserveFiveHourPercent": "",
      "workers.env-2.reserveWeeklyPercent": "",
      "workers.env-2.claude.reserveFiveHourPercent": "",
      "workers.env-2.claude.reserveWeeklyPercent": "15",
    });
    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0];
    expect(saved?.id).toBe(id + 1);
    expect(saved?.document.factory.providerReserves).toEqual({
      codex: { reserveFiveHourPercent: 0 },
    });
    expect(saved?.document.factory.workers).toEqual({
      w1: { reserveFiveHourPercent: 20 },
      "env-2": { claude: { reserveWeeklyPercent: 15 } },
    });
  });

  it("shows a worker's entries under both its environment id and its label, so either can be cleared", async () => {
    const worker: WorkerView = {
      environmentId: "env-1",
      label: "w1",
      enabled: true,
      home: "/home/w",
      deployedVersion: 1,
      deployedSha: "abc",
      instances: {},
      tasks: {},
      claude: "signed-in",
      codex: "signed-in",
      runnable: ["claude", "codex"],
      jobs: { implement: "claude", review: "codex" },
      ready: true,
      blocker: undefined,
      ownerStep: false,
      facts: null,
      ownerLabels: [],
    };
    await start({ workers: [worker] }, true);
    const config = sampleConfig();
    config.factory.workers = {
      "env-1": { reserveFiveHourPercent: 10 },
      w1: { reserveWeeklyPercent: 90 },
    };
    const id = deployVersion(config);

    const { html } = await dashboard.get("/settings");
    expect(html).toContain(
      'name="workers.env-1.reserveFiveHourPercent" min="0" max="100" step="1" value="10" placeholder="40" aria-label="w1 (env-1) 5-hour reserve (%)"',
    );
    expect(html).toContain(
      'name="workers.w1.reserveWeeklyPercent" min="0" max="100" step="1" value="90" placeholder="25" aria-label="w1 (w1) Weekly reserve (%)"',
    );

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "workers.env-1.reserveFiveHourPercent": "10",
      "workers.env-1.reserveWeeklyPercent": "",
      "workers.w1.reserveFiveHourPercent": "",
      "workers.w1.reserveWeeklyPercent": "",
    });
    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.workers).toEqual({
      "env-1": { reserveFiveHourPercent: 10 },
    });
  });

  it("turns suggestions on Triage off and on with a box that is ticked by default", async () => {
    await start({}, true);
    const id = deployVersion(sampleConfig());

    const { html } = await dashboard.get("/settings");
    expect(html).toContain(
      '<input type="checkbox" id="f-suggestions" name="suggestions" value="1" checked>',
    );
    expect(html).toContain('<label for="f-suggestions">Suggestions on Triage</label>');
    expect(html).not.toMatch(ROLE_NAME_SCREENER);

    // A browser sends nothing for an unticked box.
    const unticked = Object.fromEntries(
      Object.entries(FACTORY_FIELDS).filter(([name]) => name !== "suggestions"),
    );
    await dashboard.post("/settings/factory", { ...unticked, parentId: String(id), deploy: "on" });
    expect(dashboard.store.list()[0]?.document.factory.suggestions).toBe(false);
    const off = await dashboard.get("/settings");
    expect(off.html).toContain(
      '<input type="checkbox" id="f-suggestions" name="suggestions" value="1">',
    );
  });

  it("deploys the saved version and says on the tab that it is deployed", async () => {
    await start({}, true);

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "6",
      deploy: "on",
    });

    expect(response.headers.get("location")).toBe("/settings?saved=2");
    expect(deployed).toEqual([2]);
    const { html } = await dashboard.get("/settings?saved=2");
    expect(html).toContain("Version 2 is saved and deployed.");
    expect(html).toContain('name="limits.threads" min="0" step="1" value="6"');
  });

  it("keeps the version a draft when Deploy now is not ticked", async () => {
    await start({}, true);

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "6",
    });

    expect(response.headers.get("location")).toBe("/settings/versions/2");
    expect(dashboard.store.get(2).state).toBe("draft");
    expect(deployed).toEqual([]);
  });

  it("refuses a bad number and a stale form, and saves nothing", async () => {
    await start();

    const bad = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threadsPerWorker": "-1",
      "limits.threads": "",
    });
    const html = await bad.text();

    expect(bad.status).toBe(400);
    expect(html).toContain("Not saved");
    expect(html).toContain("Running factory threads per worker: give a whole number of 0 or more.");
    // An empty limit is not read as 0, which would stop every thread.
    expect(html).toContain("Running factory threads in all: give a whole number of 0 or more.");
    // The form comes back with what was typed.
    expect(html).toContain('name="limits.threadsPerWorker" min="0" step="1" value="-1"');
    // A draft stays a draft: the box comes back unticked.
    expect(html).toContain('<input type="checkbox" name="deploy" value="on">Deploy now');
    expect(html).not.toContain('http-equiv="refresh"');

    const stale = await dashboard.post("/settings/factory", { ...FACTORY_FIELDS, parentId: "7" });
    expect(await stale.text()).toContain("The config changed since the page was loaded.");
    expect(dashboard.store.list()).toHaveLength(1);
  });
});

/** Runs `body` with the host's time zone set to `zone`, as the Hephaestus host's would be. */
async function onHostZone<T>(zone: string, body: () => Promise<T>): Promise<T> {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

/** The Factory tab with the improver's nightly job set to `schedule`, and the job's settings row. */
async function nightlyRow(job: { schedule: string; enabled?: boolean }): Promise<string> {
  await start();
  const config = sampleConfig();
  config.roles.improver.cron = [{ name: "nightly", prompt: "Improve.", ...job }];
  deployVersion(config);
  const { html } = await dashboard.get("/settings");
  const at = html.indexOf('id="f-cron-improver-nightly"');
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<div class="setting">', at), html.indexOf("</fieldset>", at));
}

describe("scheduleSummary", () => {
  const NOVEMBER = Date.parse("2026-11-29T12:00:00Z");
  const JULY = Date.parse("2026-07-01T12:00:00Z");

  it("gives a daily time in UTC alone on a host set to UTC", () => {
    expect(
      scheduleSummary({ name: "nightly", schedule: "30 2 * * *", prompt: "" }, "UTC", NOVEMBER),
    ).toBe("Runs every day at 02:30 UTC.");
  });

  it.each([
    ["America/New_York", "in November", NOVEMBER, "07:30 UTC"],
    ["America/New_York", "in July", JULY, "06:30 UTC"],
    ["Asia/Kolkata", "in November", NOVEMBER, "21:00 UTC"],
    ["Pacific/Auckland", "in July", JULY, "14:30 UTC"],
  ])(
    "converts 02:30 on a host in %s %s to %s and names the host zone",
    (zone, _season, now, utc) => {
      expect(
        scheduleSummary({ name: "nightly", schedule: "30 2 * * *", prompt: "" }, zone, now),
      ).toBe(`Runs every day at ${utc}, 02:30 host time (${zone}).`);
    },
  );

  it("uses the host's offset at the next run, not the one in force now", () => {
    // Midnight EST on the day New York moves its clocks forward at 02:00.
    const beforeChange = Date.parse("2026-03-08T05:00:00Z");
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "30 3 * * *", prompt: "" },
        "America/New_York",
        beforeChange,
      ),
    ).toBe("Runs every day at 07:30 UTC, 03:30 host time (America/New_York).");
  });

  it("treats a zone that keeps UTC's clock all year as UTC", () => {
    expect(
      scheduleSummary({ name: "nightly", schedule: "30 2 * * *", prompt: "" }, "Etc/UTC", NOVEMBER),
    ).toBe("Runs every day at 02:30 UTC.");
  });

  it("names a zone that matches UTC only in winter", () => {
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "30 2 * * *", prompt: "" },
        "Europe/London",
        JULY,
      ),
    ).toBe("Runs every day at 01:30 UTC, 02:30 host time (Europe/London).");
  });

  it("picks the first of a repeated hour when the host's clocks go back", () => {
    // Midnight CEST on the night Berlin's 02:00 to 03:00 comes twice.
    const beforeChange = Date.parse("2026-10-24T22:00:00Z");
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "30 2 * * *", prompt: "" },
        "Europe/Berlin",
        beforeChange,
      ),
    ).toBe("Runs every day at 00:30 UTC, 02:30 host time (Europe/Berlin).");
  });

  it("gives a time the host's clocks jump over the run time Hermes computes", () => {
    // Midnight EST on the day New York's 02:00 to 03:00 does not happen; Hermes runs at 03:30 EDT.
    const beforeChange = Date.parse("2026-03-08T05:00:00Z");
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "30 2 * * *", prompt: "" },
        "America/New_York",
        beforeChange,
      ),
    ).toBe("Runs every day at 07:30 UTC, 02:30 host time (America/New_York).");
  });

  it("gives the next day's run once the first pass of a repeated time is over, as Hermes does", () => {
    // 01:31 EDT on the night New York's 01:00 to 02:00 comes twice: Hermes skips the second 01:30
    // and, a day off with the offset changed, runs the next one at 02:30 EST.
    const afterFirst = Date.parse("2026-11-01T05:31:00Z");
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "30 1 * * *", prompt: "" },
        "America/New_York",
        afterFirst,
      ),
    ).toBe("Runs every day at 07:30 UTC, 01:30 host time (America/New_York).");
  });

  it("gives a custom cron schedule's next run in UTC and says which zone it is read in", () => {
    const job = { name: "nightly", schedule: "0 9 * * 1", prompt: "" };
    expect(scheduleSummary(job, "UTC", NOVEMBER)).toBe(
      "Runs on the custom schedule 0 9 * * 1, read in UTC. Next run Mon Nov 30 09:00 UTC.",
    );
    expect(scheduleSummary(job, "America/New_York", NOVEMBER)).toBe(
      "Runs on the custom schedule 0 9 * * 1, read in host time (America/New_York). Next run Mon Nov 30 14:00 UTC.",
    );
  });

  it("names no zone for an every form, which does not depend on one", () => {
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "every 12h", prompt: "" },
        "Asia/Kolkata",
        NOVEMBER,
      ),
    ).toBe("Runs on the custom schedule every 12h.");
  });

  it("gives the next run in UTC for cron fields that use names", () => {
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "0 9 * * MON", prompt: "" },
        "America/New_York",
        NOVEMBER,
      ),
    ).toBe(
      "Runs on the custom schedule 0 9 * * MON, read in host time (America/New_York). Next run Mon Nov 30 14:00 UTC.",
    );
  });

  it.each(["constructor", "__proto__"])(
    "reads a schedule named like an object property, %s, as one it cannot read",
    (schedule) => {
      expect(scheduleSummary({ name: "nightly", schedule, prompt: "" }, "UTC", NOVEMBER)).toBe(
        `Runs on the custom schedule ${schedule}, read in UTC.`,
      );
    },
  );

  it("says which zone a cron schedule it cannot read is read in, and gives no next run", () => {
    expect(
      scheduleSummary(
        { name: "nightly", schedule: "0 9 * * FUNDAY", prompt: "" },
        "America/New_York",
        NOVEMBER,
      ),
    ).toBe("Runs on the custom schedule 0 9 * * FUNDAY, read in host time (America/New_York).");
  });
});

describe("Factory tab schedules", () => {
  it("shows a daily job as an on switch, a time of day, and a summary in UTC", async () => {
    const row = await onHostZone("UTC", () => nightlyRow({ schedule: "30 2 * * *" }));

    expect(row).toContain(
      '<input type="checkbox" name="cron.improver.nightly.on" value="1" checked>',
    );
    expect(row).toContain(
      '<input type="time" id="f-cron-improver-nightly" name="cron.improver.nightly.time" value="02:30"',
    );
    expect(row).toContain('name="cron.improver.nightly.custom" value=""');
    expect(row).toContain("Runs every day at 02:30 UTC.");
    expect(row).not.toContain('value="30 2 * * *"');
  });

  it("gives a daily job's time in UTC and names the host zone on a host set to another zone", async () => {
    const { row, zone } = await onHostZone("Asia/Kolkata", async () => ({
      row: await nightlyRow({ schedule: "30 2 * * *" }),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }));

    expect(row).toContain('name="cron.improver.nightly.time" value="02:30"');
    expect(row).toContain(`Runs every day at 21:00 UTC, 02:30 host time (${zone}).`);
  });

  it.each([
    ["0 0 * * *", "00:00"],
    ["5 9 * * *", "09:05"],
    ["05 09 * * *", "09:05"],
    ["59 23 * * *", "23:59"],
  ])("shows %s as %s", async (schedule, time) => {
    const row = await onHostZone("UTC", () => nightlyRow({ schedule }));

    expect(row).toContain(`name="cron.improver.nightly.time" value="${time}"`);
    expect(row).toContain(`Runs every day at ${time} UTC.`);
  });

  it("shows any other schedule in the custom field, open, and summarizes it", async () => {
    const row = await onHostZone("UTC", () => nightlyRow({ schedule: "every 12h" }));

    expect(row).toContain('name="cron.improver.nightly.custom" value="every 12h"');
    expect(row).toContain('name="cron.improver.nightly.time" value=""');
    expect(row).toContain('<details class="fold" open>');
    expect(row).toContain("Runs on the custom schedule every 12h.");
  });

  it("shows a job that is off unticked, keeps its time, and says it does not run", async () => {
    const row = await nightlyRow({ schedule: "0 0 * * *", enabled: false });

    expect(row).toContain('<input type="checkbox" name="cron.improver.nightly.on" value="1">');
    expect(row).toContain('name="cron.improver.nightly.time" value="00:00"');
    expect(row).toContain("Off: this job does not run.");
  });

  async function saveNightly(fields: Record<string, string>): Promise<Response> {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "30 2 * * *", prompt: "Improve." }];
    const id = deployVersion(config);
    return dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      ...fields,
    });
  }

  it.each([
    ["00:00", "0 0 * * *"],
    ["09:05", "5 9 * * *"],
    ["9:05", "5 9 * * *"],
    ["23:59", "59 23 * * *"],
  ])("saves the time %s as %s and shows it again after a reload", async (time, schedule) => {
    await start();

    const response = await saveNightly({
      "cron.improver.nightly.on": "1",
      "cron.improver.nightly.time": time,
      "cron.improver.nightly.custom": "",
    });

    expect(response.status).toBe(303);
    const job = dashboard.store.list()[0]?.document.roles.improver.cron?.[0];
    expect(job).toEqual({ name: "nightly", schedule, prompt: "Improve." });
    dashboard.store.approve(dashboard.store.list()[0]?.id ?? 0);
    dashboard.store.markDeployed(dashboard.store.list()[0]?.id ?? 0);
    const { html } = await onHostZone("UTC", () => dashboard.get("/settings"));
    const shown = time.padStart(5, "0");
    expect(html).toContain(`name="cron.improver.nightly.time" value="${shown}"`);
    expect(html).toContain(`Runs every day at ${shown} UTC.`);
  });

  it("saves a job turned off, with its time kept", async () => {
    await start();

    await saveNightly({
      "cron.improver.nightly.time": "04:15",
      "cron.improver.nightly.custom": "",
    });

    expect(dashboard.store.list()[0]?.document.roles.improver.cron?.[0]).toEqual({
      name: "nightly",
      schedule: "15 4 * * *",
      prompt: "Improve.",
      enabled: false,
    });
  });

  it.each([
    ["25:00", "improver: nightly: give a time of day as HH:MM, such as 02:30."],
    ["2:3", "improver: nightly: give a time of day as HH:MM, such as 02:30."],
    ["", "improver: nightly: give a time of day, or a custom schedule."],
  ])("refuses the time %j with a clear message and saves nothing", async (time, message) => {
    await start();

    const response = await saveNightly({
      "cron.improver.nightly.on": "1",
      "cron.improver.nightly.time": time,
      "cron.improver.nightly.custom": " ",
    });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain(message);
    expect(html).toContain(`name="cron.improver.nightly.time" value="${time}"`);
    // Only the starting version and the one the test deployed.
    expect(dashboard.store.list()).toHaveLength(2);
  });

  it("refuses a custom schedule that is neither a five-field cron expression nor an every form", async () => {
    await start();

    const response = await saveNightly({
      "cron.improver.nightly.on": "1",
      "cron.improver.nightly.time": "02:30",
      "cron.improver.nightly.custom": "2 * *",
    });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain(
      "improver: nightly: write the custom schedule as five cron fields, such as 30 2 * * *, or as every 2h.",
    );
    expect(html).toContain('name="cron.improver.nightly.custom" value="2 * *"');
  });

  it("keeps a job as it is when the form does not carry its fields", async () => {
    await start();

    await saveNightly({});

    expect(dashboard.store.list()[0]?.document.roles.improver.cron?.[0]).toEqual({
      name: "nightly",
      schedule: "30 2 * * *",
      prompt: "Improve.",
    });
  });
});

describe("Models tab", () => {
  it("shows one row per coding job with its model", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    expect(html).toContain('action="/settings/models"');
    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(html).toContain(`<span class="title">${job}</span>`);
    }
    expect(selected(html, "Implement model")).toBe("claude-sonnet-5-5");
    expect(selected(html, "Review model")).toBe("gpt-6.2-sol");
    expect(selected(html, "Housekeeping model")).toBe("claude-sonnet-5-5");
    expect(html).not.toMatch(/<input [^>]*name="(claude|codex|setup)\.model"/);
    expect(html).toContain("<summary>Provider options</summary>");
    expect(html).not.toContain('name="limits.threads"');
  });

  it("says which jobs the shared Hermes model covers and links to the Agents tab", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    expect(html).not.toContain("Plan, brief, and chat");
    expect(html).toContain(
      '<span class="title">Chat, task planning, self-improvement, issue screening, and design surveys</span>',
    );
    expect(html).toContain('<a href="/settings/agents">Agents</a>');
  });

  it("saves the coding models and their options, and keeps the limits", async () => {
    await start();
    const tuned = sampleConfig();
    tuned.factory.limits.threads = 9;
    const id = deployVersion(tuned);

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      parentId: String(id),
      "claude.model": "claude-opus-5-5",
      "claude.options": "",
      "codex.options": "effort=high\r\nfast=false",
      "setup.instanceId": "myClaude",
      deploy: "on",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/settings/versions/${String(id + 1)}`);
    const saved = dashboard.store.list()[0];
    expect(saved?.message).toBe("Change the coding models");
    expect(saved?.document.factory.models).toEqual({
      claude: { model: "claude-opus-5-5" },
      codex: { model: "gpt-6.2-sol", options: { effort: "high", fast: false } },
    });
    expect(saved?.document.factory.setup).toEqual({
      instanceId: "myClaude",
      model: "claude-sonnet-5-5",
    });
    expect(saved?.document.factory.limits.threads).toBe(9);
  });

  it("refuses a malformed option and a missing model, and opens the options to show what was typed", async () => {
    await start();

    const bad = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.options": "effort",
      "codex.model": " ",
    });
    const html = await bad.text();

    expect(bad.status).toBe(400);
    expect(html).toContain("Implement model options: write each as id=value, not effort.");
    expect(html).toContain("Review model: name one.");
    expect(html).toContain(">effort</textarea>");
    expect(html).toContain('<details class="fold" open>');
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("renders the same controls in each row, in the order provider, model, effort", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(rowControls(html, job)).toEqual([`${job} provider`, `${job} model`, `${job} effort`]);
    }
    const coding = /<ul class="rows">.*?<\/ul>/.exec(html)?.[0] ?? "";
    expect(coding).not.toContain("Factory Claude");
    expect(coding).not.toContain("Factory Codex");
    expect(coding).not.toContain("claudeAgent");
    expect(html).not.toMatch(/name="setup.instanceId"/);
  });

  it("gives every listed model a default level its provider offers", () => {
    for (const [provider, models] of Object.entries(MODELS)) {
      for (const model of models) {
        expect(EFFORT[provider as keyof typeof EFFORT].levels).toContain(MODEL_EFFORT[model]);
      }
    }
  });

  it.each(
    Object.entries(MODELS).flatMap(([provider, models]) =>
      models.map((model) => [provider, model] as const),
    ),
  )("preselects the default level of the %s model %s in each row", async (provider, model) => {
    await start();
    const config = sampleConfig();
    if (provider === "claude") config.factory.models.claude = { model };
    else config.factory.models.codex = { model };
    config.factory.setup = { instanceId: provider === "claude" ? "claudeAgent" : "codex", model };
    deployVersion(config);

    const { html } = await dashboard.get("/settings/models");

    const job = provider === "claude" ? "Implement" : "Review";
    for (const row of [job, "Housekeeping"]) {
      expect(selected(html, `${row} model`)).toBe(model);
      expect(selected(html, `${row} effort`)).toBe(MODEL_EFFORT[model]);
      // Each model option names its default, which the page script picks when the model changes.
      expect(selectOf(html, `${row} model`)).toContain(
        `<option value="${model}" data-for="${provider}" data-effort="${MODEL_EFFORT[model] ?? ""}"`,
      );
    }
  });

  it("lists only each provider's effort levels, with the model's default chosen and no default entry", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    expect(optionValues(html, "Implement effort")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultrathink",
    ]);
    expect(optionValues(html, "Review effort")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    // The default housekeeping instance is a Claude one.
    expect(optionValues(html, "Housekeeping effort")).toEqual(
      optionValues(html, "Implement effort"),
    );
    expect(html).not.toContain("Default effort");
    // A choice without effort shows its model's default level, never the placeholder.
    expect(selected(html, "Implement effort")).toBe(MODEL_EFFORT["claude-sonnet-5-5"]);
    expect(selected(html, "Review effort")).toBe(MODEL_EFFORT["gpt-6.2-sol"]);
    expect(selected(html, "Housekeeping effort")).toBe(MODEL_EFFORT["claude-sonnet-5-5"]);
    // The placeholder is there only for a row whose provider changes before a model is chosen.
    expect(html).not.toContain("selected>Select effort</option>");
    // The selector sits in the job's row, after its model selector.
    expect(html).toMatch(
      /name="codex.model"[^>]*>.*?<\/select>\s*<select [^>]*name="codex.effort"/,
    );
  });

  it("saves a form without a chosen effort, leaving effort unset", async () => {
    await start();

    // The placeholder is disabled, so the browser sends no effort field for it.
    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "codex.model": "gpt-6.2-astra",
    });

    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0]?.document.factory;
    expect(saved?.models).toEqual({
      claude: { model: "claude-sonnet-5-5" },
      codex: { model: "gpt-6.2-astra" },
    });
    expect(saved?.setup).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-5-5" });
  });

  it("offers each provider's known models in a dropdown and saves the one chosen", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    expect(optionValues(html, "Implement model")).toEqual([...MODELS.claude]);
    expect(optionValues(html, "Review model")).toEqual([...MODELS.codex]);
    expect(optionValues(html, "Housekeeping model")).toEqual([...MODELS.claude]);
    expect(MODELS.claude).toContain("claude-opus-5-5");
    expect(MODELS.codex).toContain("gpt-6.1-sol");

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.model": "claude-opus-5-5",
      "claude.effort": "ultrathink",
      "codex.model": "gpt-6.1-sol",
    });

    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.models).toEqual({
      claude: { model: "claude-opus-5-5", effort: "ultrathink" },
      codex: { model: "gpt-6.1-sol" },
    });
    // Once that version is current, the form shows what it saved.
    const document = dashboard.store.list()[0]?.document;
    if (document === undefined) throw new Error("no saved version");
    deployVersion(document);
    const after = (await dashboard.get("/settings/models")).html;
    expect(selected(after, "Implement model")).toBe("claude-opus-5-5");
    expect(selected(after, "Implement effort")).toBe("ultrathink");
  });

  it("lists the housekeeping models and levels of the provider its instance names", async () => {
    await start();
    const codex = sampleConfig();
    codex.factory.setup = { instanceId: "codex", model: "gpt-6.2-sol" };
    deployVersion(codex);

    let html = (await dashboard.get("/settings/models")).html;
    expect(optionValues(html, "Housekeeping model")).toEqual([...MODELS.codex]);
    expect(optionValues(html, "Housekeeping effort")).toEqual(optionValues(html, "Review effort"));

    const other = sampleConfig();
    other.factory.setup = { instanceId: "cursor", model: "auto" };
    deployVersion(other, 2);

    // An instance of another provider has no known models, so only its saved model is offered.
    html = (await dashboard.get("/settings/models")).html;
    expect(optionValues(html, "Housekeeping model")).toEqual(["auto"]);
    expect(optionValues(html, "Housekeeping effort")).toEqual([]);
  });

  it("keeps a saved model the list does not know, selected and unchanged on save", async () => {
    await start();
    const custom = sampleConfig();
    custom.factory.models.codex = { model: "gpt-experimental-long-model-name-preview" };
    const id = deployVersion(custom);

    const { html } = await dashboard.get("/settings/models");

    expect(selected(html, "Review model")).toBe("gpt-experimental-long-model-name-preview");
    expect(optionValues(html, "Review model")).toEqual([
      "gpt-experimental-long-model-name-preview",
      ...MODELS.codex,
    ]);

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      parentId: String(id),
      "codex.model": "gpt-experimental-long-model-name-preview",
      "claude.effort": "low",
    });

    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.models.codex).toEqual({
      model: "gpt-experimental-long-model-name-preview",
    });
  });

  it("saves the chosen effort levels in a new version whose diff shows them", async () => {
    await start();

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.effort": "xhigh",
      "codex.effort": "ultra",
      "setup.effort": "",
    });

    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0];
    expect(saved?.document.factory.models).toEqual({
      claude: { model: "claude-sonnet-5-5", effort: "xhigh" },
      codex: { model: "gpt-6.2-sol", effort: "ultra" },
    });
    // Default leaves effort unset.
    expect(saved?.document.factory.setup).toEqual({
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
    const { html } = await dashboard.get(`/settings/versions/${String(saved?.id)}`);
    expect(html).toContain("factory.models.claude.effort");
    expect(html).toContain("xhigh");
    expect(html).toContain("factory.models.codex.effort");
    expect(html).toContain("ultra");
  });

  it("refuses an effort level the role's provider does not offer, and says which it does", async () => {
    await start();

    const bad = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "codex.effort": "ultrathink",
    });
    const html = await bad.text();

    expect(bad.status).toBe(400);
    expect(html).toContain(
      "factory.models.codex.effort must be one of low, medium, high, xhigh, max, ultra for Codex, not &quot;ultrathink&quot;",
    );
    // What was chosen stays chosen, so the owner sees what was refused.
    expect(selected(html, "Review effort")).toBe("ultrathink");
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("keeps a saved effort when a form leaves out the selector", async () => {
    await start();
    const tuned = sampleConfig();
    tuned.factory.models.claude = { model: "claude-sonnet-5-5", effort: "high" };
    const id = deployVersion(tuned);
    expect(selected((await dashboard.get("/settings/models")).html, "Implement effort")).toBe(
      "high",
    );

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      parentId: String(id),
      "codex.model": "gpt-6.2-astra",
    });

    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.models.claude).toEqual({
      model: "claude-sonnet-5-5",
      effort: "high",
    });
  });

  it("keeps a string option that reads like a switch a string", async () => {
    await start();
    const quoted = sampleConfig();
    quoted.factory.models.codex = {
      model: "gpt-6.2-sol",
      options: { mode: "false", fast: true, note: "first\nfast=true" },
    };
    const id = deployVersion(quoted);

    const { html } = await dashboard.get("/settings/models");
    expect(html).toContain("mode=&quot;false&quot;\nfast=true\nnote=&quot;first\\nfast=true&quot;");

    await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      parentId: String(id),
      "codex.options": 'mode="false"\nfast=true\nnote="first\\nfast=true"',
    });

    expect(dashboard.store.list()[0]?.document.factory.models.codex.options).toEqual({
      mode: "false",
      fast: true,
      note: "first\nfast=true",
    });
  });
});

/** What a browser sends for the Models form as rendered: each field's chosen, enabled value. */
function renderedForm(html: string): Record<string, string> {
  const form =
    /<form method="post" action="\/settings\/models">(.*?)<\/form>/s.exec(html)?.[1] ?? "";
  const fields: Record<string, string> = {};
  for (const [, name, value] of form.matchAll(
    /<input type="(?:hidden|text)"[^>]* name="([^"]+)" value="([^"]*)"/g,
  )) {
    if (name !== undefined) fields[name] = value ?? "";
  }
  for (const [, name, body] of form.matchAll(/<select [^>]*name="([^"]+)"[^>]*>(.*?)<\/select>/g)) {
    const chosen = /<option value="([^"]*)"(?![^>]*disabled)[^>]* selected>/.exec(body ?? "");
    if (name !== undefined && chosen !== null) fields[name] = chosen[1] ?? "";
  }
  for (const [, name, text] of form.matchAll(
    /<textarea [^>]*name="([^"]+)"[^>]*>(.*?)<\/textarea>/gs,
  )) {
    if (name !== undefined) fields[name] = text ?? "";
  }
  return fields;
}

/** The values of every option a select carries for a provider, shown or not. */
function optionsFor(html: string, label: string, provider: string): string[] {
  return [
    ...selectOf(html, label).matchAll(
      new RegExp(`<option value="([^"]*)" data-for="${provider}"`, "g"),
    ),
  ].map((match) => match[1] ?? "");
}

describe("Models tab backups", () => {
  it("shows a backup row under each coding job, with no backup chosen by default", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    for (const job of ["Implement", "Review"]) {
      expect(rowControls(html, `${job} backup`)).toEqual([
        `${job} backup provider`,
        `${job} backup model`,
        `${job} backup effort`,
      ]);
      expect(selected(html, `${job} backup provider`)).toBe("");
      expect(optionValues(html, `${job} backup provider`)).toEqual(["", "claude", "codex"]);
      // With no backup the model is left empty, so the browser must not require one.
      expect(html).not.toMatch(new RegExp(`aria-label="${job} backup model"[^>]* required`));
    }
    expect(rowControls(html, "Housekeeping backup")).toEqual([]);
  });

  it("shows None as the effort of a backup with no provider, and the levels of one chosen", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    const effort = selectOf(html, "Implement backup effort");
    expect(effort).toMatch(/^<option value="" disabled hidden selected>None<\/option>/);
    expect(html).toMatch(/aria-label="Implement backup effort"[^>]* data-placeholder-none="None"/);
    expect(html).not.toContain("No effort levels");
    expect(optionsFor(html, "Implement backup effort", "claude")).toEqual([
      ...EFFORT.claude.levels,
    ]);
    expect(optionsFor(html, "Implement backup effort", "codex")).toEqual([...EFFORT.codex.levels]);
  });

  it("gives each provider row's selectors the same fixed columns, whatever they show", () => {
    const rule = (selector: string): string => {
      const start = STYLESHEET.indexOf(`${selector} {`);
      return start === -1 ? "" : STYLESHEET.slice(start, STYLESHEET.indexOf("}", start));
    };

    const aside = rule(".row[data-provider-row] .aside");
    expect(aside).toContain("display: grid");
    expect(aside).toMatch(
      /grid-template-columns: minmax\(0, \d+px\) minmax\(0, \d+px\) minmax\(0, \d+px\)/,
    );
    const select = rule(".row[data-provider-row] .aside select");
    expect(select).toContain("width: 100%");
    expect(select).toContain("text-overflow: ellipsis");
    expect(STYLESHEET).not.toContain(".row.job .aside select { width: auto");
  });

  it("saves a backup for each job, shows it after reload, and removes one set to none", async () => {
    await start();

    const html = (await dashboard.get("/settings/models")).html;
    const response = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "claude.backup.provider": "codex",
      "claude.backup.model": "gpt-6.2-sol",
      "claude.backup.effort": "high",
      "codex.backup.provider": "claude",
      "codex.backup.model": "claude-opus-5-5",
    });

    expect(response.status).toBe(303);
    const document = dashboard.store.list()[0]?.document;
    if (document === undefined) throw new Error("no saved version");
    expect(document.factory.models).toEqual({
      claude: {
        model: "claude-sonnet-5-5",
        backup: { provider: "codex", model: "gpt-6.2-sol", effort: "high" },
      },
      codex: { model: "gpt-6.2-sol", backup: { provider: "claude", model: "claude-opus-5-5" } },
    });
    const id = deployVersion(document);
    const after = (await dashboard.get("/settings/models")).html;
    expect(selected(after, "Implement backup provider")).toBe("codex");
    expect(selected(after, "Implement backup model")).toBe("gpt-6.2-sol");
    expect(selected(after, "Implement backup effort")).toBe("high");
    expect(selected(after, "Review backup provider")).toBe("claude");
    expect(selected(after, "Review backup model")).toBe("claude-opus-5-5");

    const removed = await dashboard.post("/settings/models", {
      ...renderedForm(after),
      "claude.backup.provider": "",
    });
    expect(removed.status).toBe(303);
    expect(dashboard.store.get(id + 1).document.factory.models).toEqual({
      claude: { model: "claude-sonnet-5-5" },
      codex: { model: "gpt-6.2-sol", backup: { provider: "claude", model: "claude-opus-5-5" } },
    });
  });

  it("refuses a backup with no model, one of another provider, and one the same as the job's own", async () => {
    await start();
    const html = (await dashboard.get("/settings/models")).html;

    const bad = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "claude.backup.provider": "codex",
      "codex.backup.provider": "codex",
      "codex.backup.model": "claude-opus-5-5",
    });
    const text = await bad.text();
    expect(bad.status).toBe(400);
    expect(text).toContain("Implement backup model: name one.");
    expect(text).toContain(
      "Review backup model: claude-opus-5-5 is a Claude model, not a Codex one.",
    );

    const same = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "claude.backup.provider": "claude",
      "claude.backup.model": "claude-sonnet-5-5",
    });
    expect(same.status).toBe(400);
    expect(await same.text()).toContain(
      "factory.models.claude.backup must name another provider or model than the job&#39;s own",
    );
    expect(dashboard.store.list()).toHaveLength(1);
  });
});

describe("Models tab providers", () => {
  it("gives every row a provider dropdown with the same providers, and the same models", async () => {
    await start();

    const { html } = await dashboard.get("/settings/models");

    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(selectOf(html, `${job} provider`)).toMatch(
        /<option value="claude"[^>]*>Claude<\/option>/,
      );
      expect(selectOf(html, `${job} provider`)).toMatch(
        /<option value="codex"[^>]*>Codex<\/option>/,
      );
      expect(optionsFor(html, `${job} model`, "claude")).toEqual([...MODELS.claude]);
      expect(optionsFor(html, `${job} model`, "codex")).toEqual([...MODELS.codex]);
    }
    expect(selected(html, "Implement provider")).toBe("claude");
    expect(selected(html, "Review provider")).toBe("codex");
    expect(selected(html, "Housekeeping provider")).toBe("claude");
    // No row's choice limits another's: every row can pick either provider.
    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(optionValues(html, `${job} provider`)).toEqual(["claude", "codex"]);
    }
    expect(html).toContain('<script src="/assets/provider-choice.js" defer></script>');
  });

  it("picks the housekeeping instance for the provider chosen, without asking", async () => {
    await start();

    const response = await dashboard.post("/settings/models", {
      parentId: "1",
      "claude.model": "claude-sonnet-5-5",
      "codex.model": "gpt-6.2-sol",
      "setup.provider": "codex",
      "setup.model": "gpt-6.1-sol",
    });

    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.setup).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
    });
  });

  it("keeps a saved housekeeping instance the list does not know while its provider stays", async () => {
    await start();
    const own = sampleConfig();
    own.factory.setup = { instanceId: "codexWork", model: "gpt-6.1-terra", effort: "max" };
    deployVersion(own);
    const other = sampleConfig();
    other.factory.setup = { instanceId: "cursor", model: "auto" };

    let html = (await dashboard.get("/settings/models")).html;
    expect(selected(html, "Housekeeping provider")).toBe("codex");
    expect(selected(html, "Housekeeping effort")).toBe("max");

    const response = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "setup.model": "gpt-6-luna",
    });
    expect(response.status).toBe(303);
    expect(dashboard.store.list()[0]?.document.factory.setup).toEqual({
      instanceId: "codexWork",
      model: "gpt-6-luna",
      effort: "max",
    });

    deployVersion(other, 2);
    html = (await dashboard.get("/settings/models")).html;
    // An instance of a provider the factory does not know has no models or levels to offer.
    expect(selected(html, "Housekeeping provider")).toBe("");
    expect(selected(html, "Housekeeping model")).toBe("auto");
    expect(optionValues(html, "Housekeeping effort")).toEqual([]);
  });

  it("shows a saved model the list no longer names first, with its provider's default level", async () => {
    await start();
    const old = sampleConfig();
    old.factory.models.claude = { model: "claude-retired-4" };
    old.factory.setup = { instanceId: "claudeAgent", model: "claude-retired-4" };
    deployVersion(old);

    const { html } = await dashboard.get("/settings/models");

    for (const job of ["Implement", "Housekeeping"]) {
      expect(selected(html, `${job} model`)).toBe("claude-retired-4");
      expect(optionValues(html, `${job} model`)).toEqual(["claude-retired-4", ...MODELS.claude]);
      expect(selected(html, `${job} effort`)).toBe("high");
    }
  });

  it("saves a chosen model and effort in each row and shows them after reload", async () => {
    await start();

    const html = (await dashboard.get("/settings/models")).html;
    const response = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "claude.model": "claude-haiku-5-5",
      "claude.effort": "max",
      "codex.model": "gpt-6-astra",
      "codex.effort": "ultra",
      "setup.provider": "codex",
      "setup.model": "gpt-6.2-astra",
      "setup.effort": "low",
    });

    expect(response.status).toBe(303);
    const document = dashboard.store.list()[0]?.document;
    if (document === undefined) throw new Error("no saved version");
    expect(document.factory.models).toEqual({
      claude: { model: "claude-haiku-5-5", effort: "max" },
      codex: { model: "gpt-6-astra", effort: "ultra" },
    });
    expect(document.factory.setup).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-astra",
      effort: "low",
    });
    deployVersion(document);
    const after = (await dashboard.get("/settings/models")).html;
    expect(selected(after, "Implement model")).toBe("claude-haiku-5-5");
    expect(selected(after, "Implement effort")).toBe("max");
    expect(selected(after, "Review model")).toBe("gpt-6-astra");
    expect(selected(after, "Review effort")).toBe("ultra");
    expect(selected(after, "Housekeeping provider")).toBe("codex");
    expect(selected(after, "Housekeeping model")).toBe("gpt-6.2-astra");
    expect(selected(after, "Housekeeping effort")).toBe("low");
  });

  it.each([
    ["one shipped", sampleConfig()],
    [
      "one with backups, one of them with options",
      (() => {
        const config = sampleConfig();
        config.factory.models.claude = {
          model: "claude-sonnet-5-5",
          backup: { provider: "codex", model: "gpt-6.2-sol", options: { fast: true } },
        };
        config.factory.models.codex = {
          model: "gpt-6.2-sol",
          backup: { provider: "claude", model: "claude-opus-5-5", effort: "max" },
        };
        return config;
      })(),
    ],
    [
      "one with saved efforts and custom ids",
      (() => {
        const config = sampleConfig();
        config.factory.models.claude = { model: "claude-opus-5-5", effort: "ultrathink" };
        config.factory.models.codex = { model: "gpt-next", options: { fast: true } };
        config.factory.setup = { instanceId: "codexWork", model: "gpt-6-luna", effort: "low" };
        return config;
      })(),
    ],
  ])("saves %s back unchanged when no row is touched", async (_name, config) => {
    await start({}, true);
    const id = deployVersion(config);

    const { html } = await dashboard.get("/settings/models");
    const response = await dashboard.post("/settings/models", renderedForm(html));

    expect(response.headers.get("location")).toBe(`/settings/models?unchanged=${String(id)}`);
    expect(dashboard.store.count()).toBe(id);
  });

  it("switches housekeeping to Codex and saves its instance, model, and effort, leaving the others", async () => {
    await start();

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.provider": "claude",
      "codex.provider": "codex",
      "setup.provider": "codex",
      "setup.instanceId": "codex",
      "setup.model": "gpt-6.1-sol",
      "setup.effort": "ultra",
    });

    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0]?.document.factory;
    expect(saved?.setup).toEqual({ instanceId: "codex", model: "gpt-6.1-sol", effort: "ultra" });
    expect(saved?.models).toEqual(sampleConfig().factory.models);
    const document = dashboard.store.list()[0]?.document;
    if (document === undefined) throw new Error("no saved version");
    deployVersion(document);
    const html = (await dashboard.get("/settings/models")).html;
    expect(selected(html, "Housekeeping provider")).toBe("codex");
    expect(optionValues(html, "Housekeeping model")).toEqual([...MODELS.codex]);
  });

  it("refuses a housekeeping instance, model, or effort of another provider than the one chosen", async () => {
    await start();

    const bad = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "setup.provider": "codex",
      "setup.instanceId": "claudeAgent",
      "setup.model": "claude-sonnet-5-5",
      "setup.effort": "ultrathink",
    });
    const html = await bad.text();

    expect(bad.status).toBe(400);
    expect(html).toContain("Housekeeping provider instance: claudeAgent is not a Codex instance.");
    expect(html).toContain(
      "Housekeeping model: claude-sonnet-5-5 is a Claude model, not a Codex one.",
    );
    expect(html).toContain("Housekeeping effort: ultrathink is not a Codex level.");
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it.each([
    ["Claude", "claude", "claude-opus-5-5", "max"],
    ["Codex", "codex", "gpt-6.1-sol", "ultra"],
  ])(
    "saves Implement and Review both on %s, and shows it back",
    async (_name, provider, model, effort) => {
      await start();

      const response = await dashboard.post("/settings/models", {
        ...MODEL_FIELDS,
        "claude.provider": provider,
        "claude.model": model,
        "claude.effort": effort,
        "codex.provider": provider,
        "codex.model": model,
        "codex.effort": effort,
      });

      expect(response.status).toBe(303);
      const saved = dashboard.store.list()[0]?.document;
      if (saved === undefined) throw new Error("no saved version");
      expect(jobProvider(saved.factory, "implement")).toBe(provider);
      expect(jobProvider(saved.factory, "review")).toBe(provider);
      expect(jobChoice(saved.factory, "implement")).toEqual({ model, effort });
      expect(jobChoice(saved.factory, "review")).toEqual({ model, effort });
      deployVersion(saved);
      const { html } = await dashboard.get("/settings/models");
      for (const job of ["Implement", "Review"]) {
        expect(selected(html, `${job} provider`)).toBe(provider);
        expect(selected(html, `${job} model`)).toBe(model);
        expect(selected(html, `${job} effort`)).toBe(effort);
        expect(optionValues(html, `${job} provider`)).toEqual(["claude", "codex"]);
      }
    },
  );

  it("switches either row's provider in any order and back, keeping the saved format", async () => {
    await start({}, true);
    const save = async (fields: Record<string, string>): Promise<FactoryConfig> => {
      const { html } = await dashboard.get("/settings/models");
      const response = await dashboard.post("/settings/models", {
        ...renderedForm(html),
        ...fields,
      });
      expect(response.status).toBe(303);
      const latest = dashboard.store.list()[0];
      if (latest === undefined) throw new Error("no saved version");
      dashboard.store.approve(latest.id);
      dashboard.store.markDeployed(latest.id);
      return latest.document;
    };
    const providers = (config: FactoryConfig): string[] => [
      jobProvider(config.factory, "implement"),
      jobProvider(config.factory, "review"),
    ];

    // Review first moves onto Implement's provider, then Implement moves onto Codex: swapped.
    let config = await save({ "codex.provider": "claude", "codex.model": "claude-opus-5-5" });
    expect(providers(config)).toEqual(["claude", "claude"]);
    config = await save({ "claude.provider": "codex", "claude.model": "gpt-6.2-astra" });
    expect(providers(config)).toEqual(["codex", "claude"]);
    // Then the other way round, back to where it started.
    config = await save({ "claude.provider": "claude", "claude.model": "claude-sonnet-5-5" });
    expect(providers(config)).toEqual(["claude", "claude"]);
    config = await save({ "codex.provider": "codex", "codex.model": "gpt-6.2-sol" });
    expect(providers(config)).toEqual(["claude", "codex"]);
    // A row moved back to its slot's provider names it, so the job stays there whatever the
    // workers sign in.
    expect(config.factory.models.claude.provider).toBe("claude");
    expect(config.factory.models.codex.provider).toBe("codex");
    expect(config.factory.models.claude.model).toBe("claude-sonnet-5-5");
    expect(config.factory.models.codex.model).toBe("gpt-6.2-sol");
  });

  it("refuses a model of another provider than the one a row chose", async () => {
    await start();

    const bad = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "codex.provider": "claude",
    });
    const html = await bad.text();

    expect(bad.status).toBe(400);
    expect(html).toContain("Review model: gpt-6.2-sol is a Codex model, not a Claude one.");
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("shows a provider no worker has signed in as unavailable in every row, and saves the other everywhere", async () => {
    const worker: WorkerView = {
      environmentId: "w1",
      label: "worker one",
      enabled: true,
      home: "/home/w",
      deployedVersion: 1,
      deployedSha: "abc",
      instances: {},
      facts: null,
      ownerLabels: [],
      tasks: {},
      claude: "signed-in",
      codex: "signed-out",
      runnable: ["claude"],
      jobs: { implement: "claude", review: "codex" },
      ready: true,
      blocker: undefined,
      ownerStep: false,
    };
    await start({ workers: [worker] });

    let { html } = await dashboard.get("/settings/models");
    expect(html).toContain("Codex is not signed in on any worker, so it is unavailable.");
    // Review is left on its default, so it runs on Claude, the one provider signed in, with the
    // model Implement chose there. No row can newly pick Codex.
    expect(selected(html, "Review provider")).toBe("claude");
    expect(selected(html, "Review model")).toBe("claude-sonnet-5-5");
    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(optionValues(html, `${job} provider`)).toEqual(["claude"]);
      expect(selectOf(html, `${job} provider`)).toContain(
        '<option value="codex" disabled>Codex</option>',
      );
    }

    // Saving the rows as shown keeps Review on its default, so it moves back to Codex once Codex
    // signs in.
    const untouched = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.provider": "claude",
      "codex.provider": "claude",
      "codex.model": "claude-sonnet-5-5",
      "setup.provider": "claude",
      "claude.effort": "low",
      // The browser posts the effort the Review row preselected for Implement's model before this
      // save: the model's own default.
      "codex.effort": "high",
    });
    expect(untouched.status).toBe(303);
    const kept = dashboard.store.list()[0]?.document;
    expect(kept?.factory.models.codex).toEqual({ model: "gpt-6.2-sol" });
    expect(kept?.factory.models.claude).toEqual({ model: "claude-sonnet-5-5", effort: "low" });

    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      "claude.provider": "claude",
      "codex.provider": "claude",
      "codex.model": "claude-haiku-5-5",
      "setup.provider": "claude",
    });
    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0]?.document;
    if (saved === undefined) throw new Error("no saved version");
    // A changed Review row names its provider, so it stays on Claude.
    expect(saved.factory.models.codex).toEqual({ model: "claude-haiku-5-5", provider: "claude" });
    expect(providersInUse(saved.factory)).toEqual(["claude"]);
    deployVersion(saved);
    html = (await dashboard.get("/settings/models")).html;
    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(selected(html, `${job} provider`)).toBe("claude");
      expect(optionValues(html, `${job} provider`)).toEqual(["claude"]);
    }
  });

  it("reads a save against the providers its form was shown with, though one signed in since", async () => {
    const worker: WorkerView = {
      environmentId: "w1",
      label: "worker one",
      enabled: true,
      home: "/home/w",
      deployedVersion: 1,
      deployedSha: "abc",
      instances: {},
      facts: null,
      ownerLabels: [],
      tasks: {},
      claude: "signed-in",
      codex: "signed-out",
      runnable: ["claude"],
      jobs: { implement: "claude", review: "claude" },
      ready: true,
      blocker: undefined,
      ownerStep: false,
    };
    const workers = [worker];
    await start({ workers });
    // The form is shown while only Claude is signed in, so Review shows Claude.
    const { html } = await dashboard.get("/settings/models");
    expect(selected(html, "Review provider")).toBe("claude");
    // Codex signs in before the owner saves a change to Implement's effort alone.
    workers[0] = {
      ...worker,
      codex: "signed-in",
      jobs: { implement: "claude", review: "codex" },
    };
    const response = await dashboard.post("/settings/models", {
      ...renderedForm(html),
      "claude.effort": "low",
    });
    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0]?.document;
    // Review was untouched, so it stays on its default and now runs on Codex.
    expect(saved?.factory.models.codex).toEqual({ model: "gpt-6.2-sol" });
    expect(saved?.factory.models.claude).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
  });

  it.each([
    ["Implement", "claude", "codex", "gpt-6.2-sol", "claude-sonnet-5-5"],
    ["Review", "codex", "claude", "claude-sonnet-5-5", "gpt-6.2-sol"],
  ] as const)(
    "names the provider when %s moves back to the provider its slot is named after",
    async (_job, key, other, otherModel, model) => {
      const document = sampleConfig();
      document.factory.models[key] = { model: otherModel, provider: other };
      await start();
      const named = deployVersion(document);
      const response = await dashboard.post("/settings/models", {
        ...MODEL_FIELDS,
        parentId: String(named),
        "claude.provider": "claude",
        "codex.provider": "codex",
        "setup.provider": "claude",
        [`${key}.model`]: model,
      });
      expect(response.status).toBe(303);
      const saved = dashboard.store.list()[0]?.document;
      expect(saved?.factory.models[key]).toEqual({ model, provider: key });
      // So a worker with only the other provider signed in still runs the job where it was put.
      if (saved === undefined) throw new Error("no saved version");
      const job = key === "claude" ? "implement" : "review";
      expect(jobProvider(saved.factory, job, [other])).toBe(key);
    },
  );

  it("keeps a provider a job names when the row saves unchanged", async () => {
    const document = sampleConfig();
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    await start();
    const named = deployVersion(document);
    const response = await dashboard.post("/settings/models", {
      ...MODEL_FIELDS,
      parentId: String(named),
      "claude.provider": "claude",
      "codex.provider": "codex",
      "setup.provider": "claude",
      // An unrelated change: Implement's effort.
      "claude.effort": "low",
    });
    expect(response.status).toBe(303);
    const saved = dashboard.store.list()[0]?.document;
    expect(saved?.factory.models.codex).toEqual({ model: "gpt-6.2-sol", provider: "codex" });
    expect(saved?.factory.models.claude).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
  });

  it("keeps every provider open until a worker has signed one in", async () => {
    const worker = {
      environmentId: "w1",
      label: "worker one",
      enabled: true,
      home: "/home/w",
      deployedVersion: null,
      deployedSha: null,
      instances: {},
      facts: null,
      ownerLabels: [],
      tasks: {},
      claude: "unknown",
      codex: "unknown",
      runnable: [],
      jobs: { implement: "claude", review: "codex" },
      ready: false,
      blocker: "Sign in Claude.",
      ownerStep: true,
    } satisfies WorkerView;
    await start({ workers: [worker] });

    const { html } = await dashboard.get("/settings/models");

    expect(html).not.toContain("is unavailable");
    expect(html).not.toMatch(/<option value="(claude|codex)" disabled>/);
    for (const job of ["Implement", "Review", "Housekeeping"]) {
      expect(optionValues(html, `${job} provider`)).toEqual(["claude", "codex"]);
    }
  });
});

describe("JSON tab", () => {
  it("says it saves a draft, and saves an edit as a draft with its diff", async () => {
    await start();
    const document = sampleConfig();
    document.roles.lead.persona = "Lead <carefully>.";

    expect((await dashboard.get("/settings/json")).html).toContain("Saves a draft built on v1.");
    const created = await dashboard.post("/settings/json", {
      document: JSON.stringify(document),
      message: "Tune the lead",
      parentId: "1",
    });

    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe("/settings/versions/2");
    expect(dashboard.store.get(2)).toMatchObject({ state: "draft", author: "owner", parentId: 1 });

    const { html } = await dashboard.get("/settings/versions/2");
    expect(html).toContain("roles.lead.persona");
    expect(html).toContain("Lead &lt;carefully&gt;.");
    expect(html).not.toContain("Lead <carefully>.");
  });

  it("refuses an invalid edit and keeps the text for correction", async () => {
    await start();

    const response = await dashboard.post("/settings/json", {
      document: '{"projects": 5}',
      message: "Broken",
      parentId: "1",
    });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain("The draft was not saved");
    expect(html).toContain("projects must be an object");
    expect(html).toContain("{&quot;projects&quot;: 5}");
    expect(dashboard.store.count()).toBe(1);
  });

  it("refuses a skill file that needs another file to be a folder", async () => {
    await start();
    const document = sampleConfig();
    document.skills.triage = { "SKILL.md": "x", "SKILL.md/notes.md": "y" };

    const response = await dashboard.post("/settings/json", {
      document: JSON.stringify(document),
      message: "Clash",
      parentId: "1",
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("which is a file, not a folder");
    expect(dashboard.store.count()).toBe(1);
  });

  it("says a config larger than the form reads is too large", async () => {
    await start();

    const response = await dashboard.post("/settings/json", {
      document: "x".repeat(MAX_FORM_BYTES + 1),
      message: "Huge",
      parentId: "1",
    });
    const html = await response.text();

    expect(response.status).toBe(413);
    expect(html).toContain("The form is too large to read");
    expect(dashboard.store.count()).toBe(1);
  });

  it("keeps the submitted parent and message when it refuses an edit", async () => {
    await start();
    deployVersion();

    const response = await dashboard.post("/settings/json", {
      document: "{",
      message: "Keep me",
      parentId: "1",
    });
    const html = await response.text();

    expect(html).toContain("The config is not valid JSON");
    expect(html).toContain('name="parentId" value="1"');
    expect(html).toContain('value="Keep me"');
    expect(html).toContain("built on v1.");
  });

  it("can save back an unchanged config near the size cap", async () => {
    await start();
    const big = sampleConfig();
    big.instructions.big = "é".repeat(600_000);
    const id = deployVersion(big);

    const page = (await dashboard.get("/settings/json")).html;
    const start_ = page.indexOf('spellcheck="false">') + 19;
    const text = page.slice(start_, page.indexOf("</textarea>", start_));
    const unescaped = text
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
    const response = await dashboard.post("/settings/json", {
      document: unescaped,
      message: "Same",
      parentId: String(id),
    });

    expect(response.status).toBe(303);
  });
});

describe("Versions tab", () => {
  it("lists versions with state, author and message, each linking to its page", async () => {
    await start();
    dashboard.store.createVersion({
      document: sampleConfig(),
      author: "improver",
      message: "Tune <the> lead",
      parentId: 1,
    });

    const { html } = await dashboard.get("/settings/versions");

    expect(html).toContain('href="/settings/versions/1"');
    expect(html).toContain("v1 first");
    expect(html).toContain("Deployed");
    expect(html).toContain("v2 Tune &lt;the&gt; lead");
    expect(html).toContain("Waiting for you");
    expect(html).toContain("improver");
  });

  it("shows the newest versions first and the rest on request", async () => {
    await start();
    for (let index = 0; index < 22; index += 1) deployVersion(sampleConfig(), index + 1);

    const short = (await dashboard.get("/settings/versions")).html;
    expect(short).toContain('href="/settings/versions/23"');
    expect(short).not.toContain('href="/settings/versions/3"');
    expect(short).toContain(
      '<a class="more-link" href="/settings/versions?all=1">Show 3 older</a>',
    );

    const all = (await dashboard.get("/settings/versions?all=1")).html;
    expect(all).toContain('href="/settings/versions/1"');
    expect(all).not.toContain("more-link");
  });
});

describe("Version page", () => {
  it("offers Approve and Reject for a draft as confirm popovers", async () => {
    await start({}, true);
    dashboard.store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "Draft",
      parentId: 1,
    });

    const { html } = await dashboard.get("/settings/versions/2");

    expect(html).toContain("<h1");
    expect(html).toContain("v2 Draft");
    expect(html).toContain('<a href="/settings/versions/1">v1</a>');
    expect(html).toContain('popovertarget="approve-version">Approve and deploy</button>');
    expect(html).toContain('popovertarget="reject-version">Reject</button>');
    expect(html).toContain('action="/settings/versions/2/approve"');
    expect(html).toContain('action="/settings/versions/2/reject"');
    expect(html).not.toContain("/settings/versions/2/revert");
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("offers Deploy again and Revert for a deployed version, and no Revert for the first", async () => {
    await start({}, true);
    const changed = sampleConfig();
    changed.roles.lead.persona = "Lead carefully.";
    deployVersion(changed);

    const second = (await dashboard.get("/settings/versions/2")).html;
    expect(second).toContain('popovertarget="deploy-version">Deploy again</button>');
    expect(second).toContain('popovertarget="revert-version">Revert</button>');
    expect(second).toContain('action="/settings/versions/2/revert"');

    const first = (await dashboard.get("/settings/versions/1")).html;
    expect(first).not.toContain("/settings/versions/1/revert");
  });

  it("approves and rejects drafts", async () => {
    await start();
    const draft = { document: sampleConfig(), author: "owner", message: "", parentId: 1 };
    const a = dashboard.store.createVersion(draft);
    const b = dashboard.store.createVersion(draft);

    const approved = await dashboard.post(`/settings/versions/${String(a.id)}/approve`);
    const rejected = await dashboard.post(`/settings/versions/${String(b.id)}/reject`);

    expect(approved.headers.get("location")).toBe(`/settings/versions/${String(a.id)}`);
    expect(rejected.headers.get("location")).toBe(`/settings/versions/${String(b.id)}`);
    expect(dashboard.store.get(a.id).state).toBe("approved");
    expect(dashboard.store.get(b.id).state).toBe("rejected");
  });

  it("reverts a deployed version into a new draft, and says what it left", async () => {
    await start();
    const changed = sampleConfig();
    changed.roles.lead.persona = "Lead carefully.";
    const second = deployVersion(changed);

    const response = await dashboard.post(`/settings/versions/${String(second)}/revert`);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/versions/3?conflicts=0");
    expect(dashboard.store.get(3).document.roles.lead.persona).toBe("Lead the work.");
    expect((await dashboard.get("/settings/versions/3?conflicts=2")).html).toContain(
      "2 changes were left as they are",
    );
  });

  it("answers 409 for a transition the version's state does not allow", async () => {
    await start();
    const draft = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "o",
      message: "d",
      parentId: 1,
    });
    dashboard.store.reject(draft.id);
    const path = `/settings/versions/${String(draft.id)}`;

    const response = await dashboard.post(`${path}/approve`);

    expect(response.status).toBe(409);
    expect(await response.text()).toContain(`href="${path}"`);
  });

  it("deploys an approved version through the deploy hook, and approval deploys too", async () => {
    await start({}, true);
    const draft = { document: sampleConfig(), author: "o", message: "d", parentId: 1 };
    const first = dashboard.store.createVersion(draft);
    const second = dashboard.store.createVersion(draft);
    dashboard.store.approve(first.id);

    expect((await dashboard.get(`/settings/versions/${String(first.id)}`)).html).toContain(
      'popovertarget="deploy-version">Deploy</button>',
    );
    const response = await dashboard.post(`/settings/versions/${String(first.id)}/deploy`);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/settings/versions/${String(first.id)}`);
    expect(deployed).toEqual([first.id]);

    dashboard.store.reject(second.id);
    const next = dashboard.store.createVersion({ ...draft, parentId: first.id });
    await dashboard.post(`/settings/versions/${String(next.id)}/approve`);
    expect(deployed).toEqual([first.id, next.id]);
  });

  it("reports a failed deploy after approval in the sidebar, without the error text", async () => {
    dashboard = await startDashboard({
      deploy: () =>
        Promise.reject(
          new Error("git push failed: token ghp_secret", { cause: new Error("exit 128") }),
        ),
    });
    const draft = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "o",
      message: "d",
      parentId: 1,
    });

    const approved = await dashboard.post(`/settings/versions/${String(draft.id)}/approve`);
    await dashboard.deploysSettled();
    const location = approved.headers.get("location") ?? "";
    const page = (await dashboard.get(location)).html;

    expect(location).toBe(`/settings/versions/${String(draft.id)}`);
    expect(page).toContain(`v${String(draft.id)} deploy failed`);
    expect(page).not.toContain("ghp_secret");
  });

  it("answers approving and deploying before the deploy finishes", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const started: number[] = [];
    dashboard = await startDashboard({
      deploy: (id) => {
        started.push(id);
        return held.then(() => ({}));
      },
    });
    const draft = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "o",
      message: "d",
      parentId: 1,
    });

    const approved = await dashboard.post(`/settings/versions/${String(draft.id)}/approve`);
    const twice = await dashboard.post(`/settings/versions/${String(draft.id)}/approve`);
    const deploy = await dashboard.post(`/settings/versions/${String(draft.id)}/deploy`);

    expect(approved.status).toBe(303);
    expect(twice.status).toBe(303);
    expect(deploy.status).toBe(303);
    expect(dashboard.store.get(draft.id).state).toBe("approved");
    expect((await dashboard.get(`/settings/versions/${String(draft.id)}`)).html).toContain(
      `Deploying v${String(draft.id)}`,
    );
    release();
    await dashboard.deploysSettled();
    expect(started).toEqual([draft.id]);
  });

  it("says in the sidebar when a deploy did not reach the factory's Hermes", async () => {
    dashboard = await startDashboard({ deploy: () => Promise.resolve({ hermesError: "no sync" }) });
    const draft = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "o",
      message: "d",
      parentId: 1,
    });

    await dashboard.post(`/settings/versions/${String(draft.id)}/approve`);
    await dashboard.deploysSettled();

    expect((await dashboard.get("/")).html).toContain("not applied on the host");
  });

  it("answers 404 for a version that does not exist", async () => {
    await start();

    expect((await dashboard.get("/settings/versions/99")).status).toBe(404);
    expect((await dashboard.post("/settings/versions/99/approve")).status).toBe(404);
    expect((await dashboard.get("/api/config/versions/99")).status).toBe(404);
  });

  it("serves versions and diffs as JSON", async () => {
    await start();
    const headers = { cookie: dashboard.cookie };

    const list = (await (
      await fetch(`${dashboard.base}/api/config/versions`, { headers })
    ).json()) as { id: number }[];
    const one = (await (
      await fetch(`${dashboard.base}/api/config/versions/1`, { headers })
    ).json()) as { version: { id: number }; diff: unknown[] };

    expect(list.map((version) => version.id)).toEqual([1]);
    expect(one.version.id).toBe(1);
    expect(one.diff.length).toBeGreaterThan(0);
  });

  it.each([
    ["GET", "/settings"],
    ["GET", "/settings/versions/1"],
    ["POST", "/settings/json"],
    ["POST", "/settings/versions/1/revert"],
    ["POST", "/settings/repo"],
  ])("redirects %s %s to the login page without a session", async (method, path) => {
    await start();

    const response = await fetch(`${dashboard.base}${path}`, { method, redirect: "manual" });

    expect(response.status).toBe(303);
    // A page asked for returns there after sign-in; a form post cannot be replayed, so it goes home.
    expect(response.headers.get("location")).toBe(
      method === "GET" ? `/login?next=${encodeURIComponent(path)}` : "/login",
    );
  });

  it("rejects the config API without a session", async () => {
    await start();

    expect((await fetch(`${dashboard.base}/api/config/versions`)).status).toBe(401);
  });
});

describe("Saving a config that did not change", () => {
  it.each([
    ["/settings", "/settings/factory", FACTORY_FIELDS],
    ["/settings/models", "/settings/models", MODEL_FIELDS],
  ])("creates no version from %s and says nothing changed", async (tab, action, fields) => {
    await start({}, true);

    const response = await dashboard.post(action, { ...fields, deploy: "on" });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${tab}?unchanged=1`);
    expect(dashboard.store.count()).toBe(1);
    expect(deployed).toEqual([]);
    const { html } = await dashboard.get(`${tab}?unchanged=1`);
    expect(html).toContain("Nothing to save");
    expect(html).toContain("No version was created.");
  });

  it("creates no version from an instructions page that saves the same text and skills", async () => {
    await start();

    const response = await dashboard.post("/settings/agents/lead", {
      parentId: "1",
      text: "Lead the work.",
      message: "Only a message",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/agents/lead?unchanged=1");
    expect(dashboard.store.count()).toBe(1);
  });

  it("creates no version from JSON that differs only in key order and spacing", async () => {
    await start();
    const current = dashboard.store.get(1).document;
    const reordered = Object.fromEntries(Object.entries(current).reverse());

    const response = await dashboard.post("/settings/json", {
      parentId: "1",
      message: "Same",
      document: JSON.stringify(reordered),
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/json?unchanged=1");
    expect(dashboard.store.count()).toBe(1);
    expect((await dashboard.get("/settings/json?unchanged=1")).html).toContain("Nothing to save");
  });

  it("still saves a config that changed", async () => {
    await start();

    const response = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "6",
    });

    expect(response.headers.get("location")).toBe("/settings/versions/2");
    expect(dashboard.store.count()).toBe(2);
  });

  it.each([
    ["/settings", "Save settings"],
    ["/settings/models", "Save coding models"],
    ["/settings/agents/lead", "Save instructions"],
    ["/settings/json", "Save as a draft"],
  ])("marks the save button on %s to wait for a change", async (path, label) => {
    await start();

    const { html } = await dashboard.get(path);

    const button = new RegExp(`<button [^>]*>${label}</button>`).exec(html)?.[0] ?? "";
    expect(button).toContain('data-unchanged="Nothing to save: this is the same as version 1."');
    expect(button).toContain('data-unchanged-ignore="deploy message"');
    expect(html).toContain('<script src="/assets/unchanged.js" defer></script>');
  });

  it("leaves the save button on for a refused form, which already differs from the version", async () => {
    await start();

    const refused = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      "limits.threads": "lots",
    });
    const html = await refused.text();

    expect(refused.status).toBe(400);
    expect(html).toMatch(/<button type="submit" class="primary">Save settings<\/button>/);
  });

  it("serves the script that turns a save button off until something changes", async () => {
    await start();

    const response = await fetch(`${dashboard.base}/assets/unchanged.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
  });
});

describe("Version page buttons that would do nothing", () => {
  function changedConfig(): FactoryConfig {
    const changed = sampleConfig();
    changed.roles.lead.persona = "Lead carefully.";
    return changed;
  }

  it("turns Revert off, and says why, for a version that changed nothing", async () => {
    await start({}, true);
    const id = deployVersion();

    const { html } = await dashboard.get(`/settings/versions/${String(id)}`);

    expect(html).toContain(
      '<button type="button" popovertarget="revert-version" disabled title="Nothing to revert: reverting this version would change nothing.">Revert</button>',
    );
  });

  it("turns Revert off for a version whose changes were already undone", async () => {
    await start();
    const second = deployVersion(changedConfig());
    deployVersion(sampleConfig(), second);

    const { html } = await dashboard.get(`/settings/versions/${String(second)}`);

    expect(html).toMatch(/popovertarget="revert-version" disabled title="Nothing to revert/);
  });

  it("keeps Revert on for a version whose revert would change the config", async () => {
    await start();
    const second = deployVersion(changedConfig());

    const { html } = await dashboard.get(`/settings/versions/${String(second)}`);

    expect(html).toContain('<button type="button" popovertarget="revert-version">Revert</button>');
  });

  it("refuses a revert posted for a version whose revert would change nothing, and creates no draft", async () => {
    await start();
    const second = deployVersion(changedConfig());
    deployVersion(sampleConfig(), second);
    const before = dashboard.store.count();

    const response = await dashboard.post(`/settings/versions/${String(second)}/revert`);

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("would change nothing");
    expect(dashboard.store.count()).toBe(before);
  });

  it("turns Deploy again off while that version's deploy is already under way", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    dashboard = await startDashboard({ deploy: () => held.then(() => ({})) });

    await dashboard.post("/settings/versions/1/deploy");
    const busy = (await dashboard.get("/settings/versions/1")).html;
    release();
    await dashboard.deploysSettled();
    const done = (await dashboard.get("/settings/versions/1")).html;

    expect(busy).toContain(
      '<button type="button" popovertarget="deploy-version" disabled title="Version 1 is deploying now.">Deploy again</button>',
    );
    expect(done).toContain(
      '<button type="button" popovertarget="deploy-version">Deploy again</button>',
    );
  });
});
