import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigValidationError, normalizeConfig, validateConfig } from "../src/config/document.js";
import {
  DEFAULT_RESOURCE_ALERTS,
  deployedResourceAlerts,
  resourceAlertSettings,
  type ResourceAlertSettings,
} from "../src/config/resource-alerts.js";
import { ConfigStore } from "../src/config/store.js";
import { TaskStore } from "../src/factory/tasks.js";
import type { HostReadings } from "../src/host-health.js";
import { Messaging } from "../src/messaging.js";
import { ResourceAlerts } from "../src/resource-alerts.js";
import { type Database, openStore } from "../src/store.js";
import { sampleConfig } from "./config/fixtures.js";

const DISCORD_TOKEN = `${"M".repeat(24)}.${"G".repeat(6)}.${"x".repeat(27)}`;
const USER = "284102345871466496";
const CHANNEL = "1234567890123456789";
const NOW = new Date("2026-11-25T12:00:00Z");
const GIB = 1024 ** 3;

let root: string;
let db: Database;
let tasks: TaskStore;
let sent: string[];
let messaging: Messaging;
let host: HostReadings;
let thresholds: ResourceAlertSettings;

function hostWith(use: { disk?: number; memory?: number; load?: number }): HostReadings {
  return {
    name: "anvil",
    os: "Ubuntu 26.04",
    cores: 4,
    load: { oneMinute: 0, fiveMinutes: use.load ?? 0.4, fifteenMinutes: 0 },
    memory: {
      totalBytes: 100 * GIB,
      freeBytes: (100 - (use.memory ?? 50)) * GIB,
      usedBytes: (use.memory ?? 50) * GIB,
      usedPercent: use.memory ?? 50,
    },
    disk: {
      totalBytes: 100 * GIB,
      freeBytes: (100 - (use.disk ?? 50)) * GIB,
      usedPercent: use.disk ?? 50,
    },
    uptimeSeconds: 1000,
    addresses: null,
    ioPressure: null,
  };
}

function alerts(): ResourceAlerts {
  return new ResourceAlerts({
    db,
    tasks,
    thresholds: () => thresholds,
    host: () => host,
    now: () => NOW,
  });
}

function addWorker(id: string, label: string, resources: unknown, at = "2026-11-25T11:45:00.000Z") {
  const facts =
    resources === undefined
      ? null
      : JSON.stringify({ at, os: { name: null, version: null }, arch: null, tools: {}, resources });
  db.prepare(
    `INSERT INTO workers (environment_id, label, enabled, facts, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'x', 'x')`,
  ).run(id, label, facts);
}

function setWorkerDisk(id: string, usedPercent: number): void {
  const facts = JSON.stringify({
    at: "2026-11-25T11:45:00.000Z",
    os: { name: null, version: null },
    arch: null,
    tools: {},
    resources: {
      cpu: null,
      memory: null,
      disk: { totalBytes: 100 * GIB, freeBytes: (100 - usedPercent) * GIB },
    },
  });
  db.prepare("UPDATE workers SET facts = ? WHERE environment_id = ?").run(facts, id);
}

/** Checks the machines, then runs the chat's alert pass, and returns what it posted. */
async function pass(monitor = alerts()): Promise<string[]> {
  const before = sent.length;
  monitor.check();
  await messaging.sendAlerts();
  return sent.slice(before);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "hephaestus-resource-alerts-"));
  mkdirSync(join(root, "profiles", "communicator"), { recursive: true });
  writeFileSync(join(root, "profiles", "communicator", ".env"), "");
  db = openStore(":memory:");
  tasks = new TaskStore(db);
  sent = [];
  messaging = new Messaging({
    root,
    run: (_args, options) => {
      if (options?.input !== undefined) sent.push(options.input);
      return Promise.resolve("");
    },
    restartGateway: () => Promise.resolve(),
    db,
    tasks,
    dashboardUrl: () => "http://dashboard.test/",
  });
  await messaging.connect("discord", { token: DISCORD_TOKEN, users: USER, status: CHANNEL });
  messaging.setAlerts(true);
  host = hostWith({});
  thresholds = structuredClone(DEFAULT_RESOURCE_ALERTS);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  db.close();
});

describe("ResourceAlerts", () => {
  it("alerts once per crossing, sends a recovery notice, and alerts again on a new crossing", async () => {
    expect(await pass()).toEqual([]);

    host = hostWith({ disk: 92.4 });
    expect(await pass()).toEqual([
      "Hephaestus: Disk on the host is at 92.4% used, at or above the 90% threshold.\nhttp://dashboard.test/",
    ]);
    host = hostWith({ disk: 95 });
    expect(await pass()).toEqual([]);

    host = hostWith({ disk: 85 });
    expect(await pass()).toEqual([
      "Hephaestus: Disk on the host is back under the 90% threshold, at 85% used.\nhttp://dashboard.test/",
    ]);
    expect(await pass()).toEqual([]);

    host = hostWith({ disk: 91 });
    expect(await pass()).toEqual([
      "Hephaestus: Disk on the host is at 91% used, at or above the 90% threshold.\nhttp://dashboard.test/",
    ]);
  });

  it("shows each alert and recovery in Needs you as a notification", () => {
    host = hostWith({ memory: 97 });
    alerts().check();
    host = hostWith({ memory: 40 });
    alerts().check();

    expect(tasks.notifications().map((item) => [item.taskId, item.text])).toEqual([
      [null, "Memory on the host is back under the 90% threshold, at 40% used."],
      [null, "Memory on the host is at 97% used, at or above the 90% threshold."],
    ]);
  });

  it("counts a value at the threshold as crossed, and recovers only below it", async () => {
    host = hostWith({ disk: 90 });
    expect(await pass()).toHaveLength(1);
    expect(await pass()).toEqual([]);
    host = hostWith({ disk: 89.9 });
    expect(await pass()).toEqual([
      "Hephaestus: Disk on the host is back under the 90% threshold, at 89.9% used.\nhttp://dashboard.test/",
    ]);
  });

  it("keeps what crossed across a restart, so it neither alerts again nor misses the recovery", async () => {
    host = hostWith({ disk: 93 });
    expect(await pass(alerts())).toHaveLength(1);

    expect(await pass(alerts())).toEqual([]);
    host = hostWith({ disk: 60 });
    expect(await pass(alerts())).toEqual([
      "Hephaestus: Disk on the host is back under the 90% threshold, at 60% used.\nhttp://dashboard.test/",
    ]);
  });

  it("alerts on a worker by its label, and passes over a worker with no stats yet", async () => {
    addWorker("env-1", "Build box", undefined);
    addWorker("env-2", "Mac mini", {
      cpu: { load: { oneMinute: 9, fiveMinutes: 5, fifteenMinutes: 1 }, cores: 2 },
      memory: { totalBytes: 10 * GIB, availableBytes: 0.5 * GIB },
      disk: null,
    });
    thresholds.workers.cpuPercent = 200;

    expect(await pass()).toEqual([
      "Hephaestus: Memory on Mac mini is at 95% used, at or above the 90% threshold.\nhttp://dashboard.test/",
      "Hephaestus: Load average on Mac mini is at 250% (5-minute load average per core), at or above the 200% threshold.\nhttp://dashboard.test/",
    ]);
  });

  it("neither alerts nor recovers on a worker whose stats went stale", async () => {
    addWorker("env-1", "Build box", {});
    setWorkerDisk("env-1", 96);
    expect(await pass()).toHaveLength(1);

    db.prepare("UPDATE workers SET facts = json_set(facts, '$.at', ?)").run(
      "2026-11-25T09:00:00.000Z",
    );
    expect(await pass()).toEqual([]);

    setWorkerDisk("env-1", 96);
    expect(await pass()).toEqual([]);
  });

  it("uses the workers' thresholds for workers and the host's for the host", async () => {
    thresholds.host.diskPercent = 95;
    thresholds.workers.diskPercent = 80;
    host = hostWith({ disk: 92 });
    addWorker("env-1", "Build box", {});
    setWorkerDisk("env-1", 85);

    expect(await pass()).toEqual([
      "Hephaestus: Disk on Build box is at 85% used, at or above the 80% threshold.\nhttp://dashboard.test/",
    ]);
  });

  it("never alerts on a metric that is off, and drops a crossing when its metric is turned off", async () => {
    thresholds.host.diskPercent = 0;
    host = hostWith({ disk: 100, memory: 95 });
    expect(await pass()).toEqual([
      "Hephaestus: Memory on the host is at 95% used, at or above the 90% threshold.\nhttp://dashboard.test/",
    ]);

    thresholds.host.memoryPercent = 0;
    expect(await pass()).toEqual([]);
    host = hostWith({ memory: 10 });
    expect(await pass()).toEqual([]);

    host = hostWith({ memory: 95 });
    expect(await pass()).toEqual([]);
    thresholds.host.memoryPercent = 90;
    expect(await pass()).toEqual([
      "Hephaestus: Memory on the host is at 95% used, at or above the 90% threshold.\nhttp://dashboard.test/",
    ]);
  });

  it("passes over a machine that is no longer marked as a worker", async () => {
    addWorker("env-1", "Old box", {});
    setWorkerDisk("env-1", 97);
    db.prepare("UPDATE workers SET enabled = 0 WHERE environment_id = 'env-1'").run();

    expect(await pass()).toEqual([]);
  });

  it("sends nothing while alerts are off on the Chat page", async () => {
    messaging.setAlerts(false);
    host = hostWith({ disk: 99 });
    expect(await pass()).toEqual([]);

    messaging.setAlerts(true);
    expect(await pass()).toEqual([]);
    expect(tasks.notifications()).toHaveLength(1);
  });
});

describe("resource alert settings", () => {
  function problems(value: unknown): string[] {
    try {
      validateConfig(normalizeConfig(value));
    } catch (error) {
      if (error instanceof ConfigValidationError) return error.problems;
      throw error;
    }
    return [];
  }

  it("reads a config without them as disk and memory at 90% and CPU off", () => {
    const config = sampleConfig();
    expect(problems(config)).toEqual([]);
    const settings = resourceAlertSettings(
      validateConfig(normalizeConfig(config)).factory.resourceAlerts,
    );
    for (const machine of ["host", "workers"] as const) {
      expect(settings[machine]).toEqual({ diskPercent: 90, memoryPercent: 90, cpuPercent: 0 });
    }
  });

  it("accepts thresholds per machine, 0 for off, and fills in the rest", () => {
    const config = sampleConfig();
    config.factory.resourceAlerts = {
      host: { diskPercent: 80, cpuPercent: 0 },
      workers: { cpuPercent: 300 },
    };
    expect(problems(config)).toEqual([]);
    expect(resourceAlertSettings(config.factory.resourceAlerts)).toEqual({
      host: { diskPercent: 80, memoryPercent: 90, cpuPercent: 0 },
      workers: { diskPercent: 90, memoryPercent: 90, cpuPercent: 300 },
    });
  });

  it("applies the deployed version's thresholds, not a newer draft's or approved version's", () => {
    const store = new ConfigStore(openStore(":memory:"));
    expect(deployedResourceAlerts(store)).toEqual(DEFAULT_RESOURCE_ALERTS);

    const deployedConfig = sampleConfig();
    deployedConfig.factory.resourceAlerts = { host: { diskPercent: 80 } };
    const deployed = store.createVersion({
      document: deployedConfig,
      author: "owner",
      message: "",
    });
    store.approve(deployed.id);
    store.markDeployed(deployed.id);
    for (const approve of [false, true]) {
      const next = sampleConfig();
      next.factory.resourceAlerts = { host: { diskPercent: 50 } };
      const version = store.createVersion({
        document: next,
        author: "owner",
        message: "",
        parentId: deployed.id,
      });
      if (approve) store.approve(version.id);
    }

    expect(deployedResourceAlerts(store).host.diskPercent).toBe(80);
  });

  it("refuses an unknown machine or metric, and a threshold out of range", () => {
    const config = sampleConfig() as unknown as { factory: Record<string, unknown> };
    config.factory.resourceAlerts = {
      laptop: {},
      host: { diskPercent: 101, swapPercent: 5, memoryPercent: 1.5 },
      workers: { cpuPercent: -1 },
    };
    expect(problems(config)).toEqual([
      "factory.resourceAlerts.laptop is not a machine; use host or workers",
      "factory.resourceAlerts.host.diskPercent must be a whole number from 0 to 100",
      "factory.resourceAlerts.host.swapPercent is not a resource metric",
      "factory.resourceAlerts.host.memoryPercent must be a whole number from 0 to 100",
      "factory.resourceAlerts.workers.cpuPercent must be a whole number from 0 to 1000",
    ]);
  });
});
