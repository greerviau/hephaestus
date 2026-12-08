import { type Database, transaction } from "../store.js";
import { getAt, setAt } from "./diff.js";
import {
  ConfigValidationError,
  normalizeConfig,
  validateConfig,
  type FactoryConfig,
} from "./document.js";
import type { ConfigStore } from "./store.js";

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
 * The config path a key names. A key is a dotted path under factory, such as
 * factory.limits.threads, so a setting replaces one part of the factory settings.
 */
function settingPath(key: string): string[] {
  const path = key.split(".");
  if (path.length < 2 || path[0] !== "factory" || !path.every((part) => SEGMENT.test(part))) {
    throw new SettingValidationError(key, [
      "a setting key is a dotted path under factory, such as factory.limits.threads",
    ]);
  }
  return path;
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
    if (value === undefined) throw new SettingValidationError(key, [`${key} needs a value`]);
    // One write transaction reads the value before and writes the new one, so concurrent saves
    // from other connections each log the value the one before them left.
    return transaction(
      this.db,
      () => {
        const before = this.effective();
        const document = structuredClone(before) as unknown as Record<string, unknown>;
        setAt(document, path, value);
        let valid: FactoryConfig;
        try {
          valid = validateConfig(normalizeConfig(document));
        } catch (error) {
          if (error instanceof ConfigValidationError) {
            throw new SettingValidationError(key, error.problems);
          }
          throw error;
        }
        const saved = getAt(valid, path);
        const old = getAt(before, path);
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
          .run(
            key,
            author,
            old === undefined ? null : JSON.stringify(old),
            JSON.stringify(saved),
            at,
          );
        return saved;
      },
      { immediate: true },
    );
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
    for (const { path, value } of paths) setAt(document, path, JSON.parse(value));
    return document as unknown as FactoryConfig;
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

  /** The deployed version, or an empty config before the first deploy, with the saved settings. */
  private effective(): FactoryConfig {
    const base =
      this.configs.deployed()?.document ??
      (normalizeConfig({ projects: {}, roles: {}, instructions: {}, skills: {} }) as FactoryConfig);
    return this.apply(base);
  }
}
