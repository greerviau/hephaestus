import { exec } from "./exec.js";
import { originHasBranch } from "./update-branch.js";

/** Runs git in the service's checkout and resolves with its output. */
export type GitExec = (args: string[]) => Promise<string>;

const GIT_TIMEOUT_MS = 60_000;

/** Runs git in `root`; exec turns off its credential prompt, so a fetch that needs them fails at once. */
export function gitIn(root: string, git: string): GitExec {
  return async (args) => {
    try {
      return (await exec(git, ["-C", root, ...args], { timeoutMs: GIT_TIMEOUT_MS })).stdout;
    } catch (error) {
      throw new Error(`git ${args.join(" ")} failed: ${(error as Error).message}`, {
        cause: error,
      });
    }
  };
}

class MissingBranch extends Error {}

/** What the last check found, for the branch it checked. */
interface VersionState {
  commit: string;
  /** The update branch on origin that `behind` and `upToDate` are about. */
  branch: string;
  /** How many commits the branch has that the running commit lacks, when the check worked. */
  behind?: number;
  /** Whether update would change nothing: the checkout is on the branch, at its tip. */
  upToDate?: boolean;
  /** The branch's commit on origin, when the check worked. */
  tip?: string;
  /** When the last check that worked ended, as ISO 8601. */
  checkedAt?: string;
  /** Set when origin has no branch by that name. */
  missing?: boolean;
  /** The newest of the commits `behind` counts, newest first, when git could list them. */
  commits?: NewCommit[];
}

/** A commit the update branch has that the running commit lacks. */
export interface NewCommit {
  sha: string;
  /** When it was committed, as ISO 8601. */
  date: string;
  title: string;
}

/** How many new commits the Update page lists; the count says how many more there are. */
const LISTED_COMMITS = 20;

/** Thrown by `check` while another check of the update branch runs. */
export class CheckRunningError extends Error {
  constructor() {
    super("A check for updates is already running.");
  }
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
  /** How many checks run or wait now, scheduled or asked for. */
  private checking = 0;
  /** Settles when the last queued check ends; two fetches of one ref at once make git fail one. */
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly options: { exec: GitExec; branch: () => string; now?: () => number },
  ) {}

  /** Fetches the branch every time, so the caller's interval sets how soon a new commit shows. */
  async refresh(): Promise<void> {
    const outcome = await this.compare();
    if ("error" in outcome) {
      if (this.commit === undefined) return;
      const { branch } = outcome;
      this.keep(
        branch,
        outcome.error instanceof MissingBranch ? { branch, missing: true } : { branch },
      );
      return;
    }
    this.keep(outcome.found.branch, outcome.found);
  }

  /**
   * The check the Update page asks for: the same fetch and comparison as `refresh`, except a
   * failure rejects with why and keeps what the last check found. It refuses while one runs.
   */
  async check(): Promise<void> {
    if (this.checking > 0) throw new CheckRunningError();
    const outcome = await this.compare();
    if ("error" in outcome) {
      if (outcome.error instanceof MissingBranch) {
        throw new Error(`origin has no branch named ${outcome.branch}.`, { cause: outcome.error });
      }
      throw outcome.error;
    }
    this.keep(outcome.found.branch, outcome.found);
  }

  /** The running commit and, when the last check was of the update branch, what it found. */
  state(): VersionState | undefined {
    if (this.commit === undefined) return undefined;
    const branch = this.options.branch();
    return this.found?.branch === branch
      ? { commit: this.commit, ...this.found }
      : { commit: this.commit, branch };
  }

  private keep(branch: string, found: Omit<VersionState, "commit">): void {
    // A check of a branch the owner has since changed away from says nothing about the new one.
    if (this.options.branch() === branch) this.found = found;
  }

  /** Queues a check of the update branch, read when the check starts, after any check before it. */
  private compare(): Promise<
    { found: Omit<VersionState, "commit"> } | { branch: string; error: unknown }
  > {
    this.checking += 1;
    const run = this.queue.then(async () => {
      const branch = this.options.branch();
      try {
        return { found: await this.fetchAndCompare(branch) };
      } catch (error) {
        return { branch, error };
      }
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.checking -= 1;
    });
  }

  /** Fetches `branch` from origin and compares it with the running commit. Throws when git fails. */
  private async fetchAndCompare(branch: string): Promise<Omit<VersionState, "commit">> {
    const { exec } = this.options;
    // Read once: update moves the checkout before it restarts the service.
    this.commit ??= (await exec(["rev-parse", "HEAD"])).trim();
    const commit = this.commit;
    // Detached or unreadable leaves it empty, which matches no branch.
    this.running ??= await exec(["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
      (out) => out.trim(),
      () => "",
    );
    const remote = `refs/remotes/origin/${branch}`;
    // fetch, like ls-remote, also takes a ref that only ends in the branch's name, so ask first.
    if (!(await originHasBranch(exec, branch))) throw new MissingBranch();
    await exec(["fetch", "--quiet", "origin", `+refs/heads/${branch}:${remote}`]);
    const count = (await exec(["rev-list", "--count", `${commit}..${remote}`])).trim();
    const tip = (await exec(["rev-parse", remote])).trim();
    const checkedAt = new Date((this.options.now ?? Date.now)()).toISOString();
    if (!/^\d+$/.test(count)) throw new Error(`git rev-list gave no count: ${count}`);
    const behind = Number(count);
    const commits = behind === 0 ? undefined : await newCommits(exec, `${commit}..${remote}`);
    return {
      branch,
      behind,
      // On another branch, update switches even when nothing is newer, unless it is at the tip.
      upToDate: this.running === branch ? behind === 0 : tip === commit,
      tip,
      checkedAt,
      ...(commits === undefined ? {} : { commits }),
    };
  }
}

/** The newest commits in `range`, or undefined when git cannot list them, which leaves the count. */
async function newCommits(exec: GitExec, range: string): Promise<NewCommit[] | undefined> {
  let out: string;
  try {
    out = await exec(["log", "--format=%H%x1f%cI%x1f%s", "-n", String(LISTED_COMMITS), range]);
  } catch {
    return undefined;
  }
  return out
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha = "", date = "", title = ""] = line.split("\x1f");
      return { sha, date, title };
    });
}
