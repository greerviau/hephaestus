import type { Database } from "better-sqlite3";
import { getMeta, setMeta } from "./meta.js";
import type { GitExec } from "./version-check.js";

/** The branch on origin that update checks, pulls, and builds when the owner chose none. */
export const DEFAULT_UPDATE_BRANCH = "main";
/** The meta key the chosen branch is kept under, so it outlives a restart. */
export const UPDATE_BRANCH_KEY = "update_branch";
const MAX_BRANCH_LENGTH = 200;

/**
 * Why `name` cannot be the update branch, or undefined when it can. The name
 * goes to git as an argument, so on top of git's own ref rules it allows only
 * a plain set of characters and never a leading `-`, which git would read as
 * an option.
 */
export function branchProblem(name: string): string | undefined {
  if (name === "") return "Enter a branch name.";
  if (name.length > MAX_BRANCH_LENGTH) {
    return `A branch name is at most ${String(MAX_BRANCH_LENGTH)} characters.`;
  }
  if (name.startsWith("-")) return "A branch name cannot start with -.";
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) {
    return "A branch name may use only letters, digits, and . _ / -";
  }
  if (name === "HEAD") return "HEAD is not a branch name.";
  if (
    name.includes("..") ||
    name.includes("//") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.split("/").some((part) => part.startsWith("."))
  ) {
    return `${name} is not a valid git branch name.`;
  }
  return undefined;
}

/** The branch update uses: the saved one, or main when none is saved or the saved one is not valid. */
export function updateBranchOf(db: Database): string {
  const saved = getMeta(db, UPDATE_BRANCH_KEY);
  return saved !== undefined && branchProblem(saved) === undefined ? saved : DEFAULT_UPDATE_BRANCH;
}

/** The ls-remote arguments that list `branch` on origin. */
export function lsRemoteArgs(branch: string): string[] {
  return ["ls-remote", "--heads", "origin", `refs/heads/${branch}`];
}

/**
 * Whether ls-remote output lists `branch` itself. ls-remote matches its pattern
 * against the end of each ref, so refs/heads/gone also lists a branch named
 * refs/heads/gone, whose full ref is refs/heads/refs/heads/gone.
 */
export function listsBranch(output: string, branch: string): boolean {
  const ref = `refs/heads/${branch}`;
  return output.split("\n").some((line) => line.split("\t")[1]?.trim() === ref);
}

/** Whether origin has `branch`. Throws when origin cannot be asked. */
export async function originHasBranch(exec: GitExec, branch: string): Promise<boolean> {
  return listsBranch(await exec(lsRemoteArgs(branch)), branch);
}

/** The update branch setting the Update page shows and saves. */
export class UpdateBranchSetting {
  constructor(
    private readonly options: {
      db: Database;
      exec: GitExec;
      /** Checks the new branch at once, so the page shows its state rather than the old one's. */
      changed: () => Promise<void>;
    },
  ) {}

  current(): string {
    return updateBranchOf(this.options.db);
  }

  /** Saves `raw`, trimmed, when it names a branch origin has. Resolves with why not, or undefined once saved. */
  async save(raw: string): Promise<string | undefined> {
    const name = raw.trim();
    const problem = branchProblem(name);
    if (problem !== undefined) return problem;
    if (name === this.current()) return `Update already uses ${name}.`;
    let exists: boolean;
    try {
      exists = await originHasBranch(this.options.exec, name);
    } catch (error) {
      return `Could not ask origin whether it has ${name}: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!exists) return `origin has no branch named ${name}. Nothing was changed.`;
    setMeta(this.options.db, UPDATE_BRANCH_KEY, name);
    await this.options.changed();
    return undefined;
  }
}
