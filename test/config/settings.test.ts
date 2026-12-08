import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingValidationError, SettingsStore } from "../../src/config/settings.js";
import { ConfigStore } from "../../src/config/store.js";
import { type Database, openStore } from "../../src/store.js";
import { BackgroundDeploys } from "../../src/web/deploys.js";
import { sampleConfig } from "./fixtures.js";

let db: Database;
let configs: ConfigStore;
let settings: SettingsStore;
let clock: Date;

beforeEach(() => {
  db = openStore(":memory:");
  clock = new Date("2026-12-08T09:00:00Z");
  configs = new ConfigStore(db);
  settings = new SettingsStore(db, configs, () => clock);
});

function deploy(document = sampleConfig()): number {
  const version = configs.createVersion({ document, author: "install", message: "First" });
  configs.approve(version.id);
  configs.markDeployed(version.id);
  return version.id;
}

describe("settings", () => {
  it("saves a valid value and applies it at once, with no version", () => {
    deploy();

    const saved = settings.save({ key: "factory.limits.threads", value: 7, author: "dashboard" });

    expect(saved).toBe(7);
    expect(settings.get("factory.limits.threads")).toBe(7);
    expect(settings.apply(sampleConfig()).factory.limits.threads).toBe(7);
    expect(configs.count()).toBe(1);
    expect(configs.deployed()?.document.factory.limits.threads).toBe(4);
  });

  it("refuses an invalid value with the config's own words and saves nothing", () => {
    deploy();

    const save = () =>
      settings.save({ key: "factory.limits.threads", value: -1, author: "dashboard" });

    expect(save).toThrow(SettingValidationError);
    expect(save).toThrow(
      "Invalid setting factory.limits.threads: factory.limits.threads must be a whole number of 0 or more",
    );
    expect(settings.get("factory.limits.threads")).toBeUndefined();
    expect(settings.changes()).toEqual([]);
  });

  it("checks a value against the deployed version's other parts", () => {
    deploy();

    expect(() =>
      settings.save({ key: "factory.threadSkills", value: ["missing"], author: "chat" }),
    ).toThrow("factory.threadSkills names unknown skill missing");
    expect(
      settings.save({ key: "factory.threadSkills", value: ["triage"], author: "chat" }),
    ).toEqual(["triage"]);
  });

  it("refuses a key outside the factory settings", () => {
    expect(() => settings.save({ key: "skills.triage", value: {}, author: "chat" })).toThrow(
      "Invalid setting skills.triage: a setting key is a dotted path under factory",
    );
    expect(() => settings.save({ key: "factory", value: {}, author: "chat" })).toThrow(
      SettingValidationError,
    );
  });

  it("saves before the first version is deployed", () => {
    expect(settings.save({ key: "factory.suggestions", value: false, author: "dashboard" })).toBe(
      false,
    );
    expect(settings.changes()[0]).toMatchObject({ before: true, after: false });
  });

  it("logs who saved each change, with the value before and after", () => {
    deploy();

    settings.save({ key: "factory.limits.threads", value: 6, author: "dashboard" });
    clock = new Date("2026-12-08T09:05:00Z");
    settings.save({ key: "factory.limits.threads", value: 8, author: "chat" });
    settings.save({ key: "factory.triageAlertMinutes", value: 10, author: "chat" });

    expect(settings.changes()).toEqual([
      {
        id: 3,
        key: "factory.triageAlertMinutes",
        author: "chat",
        before: 30,
        after: 10,
        changedAt: "2026-12-08T09:05:00.000Z",
      },
      {
        id: 2,
        key: "factory.limits.threads",
        author: "chat",
        before: 6,
        after: 8,
        changedAt: "2026-12-08T09:05:00.000Z",
      },
      {
        id: 1,
        key: "factory.limits.threads",
        author: "dashboard",
        before: 4,
        after: 6,
        changedAt: "2026-12-08T09:00:00.000Z",
      },
    ]);
    expect(settings.changes({ key: "factory.limits.threads", limit: 1 }).map((c) => c.id)).toEqual([
      2,
    ]);
  });

  it("lets a setting saved later win over one inside or around it", () => {
    deploy();

    settings.save({ key: "factory.limits.threads", value: 9, author: "dashboard" });
    settings.save({
      key: "factory.limits",
      value: { ...sampleConfig().factory.limits, threads: 2 },
      author: "dashboard",
    });
    expect(settings.get("factory.limits.threads")).toBeUndefined();
    expect(settings.apply(sampleConfig()).factory.limits.threads).toBe(2);

    settings.save({ key: "factory.limits.threads", value: 5, author: "dashboard" });
    expect(settings.apply(sampleConfig()).factory.limits.threads).toBe(5);
    expect(settings.changes()[0]).toMatchObject({ before: 2, after: 5 });
  });

  it("saves while a version deploys, and starts no deploy or version of its own", async () => {
    deploy();
    let finish = (): void => undefined;
    const run = vi.fn(
      () =>
        new Promise<{ hermesError?: string }>((resolve) => {
          finish = () => {
            resolve({});
          };
        }),
    );
    const deploys = new BackgroundDeploys(run);
    const second = configs.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "Second",
      parentId: 1,
    });
    configs.approve(second.id);
    deploys.start(second.id);
    expect(deploys.newest()).toBe(second.id);

    settings.save({ key: "factory.limits.threads", value: 3, author: "dashboard" });
    settings.save({ key: "factory.limits.startsPerDay", value: 20, author: "chat" });

    expect(settings.apply(sampleConfig()).factory.limits).toMatchObject({
      threads: 3,
      startsPerDay: 20,
    });
    expect(configs.count()).toBe(2);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await deploys.settled();
  });
});

describe("settings from two connections", () => {
  let directory: string | undefined;
  const opened: Database[] = [];

  afterEach(() => {
    for (const connection of opened.splice(0)) connection.close();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("saves both of two saves at once and logs each value before as the other left it", async () => {
    directory = mkdtempSync(join(tmpdir(), "hephaestus-settings-"));
    const path = join(directory, "state.db");
    const stores = [openStore(path), openStore(path)].map((connection) => {
      opened.push(connection);
      return new SettingsStore(connection, new ConfigStore(connection));
    });
    const [first, second] = stores as [SettingsStore, SettingsStore];

    await Promise.all([
      Promise.resolve().then(() =>
        first.save({ key: "factory.limits.threads", value: 5, author: "dashboard" }),
      ),
      Promise.resolve().then(() =>
        second.save({ key: "factory.limits.threads", value: 6, author: "chat" }),
      ),
      Promise.resolve().then(() =>
        second.save({ key: "factory.suggestions", value: false, author: "chat" }),
      ),
    ]);

    expect(first.get("factory.limits.threads")).toBe(6);
    expect(first.get("factory.suggestions")).toBe(false);
    const threads = first.changes({ key: "factory.limits.threads" });
    expect(threads.map((change) => [change.before, change.after])).toEqual([
      [5, 6],
      [4, 5],
    ]);
  });
});
