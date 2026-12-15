import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "../store.js";
import { projectKey, type ProjectConfig } from "../config/document.js";
import { getMeta, setMeta } from "../meta.js";

const PAUSED_KEY = "factory_paused";
/** The repos paused on their own, as a JSON array in the config's spelling. */
const PAUSED_PROJECTS_KEY = "factory_paused_projects";

/** The note on a board task a pause parked, which the lead reads when the task comes back. */
export function pauseParkNote(reason: string): string {
  return `${reason} Hephaestus parked this task and hands it back when the pause ends.`;
}

/**
 * The factory's pause and each project's own pause. While one holds, no task thread starts or
 * resumes, and no background job starts work that spends tokens: a factory-wide job checks the
 * factory's pause, and a job for one project checks that project's too. Work already running
 * finishes.
 */
export class FactoryPause {
  constructor(
    private readonly options: {
      db: Database;
      /** The deployed config's projects. */
      projects: () => Record<string, ProjectConfig> | undefined;
      /**
       * A file that exists exactly while the factory is paused, which the gate of the roles'
       * Hermes cron jobs reads as each job falls due. Written only once its folder exists.
       */
      marker?: string;
      /** Called after either pause changes, so the Hermes board follows at once. */
      changed?: () => void;
    },
  ) {}

  paused(): boolean {
    return getMeta(this.options.db, PAUSED_KEY) === "1";
  }

  setPaused(paused: boolean): void {
    setMeta(this.options.db, PAUSED_KEY, paused ? "1" : "0");
    this.syncMarker();
    this.options.changed?.();
  }

  /** Brings the marker in line with the factory's pause, as after a sync that created its folder. */
  syncMarker(): void {
    const { marker } = this.options;
    if (marker === undefined || !existsSync(dirname(marker))) return;
    if (this.paused()) writeFileSync(marker, "", { mode: 0o600 });
    else rmSync(marker, { force: true });
  }

  /**
   * The factory projects paused on their own, in the config's spelling. A project's pause is
   * apart from the factory's, so resuming the factory leaves it paused.
   */
  pausedProjects(): string[] {
    const projects = this.options.projects();
    const stored = JSON.parse(
      getMeta(this.options.db, PAUSED_PROJECTS_KEY) ?? "[]",
    ) as readonly string[];
    const keys = stored.flatMap((repo) => projectKey(projects, repo) ?? []);
    return [...new Set(keys)].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Pauses or resumes one factory project and returns the projects paused after it. A repo that
   * is not a factory project is refused, and nothing changes.
   */
  setProjectPaused(repo: string, paused: boolean): string[] {
    const key = projectKey(this.options.projects(), repo);
    if (key === undefined) throw new Error(`${repo} is not a factory project.`);
    const others = this.pausedProjects().filter((name) => name !== key);
    const next = paused ? [...others, key].sort((a, b) => a.localeCompare(b)) : others;
    setMeta(this.options.db, PAUSED_PROJECTS_KEY, JSON.stringify(next));
    this.options.changed?.();
    return next;
  }

  /** Why nothing new may start for `repo`, or for the whole factory with no repo, if a pause holds it. */
  pausedBecause(repo?: string): string | undefined {
    return this.check()(repo);
  }

  /** The pauses as they stand now, read once, for a pass that checks many repos. */
  check(): (repo?: string) => string | undefined {
    if (this.paused()) return () => "The factory is paused.";
    const projects = this.options.projects();
    const paused = new Set(this.pausedProjects());
    return (repo) => {
      if (repo === undefined) return undefined;
      const key = projectKey(projects, repo);
      return key !== undefined && paused.has(key) ? `The project ${key} is paused.` : undefined;
    };
  }
}
