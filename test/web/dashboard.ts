import type { FactoryPages } from "../../src/web/factory.js";
import type { HostReadings } from "../../src/host-health.js";
import type { Server } from "node:https";
import { TEST_TLS } from "../tls.js";
import type { AddressInfo } from "node:net";
import { Sessions } from "../../src/auth.js";
import { ROLE_NAMES } from "../../src/config/document.js";
import { ConfigStore } from "../../src/config/store.js";
import { analytics } from "../../src/factory/analytics.js";
import { plotData } from "../../src/factory/plot.js";
import { FactoryMcp } from "../../src/factory/mcp.js";
import { ScheduledReports } from "../../src/factory/reports.js";
import { Screener } from "../../src/factory/screener.js";
import { ScriptProposals } from "../../src/factory/script-proposals.js";
import { Suggestions } from "../../src/factory/suggestions.js";
import type { HermesRun } from "../../src/hermes/cli.js";
import { DEFAULT_METRICS } from "../../src/config/metrics.js";
import { readSamples, readSamplesFor } from "../../src/metrics.js";
import { DEFAULT_RESOURCE_ALERTS } from "../../src/config/resource-alerts.js";
import { SESSION_COOKIE, createDashboardServer } from "../../src/server.js";
import { type Database, openStore } from "../../src/store.js";
import type { Environments } from "../../src/t3/adapter.js";
import type { WorkerManager, WorkerView } from "../../src/workers/manager.js";
import { workersRoutes } from "../../src/web/workers.js";
import { cachedEnvironments } from "../../src/t3/origin.js";
import { dashboardRoutes } from "../../src/web/dashboard.js";
import { shellSource } from "../../src/web/shell.js";
import { BackgroundDeploys } from "../../src/web/deploys.js";
import { admissionsFor } from "../../src/web/admissions.js";
import { handoffsFor } from "../../src/web/handoffs.js";
import type { Deploy } from "../../src/web/settings.js";
import { sampleConfig } from "../config/fixtures.js";
import { SHA, harness, pr, type Harness } from "../factory/harness.js";

/** Matches any factory role's name, for pages that must never name one. Built from the role list, so a new role is checked too. */
export const ROLE_NAME = new RegExp(`\\b(${ROLE_NAMES.join("|")})\\b`, "i");

const GIB = 1024 ** 3;

/** What the test dashboard's Host page shows unless a test gives its own reading. */
export const HOST: HostReadings = {
  name: "anvil",
  os: "Ubuntu 26.04",
  cores: 8,
  load: { oneMinute: 0.5, fiveMinutes: 1, fifteenMinutes: 1.5 },
  memory: { totalBytes: 16 * GIB, freeBytes: 4 * GIB, usedBytes: 12 * GIB, usedPercent: 75 },
  disk: { totalBytes: 100 * GIB, freeBytes: 7.6 * GIB, usedPercent: 92.4 },
  uptimeSeconds: 90_000,
  addresses: ["192.0.2.5"],
  ioPressure: null,
};

export const NOW = Date.parse("2026-11-25T12:00:00Z");
const DAY = 86_400_000;

export function linked(expiresInDays = 30): Environments {
  return {
    localEnvironmentId: "local",
    environments: [
      {
        environmentId: "w1",
        label: "worker one",
        reachable: true,
        status: "reachable",
        access: "full-access",
        expiresAt: new Date(NOW + expiresInDays * DAY).toISOString(),
        lastCallFailed: false,
      },
    ],
  };
}

export interface Dashboard {
  base: string;
  cookie: string;
  h: Harness;
  store: ConfigStore;
  mcp: FactoryMcp;
  /** The screener's runs and suggestions, for a test to store a suggestion as a run would. */
  screener: Screener;
  suggestions: Suggestions;
  sessions: Database;
  /** The scheduled reports the Reports tab lists and changes. */
  reports: ScheduledReports;
  get(path: string): Promise<{ status: number; html: string }>;
  post(path: string, fields?: Record<string, string>): Promise<Response>;
  /** Resolves once every background deploy has ended. */
  deploysSettled(): Promise<void>;
  /** Resolves once every background admission has ended. */
  admissionsSettled(): Promise<void>;
  /** Resolves once every background Send to lead has ended. */
  handoffsSettled(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Overrides for the dashboard's `FactoryPages`, spread over the defaults as given,
 * plus shorthands for the pieces the fixture builds or keeps state for.
 */
export type DashboardOptions = Omit<
  Partial<FactoryPages>,
  "workers" | "deploys" | "configRepo" | "setConfigRepo" | "hermesModel"
> & {
  workers?: WorkerView[];
  deploy?: Deploy;
  configRepo?: string;
  hermesModel?: string;
  /** Runs `hermes` for the screener's runs; without it, queued runs wait. */
  screenerHermes?: HermesRun;
};

/**
 * A dashboard on a factory harness, signed in with a session made directly: it stores
 * no password, so it runs no scrypt, and test/server.test.ts covers sign-in itself.
 * Sessions live in a database of their own, so tests can break the factory's.
 */
export async function startDashboard(options: DashboardOptions = {}): Promise<Dashboard> {
  const {
    workers,
    deploy,
    configRepo: initialRepo,
    hermesModel,
    screenerHermes,
    ...pages
  } = options;
  const h = harness();
  const store = new ConfigStore(h.db);
  const first = store.createVersion({ document: sampleConfig(), author: "t", message: "first" });
  store.approve(first.id);
  store.markDeployed(first.id);
  const mcp = new FactoryMcp({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    store,
    events: h.events,
    tokens: () => ({}),
  });
  const screener = new Screener({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    now: () => new Date(NOW),
  });
  const suggestions = new Suggestions({
    db: h.db,
    intake: h.intake,
    github: h.github,
    screener,
    config: () => store.list().find((version) => version.state === "deployed")?.document,
    hermes: () => screenerHermes,
    now: () => new Date(NOW),
  });
  const reports = new ScheduledReports({ db: h.db, now: () => new Date(NOW) });
  const sessions = openStore(":memory:");
  const cookie = `${SESSION_COOKIE}=${new Sessions(sessions).create()}`;
  const deploys = deploy === undefined ? undefined : new BackgroundDeploys(deploy);
  let configRepo = initialRepo;
  const factory: FactoryPages = {
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    events: h.events,
    mcp,
    store,
    suggestions,
    reports,
    scripts: new ScriptProposals({ ...h, now: () => new Date(NOW) }),
    analytics: (query) => analytics(h.db, { ...query, now: new Date(NOW) }),
    plot: (spec) => plotData(h.db, { ...spec, now: new Date(NOW) }),
    metrics: {
      settings: () => DEFAULT_METRICS,
      samples: (source, since, until) => readSamples(h.db, source, since, until),
      samplesFor: (sources, since, until) => readSamplesFor(h.db, sources, since, until),
    },
    ...(workers === undefined ? {} : { workers: { views: () => workers } }),
    environments: { environments: () => Promise.resolve(linked()) },
    ...(deploys === undefined ? {} : { deploys }),
    configRepo: () => configRepo,
    setConfigRepo: (slug) => {
      configRepo = slug;
    },
    hermesModel: () => hermesModel,
    // Fixed readings, so no page test runs systemctl on the machine running the tests.
    host: () => HOST,
    services: () => Promise.resolve({ service: "active", hermesGateway: "active" }),
    now: () => NOW,
    t3WaitMs: 1000,
    ...pages,
  };
  // As the service does, so the sidebar can count from T3's last answer; each request still asks T3 afresh.
  factory.environments = cachedEnvironments(factory.environments, 0);
  const server: Server = createDashboardServer({
    db: sessions,
    instanceId: "test",
    tls: TEST_TLS,
    shell: shellSource(factory),
    routes: [
      ...dashboardRoutes(factory),
      // Worker actions need a real manager, which the Workers tests cover; here the rows only read views.
      ...workersRoutes({
        source: factory.environments,
        now: () => NOW,
        ...(workers === undefined
          ? {}
          : { workers: { manager: { views: () => workers } as unknown as WorkerManager } }),
        t3WaitMs: factory.t3WaitMs,
        usage: factory.usage,
        host: factory.host,
        services: factory.services,
        metrics: factory.metrics,
        thresholds: () => DEFAULT_RESOURCE_ALERTS,
      }),
    ],
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    cookie,
    h,
    store,
    mcp,
    screener,
    suggestions,
    sessions,
    reports,
    get: async (path) => {
      const response = await fetch(`${base}${path}`, { headers: { cookie } });
      return { status: response.status, html: await response.text() };
    },
    post: (path, fields = {}) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
        redirect: "manual",
      }),
    deploysSettled: () => deploys?.settled() ?? Promise.resolve(),
    admissionsSettled: () => admissionsFor(h.intake).settled(),
    handoffsSettled: () => handoffsFor(h.pipeline).settled(),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      // A test may close a database itself, and a suite may close the same dashboard twice.
      for (const db of [sessions, h.db]) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
      }
    },
  };
}

/** The merge gate's reason for a PR that touches an escalation path. */
export const ESCALATION_PATH = "the PR touches an escalation path: .github/workflows/ci.yml";

/** A task escalated to the owner, waiting for approval to merge PR 5 at SHA. */
export function escalatedTask(h: Harness): number {
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 7, title: "Fix <the> parser" }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", {
    workerEnv: "w1",
    startedAt: new Date(NOW).toISOString(),
  });
  h.tasks.transition(id, "Reviewing", "PR #5 at 1111111", { prNumber: 5, headSha: SHA });
  h.tasks.transition(id, "Merging", "approved");
  h.tasks.transition(id, "Escalated", `to the owner: ${ESCALATION_PATH}`, {
    escalatedTo: "owner",
    reason: ESCALATION_PATH,
    ownerAction: "merge",
  });
  h.github.prs.set(5, pr(5, SHA));
  return id;
}

/** A task implementing on w1 with a running implement thread. */
/** Sets the running-thread limit to one, in the deployed config and in the factory's own. */
export function atOneThreadLimit(dashboard: Dashboard): void {
  const document = sampleConfig();
  document.factory.limits.threads = 1;
  const parentId = dashboard.store.list().find((v) => v.state === "deployed")?.id;
  const version = dashboard.store.createVersion({
    document,
    author: "t",
    message: "one thread",
    ...(parentId === undefined ? {} : { parentId }),
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  dashboard.h.config.factory.limits.threads = 1;
}

export function runningTask(h: Harness): number {
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 8, title: "Add a cache" }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", {
    workerEnv: "w1",
    implementer: "codex",
    implementThread: "t-impl",
    startedAt: new Date(NOW).toISOString(),
  });
  h.events.recordThread({
    environmentId: "w1",
    threadId: "t-impl",
    title: "Hephaestus: implement task",
    providerInstanceId: "hephaestus-codex",
    model: "gpt-5.5",
    configVersion: 1,
    taskId: String(id),
    kind: "implement",
  });
  h.events.setStatus("w1", "t-impl", "running");
  h.events.upsertItems("w1", "t-impl", [
    {
      itemId: "i1",
      position: 1,
      type: "user_message",
      status: "completed",
      text: "Brief: add a <cache>",
    },
    { itemId: "i2", position: 2, type: "command", status: "in_progress", text: "npm test" },
  ]);
  return id;
}

/** An issue opened outside Hephaestus, waiting for the owner. */
export async function externalIssue(h: Harness): Promise<number> {
  h.github.issues.set(42, {
    number: 42,
    title: "Crash on <empty> input",
    body: "",
    author: "stranger",
    state: "OPEN",
  });
  await h.intake.poll();
  return 42;
}

/** A worker whose next step is the owner's: Claude is not signed in. */
export function signInWorker(): WorkerView {
  return {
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
    claude: "unknown",
    codex: "unknown",
    runnable: [],
    jobs: { implement: "claude", review: "codex" },
    ready: false,
    blocker: "Sign in Claude.",
    ownerStep: true,
  };
}

/** A worker signed in to both providers and ready for threads. */
export function readyWorker(): WorkerView {
  return {
    ...signInWorker(),
    claude: "signed-in",
    codex: "signed-in",
    ready: true,
    blocker: undefined,
    ownerStep: false,
  };
}

/**
 * A factory with every setup step done, so Home shows its sections and the
 * sidebar its badges, its holds, and the project picker.
 */
export function setUp(): DashboardOptions {
  return {
    configRepo: "octo/hephaestus-config",
    hermesModel: "claude-sonnet-5",
    workers: [readyWorker()],
  };
}

/** The text a reader sees in the html: its tags removed and its entities decoded. */
export function pageText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&middot;", "\u00b7")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
