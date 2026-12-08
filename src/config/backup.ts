import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigStore, ConfigVersion } from "./store.js";
import type { Loop } from "../loops.js";

const BACKUP_FILE = /^config-\d{4}-\d{2}-\d{2}\.json$/;
const DEFAULT_BACKUPS_KEPT = 14;
const BACKUP_HOUR = 3;

interface BackupFile {
  format: "hephaestus-config-backup";
  /** 1 is the only format this code reads and writes. */
  version: number;
  takenAt: string;
  versions: ConfigVersion[];
  /** The saved settings by key, which versions leave out. A backup from before them has none. */
  settings?: Record<string, unknown>;
}

/**
 * Writes every config version and the saved settings to a dated JSON file in the backup folder
 * and deletes all but the newest backups, as many as the caller keeps. The secrets file is not included.
 */
export function backupVersions(
  store: ConfigStore,
  dir: string,
  now: Date,
  keep = DEFAULT_BACKUPS_KEPT,
): string {
  const backup: BackupFile = {
    format: "hephaestus-config-backup",
    version: 1,
    takenAt: now.toISOString(),
    versions: store.exportVersions(),
    settings: store.settings.exportSettings(),
  };
  const path = join(dir, `config-${now.toISOString().slice(0, 10)}.json`);
  if (existsSync(path) && !isBackup(path)) {
    throw new Error(`${path} is not a Hephaestus backup; leaving it in place.`);
  }
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(backup)}\n`, { mode: 0o600 });
  renameSync(temporary, path);

  const backups = readdirSync(dir)
    .filter((name) => BACKUP_FILE.test(name) && isBackup(join(dir, name)))
    .sort();
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    rmSync(join(dir, name));
  }
  return path;
}

function readBackup(file: string): BackupFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<BackupFile>;
    const whole =
      parsed.format === "hephaestus-config-backup" &&
      typeof parsed.version === "number" &&
      typeof parsed.takenAt === "string" &&
      Array.isArray(parsed.versions);
    return whole ? (parsed as BackupFile) : undefined;
  } catch {
    return undefined;
  }
}

/** Only files Hephaestus wrote count toward retention, so others are never deleted. */
function isBackup(file: string): boolean {
  return readBackup(file) !== undefined;
}

/**
 * Restores a backup's versions and settings into an empty store and returns the number of
 * versions loaded. Each version's parent must be an earlier version in the backup.
 */
export function restoreVersions(store: ConfigStore, file: string): number {
  const backup = readBackup(file);
  if (backup === undefined || backup.version !== 1) {
    throw new Error(`${file} is not a Hephaestus config backup this version can read.`);
  }
  const seen = new Set<number>();
  let previous = 0;
  for (const [index, version] of backup.versions.entries()) {
    const parentOk =
      index === 0
        ? version.parentId === null
        : version.parentId !== null && seen.has(version.parentId);
    // Ids must increase, because the next backup lists versions in id order.
    const idOk = Number.isSafeInteger(version.id) && version.id > previous;
    previous = version.id;
    if (!idOk || !parentOk) {
      throw new Error(`${file} has a broken version history at version ${String(version.id)}.`);
    }
    seen.add(version.id);
  }
  store.importVersions(backup.versions);
  if (backup.settings !== undefined) store.settings.importSettings(backup.settings);
  return backup.versions.length;
}

/** The next 03:00 local time after `now`. */
export function nextBackupAt(now: Date): Date {
  const next = new Date(now);
  next.setHours(BACKUP_HOUR, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next;
}

/** Backs up the config store into `dir` at every 03:00 local time. A failed backup is tried the next night. */
export function backupLoop(store: ConfigStore, dir: string): Loop {
  return {
    failure: "Nightly config backup failed",
    every: () => {
      const now = new Date();
      return nextBackupAt(now).getTime() - now.getTime();
    },
    pass: () => {
      backupVersions(store, dir, new Date());
    },
  };
}
