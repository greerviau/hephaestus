import { isDeepStrictEqual } from "node:util";
import { type Database, transaction } from "../store.js";
import { defineOwn, getAt, setAt } from "./diff.js";
import {
  ConfigValidationError,
  normalizeConfig,
  projectFor,
  validateConfig,
  type FactoryConfig,
  type ProjectConfig,
} from "./document.js";
import type { ConfigStore, ConfigVersion } from "./store.js";

/**
 * The parts of factory the settings store holds, which a save applies at once. Config versions
 * leave them out; the rest of factory, such as threadSkills, stays in versions.
 */
const STORED_FACTORY = [
  "limits",
  "providerReserves",
  "workers",
  "accounts",
  "models",
  "setup",
  "triageAlertMinutes",
  "suggestions",
  "research",
  "resourceAlerts",
  "metrics",
] as const;

/**
 * The setting that holds the factory projects: each project's policy, audits, and t3Title,
 * keyed by repo. A project's skills stay in versions, so the settings never hold them.
 */
const PROJECTS_KEY = "projects";

/** Every key the migration copies from versions, outermost first. */
const STORED_KEYS = [...STORED_FACTORY.map((name) => `factory.${name}`), PROJECTS_KEY];

/** Where a setting was saved from. */
type SettingAuthor = "dashboard" | "chat";

/** One saved setting change, as the audit log keeps it. */
interface SettingChange {
  id: number;
  key: string;
  author: SettingAuthor;
  /** The value the setting had before, from the settings or else the deployed version; undefined when it had none. */
  before: unknown;
  after: unknown;
  changedAt: string;
}

/** A setting key or value the config refuses; problems are the config validation's own words. */
export class SettingValidationError extends Error {
  constructor(
    readonly key: string,
    readonly problems: string[],
  ) {
    super(`Invalid setting ${key}: ${problems.join("; ")}`);
  }
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * The config path a key names. A key is projects, or a dotted path into one of the stored parts
 * of factory, such as factory.limits.threads, so a setting replaces one part of the config.
 */
function settingPath(key: string): string[] {
  if (key === PROJECTS_KEY) return [PROJECTS_KEY];
  const path = key.split(".");
  if (
    path.length < 2 ||
    path[0] !== "factory" ||
    !STORED_FACTORY.includes(path[1] as never) ||
    !path.every((part) => SEGMENT.test(part))
  ) {
    throw new SettingValidationError(key, [
      `a setting key is projects or a dotted path under ${STORED_FACTORY.map((name) => `factory.${name}`).join(", ")}, such as factory.limits.threads`,
    ]);
  }
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The projects as the settings hold them: each project without its skills. */
function storedProjects(projects: unknown): unknown {
  if (!isRecord(projects)) return projects;
  const stored: Record<string, unknown> = {};
  for (const [repo, project] of Object.entries(projects)) {
    if (!isRecord(project)) {
      defineOwn(stored, repo, project);
      continue;
    }
    const rest = { ...project };
    Reflect.deleteProperty(rest, "skills");
    defineOwn(stored, repo, rest);
  }
  return stored;
}

/** A value read from a config at path, as the settings hold it. */
function stored(path: string[], value: unknown): unknown {
  return path.length === 1 && path[0] === PROJECTS_KEY ? storedProjects(value) : value;
}

/**
 * Sets a saved setting in a config. The projects setting decides which projects exist, and each
 * keeps the skills its version gives it, never ones the value brings from another version.
 */
function place(document: Record<string, unknown>, path: string[], value: unknown): void {
  const setting = stored(path, value);
  if (!(path.length === 1 && path[0] === PROJECTS_KEY && isRecord(setting))) {
    setAt(document, path, setting);
    return;
  }
  const versioned = document.projects as Record<string, ProjectConfig> | undefined;
  const projects: Record<string, unknown> = {};
  for (const [repo, project] of Object.entries(setting)) {
    const skills = projectFor(versioned, repo)?.skills;
    defineOwn(
      projects,
      repo,
      skills === undefined || !isRecord(project) ? project : { ...project, skills },
    );
  }
  document.projects = projects;
}

/**
 * A config built on a version's shown config, given back the skills of each project the version
 * holds but the projects setting hides, such as a removed one, so a version saved from it keeps
 * them. A skill the config no longer has leaves the hidden project too.
 */
export function withVersionedSkills(
  versioned: FactoryConfig,
  config: FactoryConfig,
): FactoryConfig {
  const hidden = Object.entries(versioned.projects).filter(
    ([repo, project]) => !Object.hasOwn(config.projects, repo) && project.skills !== undefined,
  );
  if (hidden.length === 0) return config;
  const document = structuredClone(config);
  for (const [repo, project] of hidden) {
    const skills = (project.skills ?? []).filter((skill) => Object.hasOwn(document.skills, skill));
    defineOwn(document.projects, repo, { ...project, skills });
  }
  return document;
}

/**
 * A config without the parts the settings store holds, as a config version keeps it: factory
 * without its stored parts, and only the projects that load skills, each with only its skills.
 */
export function versionedConfig(config: unknown): unknown {
  if (!isRecord(config)) return config;
  const copy = structuredClone(config);
  if (isRecord(copy.factory)) {
    for (const name of STORED_FACTORY) Reflect.deleteProperty(copy.factory, name);
  }
  if (isRecord(copy.projects)) {
    const projects: Record<string, unknown> = {};
    for (const [repo, project] of Object.entries(copy.projects)) {
      if (isRecord(project) && project.skills !== undefined) {
        defineOwn(projects, repo, { skills: project.skills });
      }
    }
    copy.projects = projects;
  }
  return copy;
}

interface Row {
  key: string;
  value: string;
}

interface ChangeRow {
  id: number;
  key: string;
  author: SettingAuthor;
  old_value: string | null;
  new_value: string;
  changed_at: string;
}

/**
 * Factory settings that a save writes and applies at once, kept in the state database apart from
 * config versions. A save creates no version, writes nothing to the config repo, and starts no
 * worker deploy, so it never waits on one. Each save adds an entry to the settings audit log.
 */
export class SettingsStore {
  constructor(
    private readonly db: Database,
    private readonly configs: ConfigStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Validates the value for the key with the config's own rules, against the deployed version with
   * every saved setting applied, then saves it and records who saved it. Throws
   * SettingValidationError, and saves nothing, when the config would be invalid.
   */
  save({ key, value, author }: { key: string; value: unknown; author: SettingAuthor }): unknown {
    const path = settingPath(key);
    // One write transaction reads the value before and writes the new one, so concurrent saves
    // from other connections each log the value the one before them left.
    return transaction(this.db, () => this.write(key, path, value, author), { immediate: true });
  }

  /**
   * Saves each stored part the given config sets differently from the settings in force, as a
   * single save does, in one transaction, so a form that edits several parts saves all of them or none.
   * Returns the keys it saved.
   */
  saveFrom({ config, author }: { config: FactoryConfig; author: SettingAuthor }): string[] {
    return transaction(
      this.db,
      () => {
        const before = this.config();
        const changed = STORED_KEYS.filter((key) => {
          const path = key.split(".");
          return !isDeepStrictEqual(
            stored(path, getAt(before, path)),
            stored(path, getAt(config, path)),
          );
        });
        for (const key of changed) {
          const path = key.split(".");
          this.write(key, path, getAt(config, path), author);
        }
        return changed;
      },
      { immediate: true },
    );
  }

  private write(key: string, path: string[], value: unknown, author: SettingAuthor): unknown {
    if (value === undefined) throw new SettingValidationError(key, [`${key} needs a value`]);
    const before = this.config();
    const document = structuredClone(before) as unknown as Record<string, unknown>;
    place(document, path, value);
    let valid: FactoryConfig;
    try {
      valid = validateConfig(normalizeConfig(document));
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        throw new SettingValidationError(key, error.problems);
      }
      throw error;
    }
    const saved = stored(path, getAt(valid, path));
    const old = stored(path, getAt(before, path));
    const at = this.now().toISOString();
    // A saved setting inside this one is part of the value just saved, so it goes.
    this.db.prepare("DELETE FROM settings WHERE key > ? AND key < ?").run(`${key}.`, `${key}/`);
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(saved), at);
    this.db
      .prepare(
        `INSERT INTO setting_changes (key, author, old_value, new_value, changed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(key, author, old === undefined ? null : JSON.stringify(old), JSON.stringify(saved), at);
    return saved;
  }

  /**
   * The id of the newest saved change, or 0 before any, which a form carries so its save can tell
   * that a setting changed since the form was loaded.
   */
  stamp(): number {
    const row = this.db.prepare("SELECT MAX(id) AS id FROM setting_changes").get() as {
      id: number | null;
    };
    return row.id ?? 0;
  }

  /** Every saved setting by key, for a backup. */
  exportSettings(): Record<string, unknown> {
    const rows = this.db.prepare("SELECT key, value FROM settings ORDER BY key").all() as Row[];
    const settings: Record<string, unknown> = {};
    for (const row of rows) defineOwn(settings, row.key, JSON.parse(row.value));
    return settings;
  }

  /**
   * Loads a backup's settings into an empty settings store, as they were saved. Throws, and loads
   * nothing, when a key is not a setting or the store already holds settings.
   */
  importSettings(settings: Record<string, unknown>): void {
    transaction(this.db, () => {
      const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM settings").get() as { n: number };
      if (n > 0) throw new Error("Restore needs an empty settings store.");
      const insert = this.db.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
      );
      const at = this.now().toISOString();
      for (const [key, value] of Object.entries(settings)) {
        settingPath(key);
        insert.run(key, JSON.stringify(value), at);
      }
    });
  }

  /** A saved setting's value, or undefined when none is saved under the key. */
  get(key: string): unknown {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      { value: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value);
  }

  /** The config with every saved setting in place, an outer key before the keys inside it. */
  apply(config: FactoryConfig): FactoryConfig {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as Row[];
    const document = structuredClone(config) as unknown as Record<string, unknown>;
    const paths = rows.map((row) => ({ path: row.key.split("."), value: row.value }));
    paths.sort((a, b) => a.path.length - b.path.length);
    for (const { path, value } of paths) place(document, path, JSON.parse(value));
    return document as unknown as FactoryConfig;
  }

  /**
   * The deployed version with every saved setting in place, which factory threads and the
   * service's loops run under; undefined before the first deploy.
   */
  deployed(): ConfigVersion | undefined {
    return this.withSettings(this.configs.deployed());
  }

  /** The version edits build on, with every saved setting in place. */
  current(): ConfigVersion | undefined {
    return this.withSettings(this.configs.current());
  }

  /** The deployed version, or an empty config before the first deploy, with the saved settings. */
  config(): FactoryConfig {
    const base =
      this.configs.deployed()?.document ??
      (normalizeConfig({ projects: {}, roles: {}, instructions: {}, skills: {} }) as FactoryConfig);
    return this.apply(base);
  }

  /**
   * Copies each stored part the settings do not hold yet from the deployed version, or before the
   * first deploy from the version edits build on, so settings that versions held keep their
   * values. A part a version leaves out is saved as its default. Running it again copies nothing.
   * Returns the keys it copied.
   */
  adopt(): string[] {
    return transaction(
      this.db,
      () => {
        const version = this.configs.deployed() ?? this.configs.current();
        if (version === undefined) return [];
        const saved = new Set(
          (this.db.prepare("SELECT key FROM settings").all() as { key: string }[]).map(
            (row) => row.key,
          ),
        );
        const at = this.now().toISOString();
        const insert = this.db.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
        );
        const copied: string[] = [];
        for (const key of STORED_KEYS.filter((each) => !saved.has(each))) {
          const path = key.split(".");
          insert.run(key, JSON.stringify(stored(path, getAt(version.document, path)) ?? {}), at);
          copied.push(key);
        }
        return copied;
      },
      { immediate: true },
    );
  }

  /** A version with every saved setting in place. */
  withSettings(version: ConfigVersion | undefined): ConfigVersion | undefined {
    return version === undefined
      ? undefined
      : { ...version, document: this.apply(version.document) };
  }

  /** The settings audit log, newest first, of one key when a key is given. */
  changes({ key, limit = 100 }: { key?: string; limit?: number } = {}): SettingChange[] {
    const columns = "id, key, author, old_value, new_value, changed_at";
    const rows = (
      key === undefined
        ? this.db
            .prepare(`SELECT ${columns} FROM setting_changes ORDER BY id DESC LIMIT ?`)
            .all(limit)
        : this.db
            .prepare(
              `SELECT ${columns} FROM setting_changes WHERE key = ? ORDER BY id DESC LIMIT ?`,
            )
            .all(key, limit)
    ) as ChangeRow[];
    return rows.map((row) => ({
      id: row.id,
      key: row.key,
      author: row.author,
      before: row.old_value === null ? undefined : (JSON.parse(row.old_value) as unknown),
      after: JSON.parse(row.new_value) as unknown,
      changedAt: row.changed_at,
    }));
  }
}
