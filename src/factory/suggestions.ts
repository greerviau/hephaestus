import { createHash } from "node:crypto";
import type { Database } from "../store.js";
import type { FactoryConfig } from "../config/document.js";
import { HermesTimeoutError, type HermesRun } from "../hermes/cli.js";
import { isRateLimited, type GitHub } from "./github.js";
import { MAX_TREE_DEPTH, isOutside, type Intake, type IssueTreeMember } from "./intake.js";
import { SCREENER_CALL_LIMIT, type Screener, type Suggestion } from "./screener.js";

/** How long one screener run may take before Hephaestus stops it. */
export const SUGGESTION_TIMEOUT_MS = 5 * 60_000;

/** What the owner can do about a run GitHub's rate limit stopped. */
const AFTER_LIMIT = "Suggest again once the limit resets, usually within the hour.";

/** The most of a failed run's error kept as its reason. */
const MAX_REASON = 300;

/**
 * Where an outside issue's suggestion stands: suggestions are off; a run is queued or running
 * and no current suggestion exists; a stored suggestion was made from older text; the last run
 * failed, with the reason; the suggestion is current; or the owner posted its question and
 * nobody has commented since.
 */
export type SuggestionState =
  | { kind: "off" }
  | { kind: "reading" }
  | { kind: "stale"; suggestion: Suggestion }
  | { kind: "failed"; reason: string }
  | { kind: "ready"; suggestion: Suggestion }
  | { kind: "asked"; suggestion: Suggestion; questionUrl: string; askedAt: string };

export interface SuggestionsOptions {
  db: Database;
  intake: Intake;
  github: Pick<GitHub, "readIssue">;
  screener: Screener;
  config: () => FactoryConfig | undefined;
  /** Runs `hermes` against the factory root; undefined while it has no screener profile. */
  hermes: () => HermesRun | undefined;
  now?: () => Date;
}

interface IssueRow {
  repo: string;
  number: number;
  github_updated_at: string | null;
  checked_updated_at: string | null;
  text_hash: string | null;
  tree_hash: string | null;
  suggest_queued_at: string | null;
  suggest_manual: number;
  question_url: string | null;
  question_at: string | null;
  question_comments: number | null;
}

/** An outside issue that waits for the owner, as SQL; Triage lists the same issues. */
const OUTSIDE = "provenance = 'external' AND state = 'awaiting-owner' AND closed = 0";

/**
 * An outside issue that heads a waiting issue tree, as SQL: its parent is not an outside issue
 * that waits too. Each tree is suggested for once, on this issue, as Triage lists it.
 */
const TOP = `${OUTSIDE} AND NOT EXISTS (SELECT 1 FROM issues p
  WHERE p.repo = issues.parent_repo COLLATE NOCASE AND p.number = issues.parent_number
    AND p.provenance = 'external' AND p.state = 'awaiting-owner' AND p.closed = 0)`;

/**
 * Identifies an issue's title, body, and comments, the text a suggestion is made from. GitHub
 * gives at most 100 comments in one read, so the count of all of them is part of it too.
 */
export function issueTextHash(issue: {
  title: string;
  body: string;
  commentCount: number;
  comments: readonly { author: string; body: string }[];
}): string {
  const text = [
    issue.title,
    issue.body,
    issue.commentCount,
    issue.comments.map((each) => [each.author, each.body]),
  ];
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

/** Identifies the text of the issues under a tree's top issue and where each sits; null for none. */
export function treeTextHash(tree: readonly IssueTreeMember[]): string | null {
  if (tree.length === 0) return null;
  const text = tree.map((member) => [
    `${member.repo.toLowerCase()}#${String(member.number)}`,
    `${member.parent.repo.toLowerCase()}#${String(member.parent.number)}`,
    member.state,
    member.title,
    member.body,
  ]);
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

/** The text a tree's suggestion is made from: the top issue's, with its tree's when it has one. */
function suggestionHash(issueHash: string, treeHash: string | null): string {
  if (treeHash === null) return issueHash;
  return createHash("sha256")
    .update(JSON.stringify([issueHash, treeHash]))
    .digest("hex");
}

/**
 * Keeps the suggestion of each waiting issue tree current, on its top issue; an outside issue
 * with no sub-issues is a tree of one. After each intake poll, `sweep` reads each top issue that
 * GitHub changed since it was last read, with its comments, or whose tree's text as intake keeps
 * it changed, and queues a screener run when the text differs from what was read before and from
 * what the stored suggestion was made from, so a label or assignee change starts nothing. Runs go
 * one at a time across the factory, oldest issue first, each a fresh `hermes -p screener chat -q`
 * session given the tree. A run takes its issue off the
 * queue as it starts, and one that fails is not tried again until the issue's text changes or the
 * owner asks.
 */
export class Suggestions {
  private readonly now: () => Date;
  private draining: Promise<void> | undefined;

  constructor(private readonly options: SuggestionsOptions) {
    this.now = options.now ?? (() => new Date());
  }

  enabled(): boolean {
    const config = this.options.config();
    return config !== undefined && config.factory.suggestions;
  }

  /** Ends the runs a stopped Hephaestus left open, so the server answers none of them. */
  recover(): void {
    this.options.screener.recover();
  }

  /** Reads the outside issues GitHub changed since they were last read, then runs what is queued. */
  async sweep(): Promise<void> {
    if (!this.enabled()) return;
    const changed = (
      this.options.db
        .prepare(`SELECT * FROM issues WHERE ${TOP} ORDER BY created_at, number`)
        .all() as IssueRow[]
    ).filter(
      (row) =>
        row.checked_updated_at === null ||
        row.checked_updated_at !== (row.github_updated_at ?? "") ||
        row.tree_hash !== treeTextHash(this.treeOf(row)),
    );
    for (const row of changed) {
      // Suggestions turned off, or the project removed, during the sweep stop further reads.
      if (!this.enabled()) return;
      if (!this.inProject(row.repo)) continue;
      try {
        await this.read(row);
      } catch (error) {
        console.error(`Reading ${row.repo}#${String(row.number)} for its suggestion failed`, error);
      }
    }
    await this.drain();
  }

  /**
   * Queues a run for an issue's tree whatever its text, as Suggest again does, and runs what is
   * queued. An issue under another that waits is suggested for with its tree's top issue.
   */
  async suggestAgain(repo: string, number: number): Promise<void> {
    if (!this.enabled() || !this.inProject(repo)) return;
    ({ repo, number } = this.topOf(repo, number));
    if (!this.inProject(repo)) return;
    this.options.db
      .prepare(
        `UPDATE issues SET suggest_queued_at = coalesce(suggest_queued_at, ?), suggest_manual = 1
         WHERE repo = ? COLLATE NOCASE AND number = ? AND ${OUTSIDE}`,
      )
      .run(this.now().toISOString(), repo, number);
    await this.drain();
  }

  /**
   * Records the question the owner posted on an issue, which marks it Asked, with how many
   * comments the issue has with it: GitHub gives only the first 100 in a read, so a later
   * answer shows only as more of them.
   */
  async recordQuestion(repo: string, number: number, url: string): Promise<void> {
    let comments: number | null = null;
    try {
      comments = (await this.options.github.readIssue(repo, number)).commentCount;
    } catch (error) {
      console.error(`Reading ${repo}#${String(number)} after its question failed`, error);
    }
    this.options.db
      .prepare(
        `UPDATE issues SET question_url = ?, question_at = ?, question_comments = ?
         WHERE repo = ? COLLATE NOCASE AND number = ?`,
      )
      .run(url, this.now().toISOString(), comments, repo, number);
  }

  state(repo: string, number: number): SuggestionState {
    if (!this.enabled()) return { kind: "off" };
    const row = this.row(repo, number);
    const suggestion = this.options.screener.suggestion(repo, number);
    const current = suggestion !== undefined && suggestion.sourceHash === (row?.text_hash ?? null);
    if (row?.suggest_queued_at != null || this.options.screener.running(repo, number)) {
      return suggestion !== undefined && !current
        ? { kind: "stale", suggestion }
        : { kind: "reading" };
    }
    if (suggestion !== undefined && row?.question_url != null && row.question_at !== null) {
      return { kind: "asked", suggestion, questionUrl: row.question_url, askedAt: row.question_at };
    }
    const last = this.options.screener.latestRun(repo, number);
    if (last?.outcome === "failed") {
      return { kind: "failed", reason: last.error ?? "The run ended without a suggestion." };
    }
    if (suggestion === undefined) return { kind: "reading" };
    return current ? { kind: "ready", suggestion } : { kind: "stale", suggestion };
  }

  /**
   * Runs queued issues one at a time until none is left; a call while running joins that run.
   * Work queued just as the last check found none is picked up before the call settles.
   */
  drain(): Promise<void> {
    this.draining ??= this.loop().then(
      (end) => {
        this.draining = undefined;
        return end === "empty" && this.next() !== undefined ? this.drain() : undefined;
      },
      (error: unknown) => {
        this.draining = undefined;
        throw error;
      },
    );
    return this.draining;
  }

  /** The top issue of the waiting tree an outside issue is in: the issue itself when it heads one. */
  private topOf(repo: string, number: number): { repo: string; number: number } {
    let top = { repo, number };
    for (let depth = 0; depth < MAX_TREE_DEPTH; depth++) {
      const parent = this.options.intake.issue(top.repo, top.number)?.parent;
      if (parent === null || parent === undefined) break;
      const above = this.options.intake.issue(parent.repo, parent.number);
      if (above === undefined || !isOutside(above)) break;
      top = { repo: above.repo, number: above.number };
    }
    return top;
  }

  /**
   * The issues under a top issue, which its run is given and its suggestion is made from. An
   * issue that heads a tree of its own is left out, since it gets its own run.
   */
  private treeOf(row: IssueRow): IssueTreeMember[] {
    return this.options.intake
      .tree(row.repo, row.number)
      .filter((member) => member.status !== "own-tree");
  }

  private inProject(repo: string): boolean {
    return Object.keys(this.options.config()?.projects ?? {}).some(
      (key) => key.toLowerCase() === repo.toLowerCase(),
    );
  }

  private async read(row: IssueRow): Promise<void> {
    const detail = await this.options.github.readIssue(row.repo, row.number);
    // The tree is taken after the read, as intake has it when the result is recorded.
    const treeHash = treeTextHash(this.treeOf(row));
    const hash = suggestionHash(issueTextHash(detail), treeHash);
    const made = this.options.screener.suggestion(row.repo, row.number)?.sourceHash ?? null;
    // While the owner's question waits for an answer, the question itself starts no run. More
    // comments than the issue had with it are the answer; without that count, a comment after it.
    const posted = detail.comments.findIndex((comment) => comment.url === row.question_url);
    const answered =
      row.question_at === null ||
      (row.question_comments !== null
        ? detail.commentCount > row.question_comments
        : posted === -1
          ? detail.comments.some((comment) => comment.createdAt > (row.question_at ?? ""))
          : posted < detail.comments.length - 1);
    const changed = answered && hash !== row.text_hash && hash !== made;
    // Text back to what the suggestion was made from needs no run, unless the owner asked.
    const covered = hash === made;
    // A read that GitHub changed the issue during is stale; a newer one records the newer text.
    this.options.db
      .prepare(
        `UPDATE issues SET text_hash = ?, tree_hash = ?, checked_updated_at = ?,
           suggest_queued_at = CASE
             WHEN ? THEN coalesce(suggest_queued_at, ?)
             WHEN ? AND suggest_manual = 0 THEN NULL
             ELSE suggest_queued_at END,
           question_url = CASE WHEN ? THEN NULL ELSE question_url END,
           question_at = CASE WHEN ? THEN NULL ELSE question_at END,
           question_comments = CASE WHEN ? THEN NULL ELSE question_comments END
         WHERE repo = ? AND number = ? AND github_updated_at IS ? AND question_at IS ?`,
      )
      .run(
        hash,
        treeHash,
        row.github_updated_at ?? "",
        changed ? 1 : 0,
        this.now().toISOString(),
        covered ? 1 : 0,
        answered ? 1 : 0,
        answered ? 1 : 0,
        answered ? 1 : 0,
        row.repo,
        row.number,
        row.github_updated_at,
        // A question posted during the read is newer than what it saw.
        row.question_at,
      );
  }

  /** The oldest queued top issue that still waits in a project of the config. */
  private next(): IssueRow | undefined {
    const queued = this.options.db
      .prepare(
        `SELECT * FROM issues WHERE suggest_queued_at IS NOT NULL AND ${TOP}
         ORDER BY created_at, number`,
      )
      .all() as IssueRow[];
    return queued.find((row) => this.inProject(row.repo));
  }

  private async loop(): Promise<"empty" | "blocked"> {
    for (;;) {
      if (!this.enabled()) return "blocked";
      const hermes = this.options.hermes();
      if (hermes === undefined) return "blocked";
      // An issue admitted or rejected while it waited needs no suggestion.
      this.options.db
        .prepare(
          `UPDATE issues SET suggest_queued_at = NULL, suggest_manual = 0
           WHERE suggest_queued_at IS NOT NULL AND NOT (${OUTSIDE})`,
        )
        .run();
      const next = this.next();
      if (next === undefined) return "empty";
      // Taken off the queue as it starts, so a change or a request during the run queues it again,
      // and a run cut off by a restart is not run again.
      this.options.db
        .prepare(
          "UPDATE issues SET suggest_queued_at = NULL, suggest_manual = 0 WHERE repo = ? AND number = ?",
        )
        .run(next.repo, next.number);
      try {
        await this.run(next, hermes);
      } catch (error) {
        console.error(`The suggestion run for ${next.repo}#${String(next.number)} failed`, error);
        return "blocked";
      }
    }
  }

  private async run(row: IssueRow, hermes: HermesRun): Promise<void> {
    const { screener } = this.options;
    // The run is made from the text as it is now, which a request before any sweep has not read.
    let issueHash: string;
    try {
      issueHash = issueTextHash(await this.options.github.readIssue(row.repo, row.number));
    } catch (error) {
      console.error(`Reading ${row.repo}#${String(row.number)} for its suggestion failed`, error);
      const id = screener.open(row.repo, row.number, row.text_hash);
      screener.close(
        id,
        "failed",
        isRateLimited(error)
          ? `GitHub's API rate limit was reached, so Hephaestus could not read the issue. ${AFTER_LIMIT}`
          : "Hephaestus could not read the issue from GitHub.",
      );
      return;
    }
    const tree = this.treeOf(row);
    const treeHash = treeTextHash(tree);
    const hash = suggestionHash(issueHash, treeHash);
    this.options.db
      .prepare("UPDATE issues SET text_hash = ?, tree_hash = ? WHERE repo = ? AND number = ?")
      .run(hash, treeHash, row.repo, row.number);
    const id = screener.open(row.repo, row.number, hash, tree);
    const about = `${row.repo}#${String(row.number)}${tree.length === 0 ? "" : " and its sub-issues"}`;
    let failure: string | undefined;
    try {
      await hermes(["-p", "screener", "chat", "-q", `Check issue ${about}.`], {
        timeoutMs: SUGGESTION_TIMEOUT_MS,
      });
    } catch (error) {
      failure =
        error instanceof HermesTimeoutError
          ? "The run took longer than 5 minutes, so Hephaestus stopped it."
          : `The run failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON)}`;
    }
    const run = screener.run(id);
    // A run whose reads the limit stopped fails for that, however it then ended.
    if (run?.submitted !== true && run?.rateLimited === true) {
      failure = `GitHub's API rate limit stopped the run's reads of GitHub, so it made no suggestion. ${AFTER_LIMIT}`;
    }
    if (failure !== undefined) {
      screener.close(id, "failed", failure);
    } else if (run?.submitted === true) {
      screener.close(id, "suggested");
    } else if ((run?.calls ?? 0) >= SCREENER_CALL_LIMIT) {
      screener.close(
        id,
        "failed",
        `The run reached its limit of ${String(SCREENER_CALL_LIMIT)} tool calls without a suggestion.`,
      );
    } else {
      screener.close(id, "failed", "The run ended without a suggestion.");
    }
  }

  private row(repo: string, number: number): IssueRow | undefined {
    return this.options.db
      .prepare("SELECT * FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?")
      .get(repo, number) as IssueRow | undefined;
  }
}
