import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import type { FactoryConfig } from "../config/document.js";
import { HermesTimeoutError, type HermesRun } from "../hermes/cli.js";
import type { GitHub } from "./github.js";
import type { Intake } from "./intake.js";
import { SCREENER_CALL_LIMIT, type Screener, type Suggestion } from "./screener.js";

/** How long one screener run may take before Hephaestus stops it. */
export const SUGGESTION_TIMEOUT_MS = 5 * 60_000;

/** The most of a failed run's error kept as its reason. */
const MAX_REASON = 300;

/**
 * Where an outside issue's suggestion stands: suggestions are off; a run is queued or running
 * and no current suggestion exists; a stored suggestion was made from older text; the last run
 * failed, with the reason; or the suggestion is current.
 */
export type SuggestionState =
  | { kind: "off" }
  | { kind: "reading" }
  | { kind: "stale"; suggestion: Suggestion }
  | { kind: "failed"; reason: string }
  | { kind: "ready"; suggestion: Suggestion };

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
  suggest_queued_at: string | null;
}

/** An outside issue that waits for the owner, as SQL; Triage lists the same issues. */
const OUTSIDE = "provenance = 'external' AND state = 'awaiting-owner' AND closed = 0";

/** Identifies an issue's title, body, and comments, the text a suggestion is made from. */
export function issueTextHash(issue: {
  title: string;
  body: string;
  comments: readonly { author: string; body: string }[];
}): string {
  const text = [issue.title, issue.body, issue.comments.map((each) => [each.author, each.body])];
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

/**
 * Keeps each outside issue's suggestion current. After each intake poll, `sweep` reads the issues
 * GitHub changed since they were last read, with their comments, and queues a screener run when
 * the text differs from what was read before and from what the stored suggestion was made from,
 * so a label or assignee change starts nothing. Runs go one at a time across the factory, oldest
 * issue first, each a fresh `hermes -p screener chat -q` session. A run that fails is not tried
 * again until the issue's text changes or the owner asks.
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

  /** Reads the outside issues GitHub changed since they were last read, then runs what is queued. */
  async sweep(): Promise<void> {
    if (!this.enabled()) return;
    const changed = this.options.db
      .prepare(
        `SELECT * FROM issues WHERE ${OUTSIDE}
           AND (checked_updated_at IS NULL OR checked_updated_at <> coalesce(github_updated_at, ''))
         ORDER BY created_at, number`,
      )
      .all() as IssueRow[];
    for (const row of changed) {
      try {
        await this.read(row);
      } catch (error) {
        console.error(`Reading ${row.repo}#${String(row.number)} for its suggestion failed`, error);
      }
    }
    await this.drain();
  }

  /** Queues a run for an issue whatever its text, as Suggest again does, and runs what is queued. */
  async suggestAgain(repo: string, number: number): Promise<void> {
    if (!this.enabled()) return;
    this.options.db
      .prepare(
        `UPDATE issues SET suggest_queued_at = coalesce(suggest_queued_at, ?)
         WHERE repo = ? COLLATE NOCASE AND number = ? AND ${OUTSIDE}`,
      )
      .run(this.now().toISOString(), repo, number);
    await this.drain();
  }

  state(repo: string, number: number): SuggestionState {
    if (!this.enabled()) return { kind: "off" };
    const row = this.row(repo, number);
    const suggestion = this.options.screener.suggestion(repo, number);
    const current = suggestion !== undefined && suggestion.sourceHash === (row?.text_hash ?? null);
    if (row?.suggest_queued_at != null) {
      return suggestion !== undefined && !current
        ? { kind: "stale", suggestion }
        : { kind: "reading" };
    }
    const last = this.options.screener.latestRun(repo, number);
    if (last?.outcome === "failed") {
      return { kind: "failed", reason: last.error ?? "The run ended without a suggestion." };
    }
    if (suggestion === undefined) return { kind: "reading" };
    return current ? { kind: "ready", suggestion } : { kind: "stale", suggestion };
  }

  /** Runs queued issues one at a time until none is left; a call while running joins that run. */
  drain(): Promise<void> {
    this.draining ??= this.loop().finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async read(row: IssueRow): Promise<void> {
    const detail = await this.options.github.readIssue(row.repo, row.number);
    const hash = issueTextHash(detail);
    const made = this.options.screener.suggestion(row.repo, row.number)?.sourceHash ?? null;
    const queue = hash !== row.text_hash && hash !== made;
    this.options.db
      .prepare(
        `UPDATE issues SET text_hash = ?, checked_updated_at = ?,
           suggest_queued_at = CASE WHEN ? THEN coalesce(suggest_queued_at, ?) ELSE suggest_queued_at END
         WHERE repo = ? AND number = ?`,
      )
      .run(
        hash,
        row.github_updated_at ?? "",
        queue ? 1 : 0,
        this.now().toISOString(),
        row.repo,
        row.number,
      );
  }

  private async loop(): Promise<void> {
    for (;;) {
      if (!this.enabled()) return;
      const hermes = this.options.hermes();
      if (hermes === undefined) return;
      // An issue admitted or rejected while it waited needs no suggestion.
      this.options.db
        .prepare(
          `UPDATE issues SET suggest_queued_at = NULL
           WHERE suggest_queued_at IS NOT NULL AND NOT (${OUTSIDE})`,
        )
        .run();
      const next = this.options.db
        .prepare(
          `SELECT * FROM issues WHERE suggest_queued_at IS NOT NULL AND ${OUTSIDE}
           ORDER BY created_at, number LIMIT 1`,
        )
        .get() as IssueRow | undefined;
      if (next === undefined) return;
      try {
        await this.run(next, hermes);
      } catch (error) {
        console.error(`The suggestion run for ${next.repo}#${String(next.number)} failed`, error);
        return;
      }
    }
  }

  private async run(row: IssueRow, hermes: HermesRun): Promise<void> {
    const { screener } = this.options;
    const id = screener.open(row.repo, row.number, row.text_hash);
    let failure: string | undefined;
    try {
      await hermes(
        ["-p", "screener", "chat", "-q", `Check issue ${row.repo}#${String(row.number)}.`],
        { timeoutMs: SUGGESTION_TIMEOUT_MS },
      );
    } catch (error) {
      failure =
        error instanceof HermesTimeoutError
          ? "The run took longer than 5 minutes, so Hephaestus stopped it."
          : `The run failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON)}`;
    }
    const run = screener.run(id);
    if (run?.submitted === true) {
      screener.close(id, "suggested");
    } else if ((run?.calls ?? 0) > SCREENER_CALL_LIMIT) {
      screener.close(
        id,
        "failed",
        `The run reached its limit of ${String(SCREENER_CALL_LIMIT)} tool calls without a suggestion.`,
      );
    } else {
      screener.close(id, "failed", failure ?? "The run ended without a suggestion.");
    }
    // Text that changed during the run queued it again under a new hash, which stays queued.
    this.options.db
      .prepare(
        `UPDATE issues SET suggest_queued_at = NULL
         WHERE repo = ? AND number = ? AND text_hash IS ?`,
      )
      .run(row.repo, row.number, row.text_hash);
  }

  private row(repo: string, number: number): IssueRow | undefined {
    return this.options.db
      .prepare("SELECT * FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?")
      .get(repo, number) as IssueRow | undefined;
  }
}
