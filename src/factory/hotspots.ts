import { repoKey } from "../config/document.js";
/** One of the newest commits on a project's default branch. */
export interface CommitChange {
  /** A merge commit, whose changes its other parents' commits already list. */
  merge: boolean;
  /** The files it changed; empty for a merge commit, which is not read. */
  files: string[];
  /** GitHub stopped listing its files before the end. */
  truncated: boolean;
}

export interface ChangeHistorySource {
  /** The newest commits on the default branch, at most count, each with the files it changed. */
  recentChanges(repo: string, count: number): Promise<CommitChange[]>;
}

/** How many of the newest default-branch commits the hotspots read. */
export const HOTSPOT_COMMITS = 100;

/** How long one project's hotspots are kept before GitHub is read again. */
const CACHE_MS = 24 * 60 * 60_000;

const MAX_FILES = 40;
const MAX_PAIRS = 30;

/** A commit wider than this, such as a mass rename or reformat, pairs files that share no concept. */
const MAX_PAIRED_FILES = 30;

interface Hotspots {
  repo: string;
  /** When GitHub was read, as an ISO time. */
  read_at: string;
  /** The commits read, merge commits included. */
  commits: number;
  merge_commits: number;
  /** Commits that changed too many files to count their pairs. */
  wide_commits: number;
  /** Commits whose file list GitHub cut, so some of their files are not counted. */
  truncated_commits: number;
  /** The files changed most often, with how many commits changed each. */
  files: { path: string; commits: number }[];
  /** The file pairs changed together most often, in two commits or more. */
  pairs: { files: [string, string]; commits: number }[];
}

/**
 * Each project's change hotspots: per-file churn and the file pairs that change together over the
 * newest default-branch commits. A project is read from GitHub at most once a day.
 */
export class ChangeHotspots {
  private readonly cache = new Map<string, { at: number; result: Promise<Hotspots> }>();

  constructor(
    private readonly source: ChangeHistorySource,
    private readonly now: () => Date,
  ) {}

  read(repo: string): Promise<Hotspots> {
    const key = repoKey(repo);
    const at = this.now();
    const kept = this.cache.get(key);
    if (kept !== undefined && at.getTime() - kept.at < CACHE_MS) return kept.result;
    const result = this.source
      .recentChanges(repo, HOTSPOT_COMMITS)
      .then((commits) => hotspots(repo, at, commits));
    this.cache.set(key, { at: at.getTime(), result });
    // A failed read is dropped, so the next call reads GitHub again.
    result.catch(() => {
      if (this.cache.get(key)?.result === result) this.cache.delete(key);
    });
    return result;
  }
}

function hotspots(repo: string, at: Date, commits: readonly CommitChange[]): Hotspots {
  const churn = new Map<string, number>();
  const pairs = new Map<string, number>();
  let wide = 0;
  for (const commit of commits) {
    const files = [...new Set(commit.files)].sort();
    for (const file of files) churn.set(file, (churn.get(file) ?? 0) + 1);
    if (files.length > MAX_PAIRED_FILES) {
      wide++;
      continue;
    }
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const pair = JSON.stringify([files[i], files[j]]);
        pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
      }
    }
  }
  const byCount = (a: [string, number], b: [string, number]): number =>
    b[1] - a[1] || a[0].localeCompare(b[0]);
  return {
    repo,
    read_at: at.toISOString(),
    commits: commits.length,
    merge_commits: commits.filter((commit) => commit.merge).length,
    wide_commits: wide,
    truncated_commits: commits.filter((commit) => commit.truncated).length,
    files: [...churn]
      .sort(byCount)
      .slice(0, MAX_FILES)
      .map(([path, count]) => ({ path, commits: count })),
    pairs: [...pairs]
      .filter(([, count]) => count > 1)
      .sort(byCount)
      .slice(0, MAX_PAIRS)
      .map(([pair, count]) => ({ files: JSON.parse(pair) as [string, string], commits: count })),
  };
}
