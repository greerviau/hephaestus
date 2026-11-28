import { execFile } from "node:child_process";
import { originHasBranch } from "./update-branch.js";

/** Runs git in the service's checkout and resolves with its output. */
export type GitExec = (args: string[]) => Promise<string>;

const GIT_TIMEOUT_MS = 60_000;

/** Runs git in `root` with no prompt for credentials, so a fetch that needs them fails at once. */
export function gitIn(root: string, git: string): GitExec {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        git,
        ["-C", root, ...args],
        { timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
        (error, stdout) => {
          if (error === null) resolve(stdout);
          else reject(new Error(`git ${args.join(" ")} failed: ${error.message}`));
        },
      );
    });
}

class MissingBranch extends Error {}

/** What the last check found, for the branch it checked. */
export interface VersionState {
  commit: string;
  /** The update branch on origin that `behind` and `upToDate` are about. */
  branch: string;
  /** How many commits the branch has that the running commit lacks, when the check worked. */
  behind?: number;
  /** Whether update would change nothing: the checkout is on the branch, at its tip. */
  upToDate?: boolean;
  /** Set when origin has no branch by that name. */
  missing?: boolean;
}

/**
 * The commit the service runs, read once when it starts, and how many commits
 * the update branch on origin has that it lacks. A failed fetch, or a checkout
 * git cannot read, leaves that unknown.
 */
export class VersionCheck {
  private commit: string | undefined;
  private running: string | undefined;
  private found: Omit<VersionState, "commit"> | undefined;
  constructor(private readonly options: { exec: GitExec; branch: () => string }) {}

  /** Fetches the branch every time, so the caller's interval sets how soon a new commit shows. */
  async refresh(): Promise<void> {
    const { exec } = this.options;
    let commit: string;
    try {
      // Read once: update moves the checkout before it restarts the service.
      this.commit ??= (await exec(["rev-parse", "HEAD"])).trim();
      commit = this.commit;
    } catch {
      return;
    }
    // Detached or unreadable leaves it empty, which matches no branch.
    this.running ??= await exec(["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
      (out) => out.trim(),
      () => "",
    );
    const branch = this.options.branch();
    const remote = `refs/remotes/origin/${branch}`;
    let found: Omit<VersionState, "commit">;
    try {
      // fetch, like ls-remote, also takes a ref that only ends in the branch's name, so ask first.
      if (!(await originHasBranch(exec, branch))) throw new MissingBranch();
      await exec(["fetch", "--quiet", "origin", `+refs/heads/${branch}:${remote}`]);
      const count = (await exec(["rev-list", "--count", `${commit}..${remote}`])).trim();
      const tip = (await exec(["rev-parse", remote])).trim();
      found = /^\d+$/.test(count)
        ? {
            branch,
            behind: Number(count),
            // On another branch, update switches even when nothing is newer, unless it is at the tip.
            upToDate: this.running === branch ? Number(count) === 0 : tip === commit,
          }
        : { branch };
    } catch (error) {
      found = error instanceof MissingBranch ? { branch, missing: true } : { branch };
    }
    // A check of a branch the owner has since changed away from says nothing about the new one.
    if (this.options.branch() === branch) this.found = found;
  }

  /** The running commit and, when the last check was of the update branch, what it found. */
  state(): VersionState | undefined {
    if (this.commit === undefined) return undefined;
    const branch = this.options.branch();
    return this.found?.branch === branch
      ? { commit: this.commit, ...this.found }
      : { commit: this.commit, branch };
  }
}
