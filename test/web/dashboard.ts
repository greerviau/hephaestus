import type { FactoryPages } from "../../src/web/factory.js";
import type { HostReadings } from "../../src/host-health.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hashPassword, writePasswordHash } from "../../src/auth.js";
import { ROLE_NAMES } from "../../src/config/document.js";
import { ConfigStore } from "../../src/config/store.js";
import { analytics } from "../../src/factory/analytics.js";
import { FactoryMcp } from "../../src/factory/mcp.js";
import { Screener } from "../../src/factory/screener.js";
import { Suggestions } from "../../src/factory/suggestions.js";
import type { HermesRun } from "../../src/hermes/cli.js";
import { DEFAULT_METRICS } from "../../src/config/metrics.js";
import { readSamples } from "../../src/metrics.js";
import { createDashboardServer } from "../../src/server.js";
import { type Database, openStore } from "../../src/store.js";
import type { Environments } from "../../src/t3/adapter.js";
import type { WorkerView } from "../../src/workers/manager.js";
import { workersRoutes, type EnvironmentSource } from "../../src/web/workers.js";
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
  cores: 8,
  load: { oneMinute: 0.5, fiveMinutes: 1, fifteenMinutes: 1.5 },
  memory: { totalBytes: 16 * GIB, freeBytes: 4 * GIB, usedBytes: 12 * GIB, usedPercent: 75 },
  disk: { totalBytes: 100 * GIB, freeBytes: 7.6 * GIB, usedPercent: 92.4 },
  uptimeSeconds: 90_000,
  service: "active",
  hermesGateway: "active",
};

export const PASSWORD = "correct horse battery";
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

export interface DashboardOptions {
  environments?: EnvironmentSource;
  workers?: WorkerView[];
  deploy?: Deploy;
  t3WaitMs?: number;
  admitWaitMs?: number;
  sendWaitMs?: number;
  github?: { repos(): Promise<string[]>; canonicalName(repo: string): Promise<string> };
  configRepo?: string;
  hermesModel?: string;
  messaging?: FactoryPages["messaging"];
  usage?: FactoryPages["usage"];
  model?: FactoryPages["model"];
  updater?: FactoryPages["updater"];
  updating?: FactoryPages["updating"];
  version?: FactoryPages["version"];
  updateBranch?: FactoryPages["updateBranch"];
  evidence?: FactoryPages["evidence"];
  host?: FactoryPages["host"];
  metrics?: FactoryPages["metrics"];
  /** Runs `hermes` for the screener's runs; without it, queued runs wait. */
  screenerHermes?: HermesRun;
}

/** A dashboard on a factory harness. Sessions live in a database of their own, so tests can break the factory's. */
export async function startDashboard(options: DashboardOptions = {}): Promise<Dashboard> {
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
    hermes: () => options.screenerHermes,
    now: () => new Date(NOW),
  });
  const sessions = openStore(":memory:");
  writePasswordHash(sessions, hashPassword(PASSWORD));
  const workers = options.workers;
  const deploys = options.deploy === undefined ? undefined : new BackgroundDeploys(options.deploy);
  let configRepo = options.configRepo;
  const factory: FactoryPages = {
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    events: h.events,
    mcp,
    store,
    suggestions,
    analytics: (query) => analytics(h.db, { ...query, now: new Date(NOW) }),
    metrics: options.metrics ?? {
      settings: () => DEFAULT_METRICS,
      samples: (source, since, until) => readSamples(h.db, source, since, until),
    },
    ...(workers === undefined ? {} : { workers: { views: () => workers } }),
    environments: options.environments ?? { environments: () => Promise.resolve(linked()) },
    ...(deploys === undefined ? {} : { deploys }),
    ...(options.github === undefined ? {} : { github: options.github }),
    configRepo: () => configRepo,
    setConfigRepo: (slug) => {
      configRepo = slug;
    },
    ...(options.messaging === undefined ? {} : { messaging: options.messaging }),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.updater === undefined ? {} : { updater: options.updater }),
    ...(options.updating === undefined ? {} : { updating: options.updating }),
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.updateBranch === undefined ? {} : { updateBranch: options.updateBranch }),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
    hermesModel: () => options.hermesModel,
    // A fixed reading, so no page test runs systemctl on the machine running the tests.
    host: options.host ?? (() => HOST),
    now: () => NOW,
    t3WaitMs: options.t3WaitMs ?? 1000,
    ...(options.admitWaitMs === undefined ? {} : { admitWaitMs: options.admitWaitMs }),
    ...(options.sendWaitMs === undefined ? {} : { sendWaitMs: options.sendWaitMs }),
  };
  const server: Server = createDashboardServer({
    db: sessions,
    instanceId: "test",
    shell: shellSource(factory),
    routes: [
      ...dashboardRoutes(factory),
      // Without worker setup, which needs a real manager; the Workers tests cover that.
      ...workersRoutes(factory.environments, () => NOW, undefined, options.t3WaitMs ?? 1000),
    ],
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const login = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: "manual",
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return {
    base,
    cookie,
    h,
    store,
    mcp,
    screener,
    suggestions,
    sessions,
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
  h.tasks.transition(id, "Escalated", "the PR touches .github/workflows/ci.yml", {
    escalatedTo: "owner",
    reason: "The PR touches .github/workflows/ci.yml",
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
