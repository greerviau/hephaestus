import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingValidationError, SettingsStore } from "../../src/config/settings.js";
import type { FactoryConfig } from "../../src/config/document.js";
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
    const own = sampleConfig().factory.models.claude.model;

    expect(() =>
      settings.save({
        key: "factory.models.claude.backup",
        value: { provider: "claude", model: own },
        author: "chat",
      }),
    ).toThrow("factory.models.claude.backup must name another provider or model");
    expect(
      settings.save({
        key: "factory.models.claude.backup",
        value: { provider: "codex", model: "gpt-6.2-sol" },
        author: "chat",
      }),
    ).toEqual({ provider: "codex", model: "gpt-6.2-sol" });
  });

  it("refuses a key outside the stored settings, such as one versions keep", () => {
    for (const key of ["skills.triage", "factory", "factory.threadSkills", "projects.octo"]) {
      expect(() => settings.save({ key, value: {}, author: "chat" })).toThrow(
        `Invalid setting ${key}: a setting key is projects or a dotted path under factory.limits`,
      );
    }
    expect(() => settings.save({ key: "roles", value: {}, author: "chat" })).toThrow(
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

describe("the config the factory runs under", () => {
  it("takes a model and effort change at once, on the version already deployed", () => {
    const id = deploy();

    settings.save({
      key: "factory.models.codex",
      value: { model: "gpt-6.2-sol", effort: "xhigh" },
      author: "dashboard",
    });
    settings.save({
      key: "factory.setup",
      value: { instanceId: "codex", model: "gpt-6.2-sol", effort: "low" },
      author: "dashboard",
    });

    const running = settings.deployed();
    expect(running?.id).toBe(id);
    expect(running?.document.factory.models.codex).toEqual({
      model: "gpt-6.2-sol",
      effort: "xhigh",
    });
    expect(running?.document.factory.setup).toMatchObject({ instanceId: "codex", effort: "low" });
    expect(settings.current()?.document.factory.models.codex.effort).toBe("xhigh");
    expect(configs.count()).toBe(1);
  });
});

describe("the projects setting", () => {
  it("decides which projects exist, and each keeps the skills its version gives it", () => {
    const document = sampleConfig();
    document.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    deploy(document);

    settings.save({
      key: "projects",
      value: {
        "octo/app": { policy: { preset: "yolo", overrides: {} }, t3Title: "App" },
        "octo/new": { policy: { preset: "strict", overrides: {} } },
      },
      author: "dashboard",
    });

    const projects = settings.deployed()?.document.projects;
    expect(projects).toEqual({
      "octo/app": {
        policy: { preset: "yolo", overrides: {} },
        t3Title: "App",
        skills: ["triage"],
      },
      "octo/new": { policy: { preset: "strict", overrides: {} } },
    });
    // The skills stay in the version, so the setting never holds them.
    expect(settings.get("projects")).toEqual({
      "octo/app": { policy: { preset: "yolo", overrides: {} }, t3Title: "App" },
      "octo/new": { policy: { preset: "strict", overrides: {} } },
    });
    expect(configs.count()).toBe(1);

    settings.save({
      key: "projects",
      value: { "octo/new": { policy: { preset: "strict", overrides: {} } } },
      author: "dashboard",
    });
    expect(Object.keys(settings.deployed()?.document.projects ?? {})).toEqual(["octo/new"]);
  });

  it("refuses a project's audit the config refuses, and saves nothing", () => {
    deploy();

    expect(() =>
      settings.save({
        key: "projects",
        value: {
          "octo/app": {
            policy: { preset: "standard", overrides: {} },
            audits: [{ name: "Docs", goal: "", evidence: "x" }],
          },
        },
        author: "chat",
      }),
    ).toThrow(SettingValidationError);
    expect(settings.get("projects")).toBeUndefined();
  });
});

describe("saving several settings from one config", () => {
  it("saves each part that differs, in one go, and logs each", () => {
    deploy();
    const config = settings.config();
    config.factory.limits.threads = 6;
    config.factory.suggestions = false;
    config.factory.models.claude = { ...config.factory.models.claude, effort: "high" };
    config.roles.lead.persona = "Not a setting.";

    const keys = settings.saveFrom({ config, author: "dashboard" });

    expect(keys).toEqual(["factory.limits", "factory.models", "factory.suggestions"]);
    expect(settings.config().factory.limits.threads).toBe(6);
    expect(settings.config().factory.models.claude.effort).toBe("high");
    expect(settings.config().roles.lead.persona).toBe("Lead the work.");
    expect(settings.changes().map((change) => change.key)).toEqual([
      "factory.suggestions",
      "factory.models",
      "factory.limits",
    ]);
    expect(settings.saveFrom({ config, author: "dashboard" })).toEqual([]);
  });

  it("saves none of the parts when one is refused", () => {
    deploy();
    const config = settings.config();
    config.factory.limits.threads = 6;
    config.factory.metrics = { intervalMinutes: 0 };

    expect(() => settings.saveFrom({ config, author: "dashboard" })).toThrow(
      "factory.metrics.intervalMinutes",
    );
    expect(settings.config().factory.limits.threads).toBe(4);
    expect(settings.changes()).toEqual([]);
  });

  it("saves a policy from a shown version whose new project skill has not deployed yet", () => {
    const first = deploy();
    settings.save({
      key: "projects",
      value: { "octo/app": { policy: { preset: "standard", overrides: {} } } },
      author: "dashboard",
    });
    const next = settings.config();
    next.skills.foo = { "SKILL.md": "foo" };
    next.projects["octo/app"] = { policy: { preset: "standard", overrides: {} }, skills: ["foo"] };
    const pending = configs.createVersion({
      document: next,
      author: "dashboard",
      message: "Add a skill",
      parentId: first,
    });
    configs.approve(pending.id);
    const shownVersion = (): FactoryConfig => {
      const shown = settings.withSettings(configs.get(pending.id));
      if (shown === undefined) throw new Error("no pending version");
      return shown.document;
    };
    const shown = shownVersion();
    shown.projects["octo/app"] = { policy: { preset: "strict", overrides: {} }, skills: ["foo"] };

    expect(settings.saveFrom({ config: shown, author: "dashboard" })).toEqual(["projects"]);

    expect(settings.get("projects")).toEqual({
      "octo/app": { policy: { preset: "strict", overrides: {} } },
    });
    expect(settings.deployed()?.document.projects["octo/app"]?.skills).toBeUndefined();
    expect(shownVersion().projects["octo/app"]).toEqual({
      policy: { preset: "strict", overrides: {} },
      skills: ["foo"],
    });
  });
});

describe("versions beside the settings", () => {
  function stored(id: number): Record<string, unknown> {
    const row = db.prepare("SELECT document FROM config_versions WHERE id = ?").get(id) as {
      document: string;
    };
    return JSON.parse(row.document) as Record<string, unknown>;
  }

  it("leaves the settings out of a new version, keeping each project's skills", () => {
    const document = sampleConfig();
    document.factory.limits.threads = 9;
    document.factory.research = { access: "open" };
    document.projects["octo/skilled"] = {
      policy: { preset: "yolo", overrides: {} },
      skills: ["triage"],
      t3Title: "Skilled",
    };

    const id = deploy(document);

    expect(stored(id)).toEqual({
      factory: { threadSkills: [] },
      projects: { "octo/skilled": { skills: ["triage"] } },
      roles: document.roles,
      instructions: document.instructions,
      skills: document.skills,
    });
  });

  it("still loads a version saved with the settings in it, and diffs only what versions keep", () => {
    const first = deploy();
    const old = sampleConfig();
    old.factory.limits.threads = 9;
    old.roles.lead.persona = "Lead carefully.";
    db.prepare(
      `INSERT INTO config_versions (parent_id, state, author, title, message, created_at, document)
       VALUES (?, 'draft', 'owner', '', 'old', ?, ?)`,
    ).run(first, clock.toISOString(), JSON.stringify(old));
    const id = configs.latest()?.id ?? 0;

    expect(configs.get(id).document.factory.limits.threads).toBe(9);
    expect(configs.diff(id)).toEqual([
      { path: ["roles", "lead", "persona"], before: "Lead the work.", after: "Lead carefully." },
    ]);
  });
});

describe("the upgrade migration", () => {
  /** A version as builds before the settings store saved it, with every setting in it. */
  function oldVersion(document: unknown): number {
    db.prepare(
      `INSERT INTO config_versions (parent_id, state, author, title, message, created_at, document)
       VALUES (NULL, 'deployed', 'install', '', 'First', ?, ?)`,
    ).run(clock.toISOString(), JSON.stringify(document));
    return configs.deployed()?.id ?? 0;
  }

  it("copies the deployed version's settings, so nothing the factory runs under changes", () => {
    const document = sampleConfig();
    document.factory.limits.threads = 7;
    document.factory.models.claude = { model: "claude-opus-5-5", effort: "high" };
    document.factory.accounts = {
      shared: { provider: "claude", home: "/srv/claude", workers: ["w1"] },
    };
    document.projects["octo/app"] = {
      policy: { preset: "yolo", overrides: {} },
      skills: ["triage"],
      t3Title: "App",
      audits: [{ name: "Docs", goal: "Docs match the code.", evidence: "A file and line." }],
    };
    oldVersion(document);
    const before = settings.deployed()?.document;

    const copied = settings.adopt();

    expect(copied).toEqual([
      "factory.limits",
      "factory.providerReserves",
      "factory.workers",
      "factory.accounts",
      "factory.models",
      "factory.setup",
      "factory.triageAlertMinutes",
      "factory.suggestions",
      "factory.research",
      "factory.resourceAlerts",
      "factory.metrics",
      "projects",
    ]);
    expect(settings.get("factory.limits.threads")).toBeUndefined();
    expect(settings.get("factory.limits")).toMatchObject({ threads: 7 });
    expect(settings.get("projects")).toEqual({
      "octo/app": {
        policy: { preset: "yolo", overrides: {} },
        t3Title: "App",
        audits: [{ name: "Docs", goal: "Docs match the code.", evidence: "A file and line." }],
      },
    });
    expect(settings.changes()).toEqual([]);

    // A version saved after the upgrade leaves the settings out, and they still apply.
    const next = configs.createVersion({
      document: settings.config(),
      author: "owner",
      message: "After",
      parentId: configs.deployed()?.id ?? 0,
    });
    configs.approve(next.id);
    configs.markDeployed(next.id);
    // A part the old version left out is saved empty, which reads as its defaults.
    expect(settings.deployed()?.document.factory).toEqual({
      ...before?.factory,
      research: {},
      resourceAlerts: {},
      metrics: {},
    });
    expect(settings.deployed()?.document.projects).toEqual(before?.projects);
  });

  it("copies nothing when run again, and keeps a setting saved in between", () => {
    const document = sampleConfig();
    document.factory.limits.threads = 7;
    oldVersion(document);
    settings.adopt();
    settings.save({ key: "factory.limits.threads", value: 3, author: "dashboard" });
    const saved = db.prepare("SELECT key, value FROM settings ORDER BY key").all();

    expect(settings.adopt()).toEqual([]);

    expect(db.prepare("SELECT key, value FROM settings ORDER BY key").all()).toEqual(saved);
    expect(settings.config().factory.limits.threads).toBe(3);
  });

  it("copies from the version edits build on before the first deploy, and from nothing when there is none", () => {
    expect(settings.adopt()).toEqual([]);
    const document = sampleConfig();
    document.factory.suggestions = false;
    const first = configs.createVersion({ document, author: "install", message: "First" });
    configs.approve(first.id);
    db.prepare("UPDATE config_versions SET document = ? WHERE id = ?").run(
      JSON.stringify(document),
      first.id,
    );

    settings.adopt();

    expect(settings.get("factory.suggestions")).toBe(false);
  });
});

/**
 * A module loader for the save workers: it maps a source's .js imports to the .ts files beside
 * them and compiles each .ts file with the TypeScript compiler.
 */
const TS_LOADER = `
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
let ts;
export function initialize({ root }) {
  ts = createRequire(new URL("package.json", root))("typescript");
}
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
    const url = new URL(specifier.replace(/\\.js$/, ".ts"), context.parentURL);
    if (existsSync(url)) return { url: url.href, shortCircuit: true };
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (!url.endsWith(".ts")) return next(url, context);
  const { outputText: source } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return { format: "module", source, shortCircuit: true };
}
`;

/**
 * A worker thread that loads the TypeScript sources through the loader above and makes one save
 * on its own connection. Its clock, which a save reads after it reads the value before, marks
 * that read in the shared flags and waits up to a second for the other worker's, so two saves
 * that could both read before either writes do.
 */
const SAVE_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { register } = require("node:module");
process.removeAllListeners("warning");
register("data:text/javascript," + encodeURIComponent(workerData.loader), {
  data: { root: workerData.root },
});
(async () => {
  const { openStore } = await import(new URL("src/store.ts", workerData.root).href);
  const { ConfigStore } = await import(new URL("src/config/store.ts", workerData.root).href);
  const { SettingsStore } = await import(new URL("src/config/settings.ts", workerData.root).href);
  const flags = new Int32Array(workerData.flags);
  const other = 1 - workerData.index;
  const now = () => {
    Atomics.store(flags, workerData.index, 1);
    Atomics.notify(flags, workerData.index);
    const until = Date.now() + 1000;
    while (Atomics.load(flags, other) === 0 && Date.now() < until) {
      Atomics.wait(flags, other, 0, until - Date.now());
    }
    return new Date();
  };
  const db = openStore(workerData.path);
  // A loaded machine can hold the other save past the store's own wait; the lock order is what counts.
  db.exec("PRAGMA busy_timeout = 60000");
  const settings = new SettingsStore(db, new ConfigStore(db), now);
  parentPort.once("message", () => {
    try {
      const saved = settings.save({ key: "factory.limits.threads", value: workerData.value, author: workerData.author });
      parentPort.postMessage({ saved });
    } catch (error) {
      parentPort.postMessage({ error: String(error) });
    } finally {
      db.close();
    }
  });
  parentPort.postMessage("ready");
})().catch((error) => parentPort.postMessage({ error: String(error) }));
`;

describe("settings from two threads", () => {
  let directory: string | undefined;
  const workers: Worker[] = [];

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("saves both of two overlapping saves while a version deploys, and logs each value before as the other left it", async () => {
    directory = mkdtempSync(join(tmpdir(), "hephaestus-settings-"));
    const path = join(directory, "state.db");
    const host = openStore(path);
    const versions = new ConfigStore(host);
    const first = versions.createVersion({
      document: sampleConfig(),
      author: "install",
      message: "First",
    });
    versions.approve(first.id);
    versions.markDeployed(first.id);
    const second = versions.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "Second",
      parentId: first.id,
    });
    versions.approve(second.id);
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
    deploys.start(second.id);
    const flags = new SharedArrayBuffer(8);
    const root = pathToFileURL(join(import.meta.dirname, "..", "..") + "/").href;
    const saves = [
      { value: 5, author: "dashboard" },
      { value: 6, author: "chat" },
    ].map(({ value, author }, index) => {
      const worker = new Worker(SAVE_WORKER, {
        eval: true,
        workerData: { root, loader: TS_LOADER, path, flags, index, value, author },
      });
      workers.push(worker);
      const next = (): Promise<unknown> =>
        new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
      return { worker, next };
    });
    const ready = await Promise.all(saves.map((save) => save.next()));
    expect(ready).toEqual(["ready", "ready"]);

    const results = Promise.all(saves.map((save) => save.next()));
    for (const save of saves) save.worker.postMessage("go");

    expect(await results).toEqual([{ saved: 5 }, { saved: 6 }]);
    try {
      expect(deploys.newest()).toBe(second.id);
      expect(run).toHaveBeenCalledTimes(1);
      expect(versions.count()).toBe(2);
      const settings = new SettingsStore(host, versions);
      const [later, earlier] = settings.changes({ key: "factory.limits.threads" });
      expect(earlier?.before).toBe(4);
      expect(later?.before).toBe(earlier?.after);
      expect(settings.get("factory.limits.threads")).toBe(later?.after);
      expect([earlier?.author, later?.author].sort()).toEqual(["chat", "dashboard"]);
    } finally {
      finish();
      await deploys.settled();
      host.close();
    }
  }, 90_000);
});

describe("settings tables", () => {
  it("are queried only by SettingsStore, besides the schema", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          path.endsWith(".ts") &&
          /\b(?:FROM|INTO|UPDATE|TABLE)\s+(?:settings|setting_changes)\b/.test(
            readFileSync(path, "utf8"),
          )
        )
          readers.push(path);
      }
    };
    walk("src");
    expect(readers.sort()).toEqual([join("src", "config", "settings.ts"), join("src", "store.ts")]);
  });
});
