import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { TaskStore, totalRounds } from "../src/factory/tasks.js";
import { WAITING_SQL } from "../src/factory/intake.js";
import { readSamples } from "../src/metrics.js";
import { type Database, openStore, transaction, userVersion } from "../src/store.js";
import { pragma, writeMegabytes } from "./store-writes.js";

/**
 * Puts a current database back into the shape it had before "card" became "task", so a test can
 * start an upgrade from an installed factory's schema. The old migrations are not kept as code,
 * so this is their last form: the same tables, columns, and index under their old names.
 */
function backToCardSchema(db: Database): void {
  backToBeforeQueue(db);
  // queued_at came after the rename.
  db.exec(`ALTER TABLE tasks DROP COLUMN queued_at;
    ALTER TABLE tasks RENAME TO cards;
    ALTER TABLE task_events RENAME TO card_events;
    ALTER TABLE cards RENAME COLUMN hermes_task_id TO hermes_card_id;
    ALTER TABLE card_events RENAME COLUMN task_id TO card_id;
    ALTER TABLE review_results RENAME COLUMN task_id TO card_id;
    ALTER TABLE factory_threads RENAME COLUMN task_id TO card_id;
    ALTER TABLE factory_launches RENAME COLUMN task_id TO card_id;
    ALTER TABLE issues RENAME COLUMN task_id TO card_id;
    ALTER TABLE merges RENAME COLUMN task_id TO card_id;
    ALTER TABLE notifications RENAME COLUMN task_id TO card_id;
    DROP INDEX task_events_by_task;
    CREATE INDEX card_events_by_card ON card_events (card_id, id);`);
}

/** Puts a current database back into the shape it had before pauses parked board tasks. */
function backToBeforePauseParking(db: Database): void {
  db.exec("ALTER TABLE tasks DROP COLUMN pause_parked;");
}

/** Puts a current database back into the shape it had before setup waits and thread send counts. */
function backToBeforeSetupWaits(db: Database): void {
  backToBeforePauseParking(db);
  db.exec("DROP TABLE setup_waits; ALTER TABLE factory_threads DROP COLUMN sends;");
}

/** Puts a current database back into the shape it had before settings were saved apart from versions. */
function backToBeforeSettings(db: Database): void {
  backToBeforeSetupWaits(db);
  db.exec("DROP TABLE settings; DROP TABLE setting_changes;");
}

/** Puts a current database back into the shape it had before setup threads took turns. */
function backToBeforeSetupThreads(db: Database): void {
  backToBeforeSettings(db);
  db.exec(`DROP TABLE setup_threads;
    DROP TABLE setup_turns;
    DROP INDEX worker_tasks_by_thread;
    DROP INDEX thread_items_by_position;`);
}

/** Puts a current database back into the shape it had before threads were indexed by start. */
function backToBeforeThreadStarts(db: Database): void {
  backToBeforeSetupThreads(db);
  db.exec("DROP INDEX factory_threads_by_created;");
}

/** Puts a current database back into the shape it had before merges kept their PR's size. */
function backToBeforePrSizes(db: Database): void {
  backToBeforeThreadStarts(db);
  db.exec(`ALTER TABLE merges DROP COLUMN additions;
    ALTER TABLE merges DROP COLUMN deletions;
    ALTER TABLE merges DROP COLUMN changed_files;`);
}

/** Puts a current database back into the shape it had before lead runs were recorded. */
function backToBeforeLeadRuns(db: Database): void {
  backToBeforePrSizes(db);
  db.exec("DROP TABLE lead_runs; DROP INDEX task_events_by_task_kind;");
}

/** Puts a current database back into the shape it had before the park flag was dropped. */
function backToParkFlag(db: Database): void {
  backToBeforeLeadRuns(db);
  db.exec("ALTER TABLE tasks ADD COLUMN park_pending INTEGER NOT NULL DEFAULT 0;");
}

/** Puts a current database back into the shape it had before audit runs kept a summary. */
function backToBeforeRunSummaries(db: Database): void {
  backToParkFlag(db);
  db.exec("ALTER TABLE audit_runs DROP COLUMN summary;");
}

/** Puts a current database back into the shape it had before audits could be run now. */
function backToBeforeAuditRequests(db: Database): void {
  backToBeforeRunSummaries(db);
  db.exec(`DROP INDEX issues_by_audit;
    DROP TABLE audit_requests;`);
}

/** Puts a current database back into the shape it had before script proposals. */
function backToBeforeScriptProposals(db: Database): void {
  backToBeforeAuditRequests(db);
  db.exec(`DROP INDEX issues_by_filed_title;
    DROP TABLE script_evidence;
    DROP TABLE script_proposals;`);
}

/** Puts a current database back into the shape it had before audits replaced the design survey. */
function backToBeforeAudits(db: Database): void {
  backToBeforeScriptProposals(db);
  db.exec(`DROP TABLE audit_runs;
    DROP TABLE audit_schedules;
    ALTER TABLE issues DROP COLUMN audit;
    ALTER TABLE pending_issues DROP COLUMN audit;
    CREATE TABLE survey_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL COLLATE NOCASE,
      max_issues INTEGER NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      filed TEXT NOT NULL DEFAULT '[]',
      held TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_ms INTEGER,
      outcome TEXT,
      error TEXT
    );
    CREATE INDEX survey_runs_open ON survey_runs (ended_at);
    CREATE INDEX survey_runs_by_repo ON survey_runs (repo, id);
    CREATE TABLE survey_schedules (
      repo TEXT PRIMARY KEY COLLATE NOCASE,
      schedule TEXT NOT NULL,
      next_run_at TEXT NOT NULL
    );`);
}

/** Puts a current database back into the shape it had before merges kept their PR's title. */
function backToBeforeMergeTitles(db: Database): void {
  backToBeforeAudits(db);
  db.exec(`DROP INDEX merges_by_at;
    DROP INDEX merges_by_task;
    ALTER TABLE merges DROP COLUMN title;`);
}

/** Puts a current database back into the shape it had before samples kept IO pressure. */
function backToBeforeIoPressure(db: Database): void {
  backToBeforeMergeTitles(db);
  db.exec("ALTER TABLE metric_samples DROP COLUMN io_pressure;");
}

/** Puts a current database back into the shape it had before threads kept their working time. */
function backToBeforeWorkTime(db: Database): void {
  backToBeforeIoPressure(db);
  db.exec(`ALTER TABLE factory_threads DROP COLUMN work_ms;
    ALTER TABLE factory_threads DROP COLUMN status_at;`);
}

/** Puts a current database back into the shape it had before screener runs kept rate limits. */
function backToBeforeScreenerRateLimits(db: Database): void {
  backToBeforeWorkTime(db);
  db.exec("ALTER TABLE screener_runs DROP COLUMN rate_limited;");
}

/** Puts a current database back into the shape it had before the design survey's tables. */
function backToBeforeSurveys(db: Database): void {
  backToBeforeScreenerRateLimits(db);
  db.exec("DROP TABLE survey_runs; DROP TABLE survey_schedules;");
}

/** Puts a current database back into the shape it had before the history indexes. */
function backToBeforeHistoryIndexes(db: Database): void {
  backToBeforeSurveys(db);
  db.exec(`DROP INDEX tasks_by_stage;
    DROP INDEX issues_by_state;
    DROP INDEX task_events_by_kind;
    DROP INDEX factory_threads_by_thread;
    DROP INDEX factory_threads_by_settled;
    DROP INDEX factory_launches_by_created;
    DROP INDEX issues_by_link_parent;
    DROP INDEX issues_by_suggest_queued;
    DROP INDEX mcp_calls_by_failure;
    DROP INDEX tasks_by_repo;`);
}

/** Puts a current database back into the shape it had before reviews kept their advisory findings. */
function backToBeforeOpenFindings(db: Database): void {
  backToBeforeHistoryIndexes(db);
  db.exec(`DROP TABLE not_fixed;
    DROP INDEX review_results_by_task;
    DROP INDEX review_results_advisory;
    ALTER TABLE review_results DROP COLUMN advisory;`);
}

/** Puts a current database back into the shape it had before the lookup indexes. */
function backToBeforeLookupIndexes(db: Database): void {
  backToBeforeOpenFindings(db);
  db.exec(`DROP INDEX issues_by_repo;
    DROP INDEX tasks_by_issue;
    DROP INDEX factory_threads_by_task;
    DROP INDEX factory_launches_by_status;
    DROP INDEX factory_launches_by_task;
    DROP INDEX worker_tasks_by_status;`);
}

/** Puts a current database back into the shape it had before filings kept their parent. */
function backToBeforeFilingParents(db: Database): void {
  backToBeforeLookupIndexes(db);
  db.exec(`ALTER TABLE pending_issues DROP COLUMN parent;
    ALTER TABLE issues DROP COLUMN link_parent;`);
}

/** Puts a current database back into the shape it had before blocked-by deferrals. */
function backToBeforeBlockedDeferral(db: Database): void {
  backToBeforeFilingParents(db);
  db.exec("ALTER TABLE tasks DROP COLUMN defer_blocked;");
}

/** Puts a current database back into the shape it had before container issues kept their closing list. */
function backToBeforeClosedLists(db: Database): void {
  backToBeforeBlockedDeferral(db);
  db.exec("ALTER TABLE issues DROP COLUMN closed_list;");
}

/** Puts a current database back into the shape it had before tasks kept their issue's ancestors. */
function backToBeforeIssueAncestors(db: Database): void {
  backToBeforeClosedLists(db);
  db.exec("ALTER TABLE tasks DROP COLUMN issue_ancestors;");
}

/** Puts a current database back into the shape it had before the screener read issue trees. */
function backToBeforeScreenedTrees(db: Database): void {
  backToBeforeIssueAncestors(db);
  db.exec(`ALTER TABLE sub_issues DROP COLUMN body;
    ALTER TABLE issues DROP COLUMN tree_hash;
    ALTER TABLE screener_runs DROP COLUMN tree;`);
}

/** Puts a current database back into the shape it had before intake kept sub-issue lists. */
function backToBeforeSubIssueLists(db: Database): void {
  backToBeforeScreenedTrees(db);
  db.exec("DROP TABLE sub_issues;");
}

/** Puts a current database back into the shape it had before intake kept each issue's links. */
function backToBeforeIssueLinks(db: Database): void {
  backToBeforeSubIssueLists(db);
  db.exec(`DROP INDEX issues_parent;
    ALTER TABLE issues DROP COLUMN parent_repo;
    ALTER TABLE issues DROP COLUMN parent_number;
    ALTER TABLE issues DROP COLUMN container;
    ALTER TABLE issues DROP COLUMN blocked_by;`);
}

/** Puts a current database back into the shape it had before resource samples were kept. */
function backToBeforeMetricSamples(db: Database): void {
  backToBeforeIssueLinks(db);
  db.exec("DROP TABLE metric_samples;");
}

/** Puts a current database back into the shape it had before tasks recorded worktree cleanups. */
function backToBeforeWorktreeCleanup(db: Database): void {
  backToBeforeMetricSamples(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN worktrees_removed_at;
    ALTER TABLE tasks DROP COLUMN worktrees_kept;
    ALTER TABLE tasks DROP COLUMN worktrees_failed_at;
    ALTER TABLE tasks DROP COLUMN worktrees_failures;`);
}

/** Puts a current database back into the shape it had before tasks kept a merge hold. */
function backToBeforeHoldMerge(db: Database): void {
  backToBeforeWorktreeCleanup(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN hold_merge;
    ALTER TABLE pending_issues DROP COLUMN hold_merge;
    ALTER TABLE issues DROP COLUMN hold_merge;`);
}

/** Puts a current database back into the shape it had before workers kept facts and labels. */
function backToBeforeWorkerFacts(db: Database): void {
  backToBeforeHoldMerge(db);
  db.exec(`ALTER TABLE workers DROP COLUMN facts;
    ALTER TABLE workers DROP COLUMN owner_labels;`);
}

/** Puts a current database back into the shape it had before tasks kept their limited models. */
function backToBeforeLimitedModels(db: Database): void {
  backToBeforeWorkerFacts(db);
  db.exec("ALTER TABLE tasks DROP COLUMN limited_models;");
}

/** Puts a current database back into the shape it had before Triage kept a posted question. */
function backToBeforeQuestions(db: Database): void {
  backToBeforeLimitedModels(db);
  db.exec(`ALTER TABLE issues DROP COLUMN question_url;
    ALTER TABLE issues DROP COLUMN question_at;
    ALTER TABLE issues DROP COLUMN question_comments;`);
}

/** Puts a current database back into the shape it had before suggestion runs read changed issues. */
function backToBeforeSuggestionRuns(db: Database): void {
  backToBeforeQuestions(db);
  db.exec(`ALTER TABLE issues DROP COLUMN github_updated_at;
    ALTER TABLE issues DROP COLUMN checked_updated_at;
    ALTER TABLE issues DROP COLUMN text_hash;
    ALTER TABLE issues DROP COLUMN suggest_queued_at;
    ALTER TABLE issues DROP COLUMN suggest_manual;`);
}

/** Puts a current database back into the shape it had before the screener's runs and suggestions. */
function backToBeforeScreener(db: Database): void {
  backToBeforeSuggestionRuns(db);
  db.exec("DROP TABLE screener_runs; DROP TABLE issue_suggestions;");
}

/** Puts a current database back into the shape it had before issues kept their body for Triage. */
function backToBeforeIssueBody(db: Database): void {
  backToBeforeScreener(db);
  db.exec("ALTER TABLE issues DROP COLUMN body;");
}

/** Puts a current database back into the shape it had before research requests were counted. */
function backToBeforeResearchRequests(db: Database): void {
  backToBeforeIssueBody(db);
  db.exec("DROP TABLE research_requests;");
}

/** Puts a current database back into the shape it had before tasks counted their restarts. */
function backToBeforeRestarts(db: Database): void {
  backToBeforeResearchRequests(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN earlier_rounds;
    ALTER TABLE tasks DROP COLUMN restarts;`);
}

/** Puts a current database back into the shape it had before tasks kept their issue's text. */
function backToBeforeIssueText(db: Database): void {
  backToBeforeRestarts(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN issue_title;
    ALTER TABLE tasks DROP COLUMN issue_body;
    ALTER TABLE tasks DROP COLUMN github_title;
    ALTER TABLE tasks DROP COLUMN github_body;`);
}

/** Puts a current database back into the shape it had before the chat's scheduled reports. */
function backToBeforeScheduledReports(db: Database): void {
  backToBeforeIssueText(db);
  db.exec("DROP TABLE scheduled_reports;");
}

/** Puts a current database back into the shape it had before threads recorded their effort. */
function backToBeforeEffort(db: Database): void {
  backToBeforeScheduledReports(db);
  db.exec(`ALTER TABLE factory_threads DROP COLUMN effort;
    ALTER TABLE factory_launches DROP COLUMN effort;`);
}

/** Puts a current database back into the shape it had before project skills. */
function backToBeforeProjectSkills(db: Database): void {
  backToBeforeEffort(db);
  db.exec("ALTER TABLE worker_projects DROP COLUMN skills_cloned_at;");
}

/** Puts a current database back into the shape it had before tasks could be parked. */
function backToBeforeParking(db: Database): void {
  backToBeforeProjectSkills(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN defer_until;
    ALTER TABLE tasks DROP COLUMN owner_question;`);
}

/** Puts a current database back into the shape it had before pending filings were kept. */
function backToBeforePendingIssues(db: Database): void {
  backToBeforeParking(db);
  db.exec("DROP TABLE pending_issues;");
}

/** Puts a current database back into the shape it had before version titles. */
function backToUntitledVersions(db: Database): void {
  backToBeforePendingIssues(db);
  db.exec("ALTER TABLE config_versions DROP COLUMN title;");
}

/** Puts a current database back into the shape it had before the lead's queue. */
function backToBeforeQueue(db: Database): void {
  backToUntitledVersions(db);
  db.exec(`ALTER TABLE tasks DROP COLUMN queue_order;
    ALTER TABLE tasks DROP COLUMN defer_reason;
    ALTER TABLE tasks DROP COLUMN defer_after;
    ALTER TABLE tasks DROP COLUMN defer_mark;
    ALTER TABLE tasks DROP COLUMN triage_since;
    ALTER TABLE tasks DROP COLUMN triage_alerted;
    ALTER TABLE tasks DROP COLUMN park_pending;
    ALTER TABLE tasks ADD COLUMN queued_at TEXT;`);
}

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("store migrations", () => {
  it("keeps the tasks recorded before pauses parked board tasks, which read as not parked", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforePauseParking(db);
    db.exec(`PRAGMA user_version = ${String(latest - 1)}`);
    const { id } = new TaskStore(db).create({ repo: "octo/app", issueNumber: null, title: "Old" });
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(new TaskStore(db).get(id).pauseParked).toBe(false);
    db.close();
  });

  it("adds the setup waits table and thread send counts to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeSetupWaits(db);
    db.exec(`PRAGMA user_version = ${String(latest - 2)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(
      db
        .prepare("SELECT client_request_id, environment_id, provider_instance_id FROM setup_waits")
        .all(),
    ).toEqual([]);
    expect(db.prepare("SELECT COUNT(sends) AS n FROM factory_threads").get()).toEqual({ n: 0 });
    db.close();
  });

  it("adds the settings tables to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeSettings(db);
    db.exec(`PRAGMA user_version = ${String(latest - 3)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT key, value, updated_at FROM settings").all()).toEqual([]);
    expect(
      db.prepare("SELECT id, key, author, old_value, new_value FROM setting_changes").all(),
    ).toEqual([]);
    db.close();
  });

  it("upgrades a database that already had the notification kind, backfilling what it lacked", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    // Rebuild the state right after the kind column was added.
    let db = openStore(path);
    const latest = userVersion(db);
    backToCardSchema(db);
    db.exec(`ALTER TABLE merges DROP COLUMN foreign_merge;
      ALTER TABLE issues DROP COLUMN closed;
      ALTER TABLE issues DROP COLUMN read_order;
      ALTER TABLE factory_threads DROP COLUMN settled_at;
      ALTER TABLE cards DROP COLUMN policy;
      DROP TABLE chat_changes;
      DROP TABLE chat_threads;
      DROP TABLE issue_attachments;
      ALTER TABLE factory_threads DROP COLUMN input_tokens;
      ALTER TABLE factory_threads DROP COLUMN output_tokens;
      ALTER TABLE factory_threads DROP COLUMN cost_usd;
      ALTER TABLE cards DROP COLUMN version;
      ALTER TABLE cards DROP COLUMN reverting;
      ALTER TABLE cards DROP COLUMN limit_until;
      ALTER TABLE cards DROP COLUMN limit_run;
      ALTER TABLE thread_items DROP COLUMN run_id;
      ALTER TABLE factory_threads DROP COLUMN latest_run_id;
      INSERT INTO notifications (at, card_id, text, kind)
      VALUES ('2026-11-25T12:00:00Z', 1, 'Card 1 needs you: approve the merge', 'info');
      INSERT INTO cards (id, repo, title, stage, created_at, updated_at)
      VALUES (1, 'octo/app', 'mid-revert', 'Escalated', 'x', 'x'),
             (2, 'octo/app', 'reverted, then retried', 'Escalated', 'x', 'x');
      INSERT INTO cards (id, repo, title, stage, brief, created_at, updated_at)
      VALUES (3, 'octo/app', 'started while paused', 'Admitted', 'brief', 'x', 'asked'),
             (4, 'octo/app', 'not started yet', 'Admitted', NULL, 'x', 'never');
      INSERT INTO card_events (card_id, at, kind, detail)
      VALUES (1, 'x', 'stage:Implementing', ''), (1, 'x', 'stage:Reverting', ''),
             (2, 'x', 'stage:Reverting', ''), (2, 'x', 'stage:Implementing', '');`);
    db.exec(`PRAGMA user_version = ${String(latest - 64)}`);
    db.close();

    db = openStore(path);
    expect(db.prepare("SELECT kind FROM notifications").get()).toEqual({ kind: "escalation" });
    expect(db.prepare("SELECT id, reverting FROM tasks WHERE id <= 2 ORDER BY id").all()).toEqual([
      { id: 1, reverting: 1 },
      { id: 2, reverting: 0 },
    ]);
    // A start asked for while paused, before queues existed, goes to the queue.
    expect(
      db.prepare("SELECT id, stage, queue_order FROM tasks WHERE id > 2 ORDER BY id").all(),
    ).toEqual([
      { id: 3, stage: "Queued", queue_order: 1 },
      { id: 4, stage: "Admitted", queue_order: null },
    ]);
    expect(userVersion(db)).toBe(latest);
    db.close();
  });
  it("renames cards to tasks and keeps every row and its links", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToCardSchema(db);
    db.exec(`INSERT INTO cards (id, repo, issue_number, title, stage, hermes_card_id, created_at, updated_at)
        VALUES (8, 'octo/app', 62, 'Rename', 'Implementing', 'kb-1', 'x', 'x');
      INSERT INTO card_events (card_id, at, kind, detail) VALUES (8, 'x', 'stage:Implementing', '');
      INSERT INTO issues (repo, number, title, author, provenance, state, card_id, created_at, updated_at)
        VALUES ('octo/app', 62, 'Rename', 'me', 'external', 'admitted', 8, 'x', 'x');
      INSERT INTO review_results (card_id, head_sha, reviewer, author, verdict, thread_id, at)
        VALUES (8, 'abc', 'r', 'a', 'approve', 't9', 'x');
      INSERT INTO merges (repo, pr_number, merge_sha, card_id, at) VALUES ('octo/app', 70, 'def', 8, 'x');
      INSERT INTO notifications (at, card_id, text, kind) VALUES ('x', 8, 'stuck', 'escalation');
      INSERT INTO factory_threads (environment_id, thread_id, title, provider_instance_id, model, config_version, card_id, kind, status, created_at, updated_at)
        VALUES ('env', 't1', 'Rename', 'p', 'm', 1, '8', 'implement', 'running', 'x', 'x');
      INSERT INTO factory_launches (client_request_id, environment_id, title, provider_instance_id, model, config_version, card_id, kind, status, created_at, updated_at)
        VALUES ('hephaestus-implement-8-0', 'env', 'Rename', 'p', 'm', 1, '8', 'implement', 'pending', 'x', 'x');`);
    db.exec(`PRAGMA user_version = ${String(latest - 51)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%card%'").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM tasks").get()).toMatchObject({
      id: 8,
      issue_number: 62,
      stage: "Implementing",
      hermes_task_id: "kb-1",
    });
    for (const table of ["task_events", "issues", "review_results", "merges", "notifications"]) {
      expect(db.prepare(`SELECT task_id FROM ${table}`).all(), table).toEqual([{ task_id: 8 }]);
    }
    for (const table of ["factory_threads", "factory_launches"]) {
      expect(db.prepare(`SELECT task_id FROM ${table}`).all(), table).toEqual([{ task_id: "8" }]);
    }
    // The foreign key and the index follow the rename, so a new event links to its task and nothing else.
    const add = db.prepare(
      "INSERT INTO task_events (task_id, at, kind, detail) VALUES (?, 'x', 'k', '')",
    );
    expect(() => add.run(8)).not.toThrow();
    expect(() => add.run(99)).toThrow(/FOREIGN KEY/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'task_events_by_task'",
        )
        .all(),
    ).toHaveLength(1);
    db.close();
  });

  it("keeps the reviews recorded before advisory findings, which read as approvals with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeOpenFindings(db);
    db.exec(`INSERT INTO tasks (id, repo, issue_number, title, stage, created_at, updated_at)
        VALUES (4, 'octo/app', 7, 'Crash', 'Merging', 'x', 'x');
      INSERT INTO review_results (task_id, head_sha, reviewer, author, verdict, thread_id, at)
        VALUES (4, 'abc', 'codex', 'claude', 'approve', 't2', 'x');`);
    db.exec(`PRAGMA user_version = ${String(latest - 20)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    const tasks = new TaskStore(db);
    expect(tasks.approvedAt(4, "abc")).toBe(true);
    expect(tasks.openNotes(4)).toEqual({ advisory: [], notFixed: undefined });
    expect(db.prepare("SELECT advisory FROM review_results").all()).toEqual([{ advisory: "" }]);
    db.close();
  });

  it("adds the table of scheduled reports to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeScheduledReports(db);
    db.exec(`PRAGMA user_version = ${String(latest - 42)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM scheduled_reports").get()).toEqual({ n: 0 });
    db.close();
  });

  it("keeps threads recorded before effort, which read as launched with no effort set", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeEffort(db);
    db.exec(`INSERT INTO factory_threads (environment_id, thread_id, title, provider_instance_id, model,
        config_version, task_id, kind, status, created_at, updated_at)
      VALUES ('w1', 't1', 'Implement', 'hephaestus-claude', 'm', 1, '1', 'implement', 'completed', 'x', 'x')`);
    db.exec(`PRAGMA user_version = ${String(latest - 43)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT thread_id, effort FROM factory_threads").all()).toEqual([
      { thread_id: "t1", effort: null },
    ]);
    db.close();
  });

  it("keeps issues recorded before issues kept their body, which read with none until a poll", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeIssueBody(db);
    db.exec(`INSERT INTO issues (repo, number, title, author, provenance, state, created_at, updated_at)
      VALUES ('octo/app', 7, 'Crash', 'stranger', 'external', 'awaiting-owner', 'x', 'x')`);
    db.exec(`PRAGMA user_version = ${String(latest - 38)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT number, title, body FROM issues").all()).toEqual([
      { number: 7, title: "Crash", body: null },
    ]);
    db.close();
  });

  it("adds the table of research requests to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeResearchRequests(db);
    db.exec(`PRAGMA user_version = ${String(latest - 39)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM research_requests").get()).toEqual({ n: 0 });
    db.close();
  });

  it("keeps the review rounds of tasks from before restarts were counted, which read with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeRestarts(db);
    db.exec(`INSERT INTO tasks (id, repo, issue_number, title, stage, rounds, created_at, updated_at)
      VALUES (4, 'octo/app', 7, 'Crash', 'Implementing', 2, 'x', 'x')`);
    db.exec(`PRAGMA user_version = ${String(latest - 40)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(new TaskStore(db).get(4)).toMatchObject({ rounds: 2, earlierRounds: 0, restarts: 0 });
    expect(totalRounds(new TaskStore(db).get(4))).toBe(2);
    db.close();
  });

  it("keeps tasks admitted before tasks kept their issue's text, which read with none kept", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeIssueText(db);
    db.exec(`INSERT INTO tasks (id, repo, issue_number, title, stage, created_at, updated_at)
      VALUES (4, 'octo/app', 7, 'Crash', 'Queued', 'x', 'x')`);
    db.exec(`PRAGMA user_version = ${String(latest - 41)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(
      db.prepare("SELECT id, issue_title, issue_body, github_title, github_body FROM tasks").all(),
    ).toEqual([
      { id: 4, issue_title: null, issue_body: null, github_title: null, github_body: null },
    ]);
    db.close();
  });

  it("keeps a worker's cloned projects through the upgrade that records clones with skills", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeProjectSkills(db);
    db.exec(
      "INSERT INTO worker_projects (environment_id, repo, project_id) VALUES ('w1', 'octo/app', 'p1')",
    );
    db.exec(`PRAGMA user_version = ${String(latest - 44)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    // A clone from before is covered by the deploys since, so it holds nothing back.
    expect(db.prepare("SELECT project_id, skills_cloned_at FROM worker_projects").all()).toEqual([
      { project_id: "p1", skills_cloned_at: null },
    ]);
    db.close();
  });

  it("adds the table of pending filings to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforePendingIssues(db);
    db.exec(`PRAGMA user_version = ${String(latest - 46)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM pending_issues").get()).toEqual({ n: 0 });
    db.close();
  });

  it("takes an escalation to the owner from before parking as a question only when it was one", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeParking(db);
    db.exec(`INSERT INTO tasks (id, repo, title, stage, escalated_to, reason, owner_action, created_at, updated_at)
      VALUES (1, 'octo/app', 'handed on', 'Escalated', 'owner', 'Which format?', NULL, 'x', 'x'),
             (2, 'octo/app', 'held', 'Escalated', 'owner', 'It was put on hold on the Hermes board instead of being started', NULL, 'x', 'x'),
             (3, 'octo/app', 'merge to approve', 'Escalated', 'owner', 'strict policy', 'merge', 'x', 'x'),
             (4, 'octo/app', 'failed step', 'Escalated', 'owner', 'PR #5 comes from another repository', NULL, 'x', 'x'),
             (5, 'octo/app', 'with the lead', 'Escalated', 'lead', 'Which format?', NULL, 'x', 'x');
      INSERT INTO task_events (task_id, at, kind, detail)
      VALUES (1, 'x', 'stage:Escalated', 'to the lead: the implement thread asked a question'),
             (1, 'x', 'escalated:owner', 'Which format?'),
             (3, 'x', 'escalated:owner', 'an earlier question'),
             (3, 'x', 'stage:Escalated', 'to the owner: strict policy'),
             (4, 'x', 'stage:Escalated', 'to the owner: PR #5 comes from another repository'),
             (5, 'x', 'escalated:owner', 'Which format?');`);
    db.exec(`PRAGMA user_version = ${String(latest - 45)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(
      db.prepare("SELECT id, owner_question, defer_until FROM tasks ORDER BY id").all(),
    ).toEqual([
      { id: 1, owner_question: 1, defer_until: null },
      { id: 2, owner_question: 1, defer_until: null },
      { id: 3, owner_question: 0, defer_until: null },
      { id: 4, owner_question: 0, defer_until: null },
      { id: 5, owner_question: 0, defer_until: null },
    ]);
    db.close();
  });

  it("moves a task that never launched a thread into the queue, oldest request first", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeQueue(db);
    db.exec(`INSERT INTO tasks (id, repo, title, stage, brief, implement_thread, started_at, worker_env, waiting, queued_at, created_at, updated_at)
      VALUES (1, 'octo/app', 'waiting for a thread', 'Implementing', 'b', NULL, NULL, 'w1', 'The limit is reached.', NULL, 'x', '2026-11-25T12:03:00Z'),
             (2, 'octo/app', 'running', 'Implementing', 'b', 't1', 'x', 'w1', NULL, NULL, 'x', 'x'),
             (3, 'octo/app', 'launch reply lost', 'Implementing', 'b', NULL, NULL, 'w1', NULL, NULL, 'x', 'x'),
             (4, 'octo/app', 'waiting for a task slot', 'Admitted', 'b', NULL, NULL, NULL, 'The limit is reached.', '2026-11-25T12:01:00Z', 'x', 'x'),
             (5, 'octo/app', 'untriaged', 'Admitted', NULL, NULL, NULL, NULL, NULL, NULL, 'x', 'x'),
             (6, 'octo/app', 'restarted, waiting for a slot', 'Implementing', 'b', NULL, 'x', 'w1', NULL, NULL, 'x', 'x'),
             (7, 'octo/app', 'launched before a crash', 'Implementing', 'b', NULL, NULL, 'w1', NULL, NULL, 'x', 'x'),
             (8, 'octo/app', 'launch refused', 'Implementing', 'b', NULL, NULL, 'w1', NULL, NULL, 'x', '2026-11-25T12:05:00Z');
      INSERT INTO factory_launches (client_request_id, environment_id, title, provider_instance_id, model, config_version, task_id, status, created_at, updated_at)
      VALUES ('hephaestus-implement-3-0', 'w1', 'Task 3', 'p', 'm', 1, '3', 'pending', 'x', 'x'),
             ('hephaestus-implement-7-0', 'w1', 'Task 7', 'p', 'm', 1, '7', 'launched', 'x', 'x'),
             ('hephaestus-implement-8-0', 'w1', 'Task 8', 'p', 'm', 1, '8', 'failed', 'x', 'x');`);
    db.exec(`PRAGMA user_version = ${String(latest - 48)}`);
    db.close();

    db = openStore(path);
    expect(
      db.prepare("SELECT id, stage, queue_order, worker_env, waiting FROM tasks ORDER BY id").all(),
    ).toEqual([
      { id: 1, stage: "Queued", queue_order: 2, worker_env: null, waiting: null },
      {
        id: 2,
        stage: "Implementing",
        queue_order: null,
        worker_env: "w1",
        waiting: null,
      },
      {
        id: 3,
        stage: "Implementing",
        queue_order: null,
        worker_env: "w1",
        waiting: null,
      },
      { id: 4, stage: "Queued", queue_order: 1, worker_env: null, waiting: null },
      {
        id: 5,
        stage: "Admitted",
        queue_order: null,
        worker_env: null,
        waiting: null,
      },
      {
        id: 6,
        stage: "Implementing",
        queue_order: null,
        worker_env: "w1",
        waiting: null,
      },
      {
        id: 7,
        stage: "Implementing",
        queue_order: null,
        worker_env: "w1",
        waiting: null,
      },
      // A refused launch pins the task to its worker.
      { id: 8, stage: "Queued", queue_order: 3, worker_env: "w1", waiting: null },
    ]);
    expect(
      db
        .prepare("SELECT task_id FROM task_events WHERE kind = 'stage:Queued' ORDER BY task_id")
        .all(),
    ).toEqual([{ task_id: 1 }, { task_id: 4 }, { task_id: 8 }]);
    db.close();
  });

  it("keeps the workers recorded before facts and labels, which read with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeWorkerFacts(db);
    db.exec(`INSERT INTO workers (environment_id, label, enabled, deployed_version, created_at, updated_at)
      VALUES ('w1', 'worker-1', 1, 3, 'a', 'b');`);
    db.exec(`PRAGMA user_version = ${String(latest - 32)}`);
    db.close();

    db = openStore(path);
    expect(
      db.prepare("SELECT label, deployed_version, facts, owner_labels FROM workers").get(),
    ).toEqual({
      label: "worker-1",
      deployed_version: 3,
      facts: null,
      owner_labels: "[]",
    });
    db.close();
  });

  it("keeps the merges recorded before PR sizes, which read with no size rather than zero", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforePrSizes(db);
    db.exec(`PRAGMA user_version = ${String(latest - 6)}`);
    db.exec(`INSERT INTO merges (repo, pr_number, merge_sha, task_id, revert, at)
      VALUES ('octo/app', 5, 'm', 1, 0, 'x')`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(
      db.prepare("SELECT pr_number, additions, deletions, changed_files FROM merges").all(),
    ).toEqual([{ pr_number: 5, additions: null, deletions: null, changed_files: null }]);
    db.close();
  });

  it("drops the park flag from tasks, keeping each task", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToParkFlag(db);
    db.exec(`PRAGMA user_version = ${String(latest - 8)}`);
    db.exec(`INSERT INTO tasks (id, repo, title, stage, park_pending, created_at, updated_at)
      VALUES (1, 'octo/app', 'queued', 'Queued', 1, 'x', 'x')`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    const columns = db.prepare("SELECT name FROM pragma_table_info('tasks')").all();
    expect(columns).not.toContainEqual({ name: "park_pending" });
    expect(db.prepare("SELECT id, stage FROM tasks").all()).toEqual([{ id: 1, stage: "Queued" }]);
    db.close();
  });

  it("keeps the audit runs recorded before summaries, which read with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeRunSummaries(db);
    db.exec(`PRAGMA user_version = ${String(latest - 9)}`);
    db.exec(`INSERT INTO audit_runs (repo, audit, max_issues, started_at, ended_at, outcome)
      VALUES ('octo/app', 'Design drift', 3, 'x', 'y', 'finished')`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT audit, outcome, summary FROM audit_runs").all()).toEqual([
      { audit: "Design drift", outcome: "finished", summary: null },
    ]);
    db.close();
  });

  it("adds the table of audits queued to run now to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeAuditRequests(db);
    db.exec(`PRAGMA user_version = ${String(latest - 11)}`);
    db.close();
    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_requests").get()).toEqual({ n: 0 });
    db.close();
  });

  it("adds the tables of script proposals to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeScriptProposals(db);
    db.exec(`PRAGMA user_version = ${String(latest - 12)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM script_proposals").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM script_evidence").get()).toEqual({ n: 0 });
    db.close();
  });

  it("drops the design survey's tables and their rows, and adds the audit tables", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeAudits(db);
    db.exec(`PRAGMA user_version = ${String(latest - 13)}`);
    db.exec(`INSERT INTO survey_runs (repo, max_issues, started_at) VALUES ('octo/app', 3, 'x');
      INSERT INTO survey_schedules (repo, schedule, next_run_at) VALUES ('octo/app', '0 3 * * 1', 'x');
      INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
        VALUES ('octo/app', 7, 'Drift', 'hephaestus', 'factory', 'surveyor', 'awaiting-owner', 'x', 'x');`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(["audit_runs", "audit_schedules"]));
    expect(tables.filter((name) => name.startsWith("survey_"))).toEqual([]);
    expect(db.prepare("SELECT audit FROM audit_runs").all()).toEqual([]);
    expect(db.prepare("SELECT filed_by, audit FROM issues").all()).toEqual([
      { filed_by: "surveyor", audit: null },
    ]);
    db.close();
  });

  it("keeps the merges recorded before PR titles, which read with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeMergeTitles(db);
    db.exec(`PRAGMA user_version = ${String(latest - 14)}`);
    db.exec(
      "INSERT INTO merges (repo, pr_number, merge_sha, task_id, revert, at) VALUES ('octo/app', 5, 'abc', 1, 0, 'x')",
    );
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT pr_number, title FROM merges").all()).toEqual([
      { pr_number: 5, title: null },
    ]);
    db.close();
  });

  it("keeps the samples stored before IO pressure, which read with none", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeIoPressure(db);
    db.exec(`PRAGMA user_version = ${String(latest - 15)}`);
    db.exec(
      "INSERT INTO metric_samples (source, at, cpu_load, memory_percent, disk_percent) VALUES ('host', '2026-11-25T12:00:00.000Z', 1.5, 40, 60)",
    );
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(
      readSamples(db, "host", new Date("2026-11-25T00:00:00Z"), new Date("2026-11-26T00:00:00Z")),
    ).toEqual([
      {
        at: "2026-11-25T12:00:00.000Z",
        cpuLoad: 1.5,
        memoryPercent: 40,
        diskPercent: 60,
        ioPressure: null,
      },
    ]);
    db.close();
  });

  it("adds the table of resource samples to an installed database", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeMetricSamples(db);
    db.exec(`PRAGMA user_version = ${String(latest - 29)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT COUNT(*) AS n FROM metric_samples").get()).toEqual({ n: 0 });
    db.close();
  });

  it("keeps the tasks recorded before merge holds, which read as not held", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeHoldMerge(db);
    db.exec(`INSERT INTO tasks (id, repo, title, stage, created_at, updated_at)
      VALUES (4, 'octo/app', 'Before holds', 'Merging', 'a', 'b');
      INSERT INTO issues (repo, number, title, author, provenance, state, created_at, updated_at)
      VALUES ('octo/app', 7, 'Before holds', 'hephaestus', 'factory', 'awaiting-owner', 'a', 'b');`);
    db.exec(`PRAGMA user_version = ${String(latest - 31)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(new TaskStore(db).get(4)).toMatchObject({ stage: "Merging", holdMerge: false });
    expect(db.prepare("SELECT hold_merge FROM issues").get()).toEqual({ hold_merge: 0 });
    db.close();
  });

  it("keeps the worker tasks recorded before usage reads, and then records usage reads", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToBeforeWorkerFacts(db);
    db.exec(`DROP TABLE worker_tasks;
      CREATE TABLE worker_tasks (
        id INTEGER PRIMARY KEY,
        environment_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN
          ('deploy', 'claude-sign-in', 'codex-sign-in', 'test-claude', 'test-codex', 'cleanup')),
        client_request_id TEXT NOT NULL UNIQUE,
        message TEXT NOT NULL DEFAULT '',
        thread_id TEXT,
        version INTEGER,
        sha TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
        detail TEXT NOT NULL DEFAULT '{}',
        created_seq INTEGER NOT NULL DEFAULT 0,
        done_seq INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO worker_tasks (id, environment_id, kind, client_request_id, thread_id, status,
        detail, created_seq, done_seq, created_at, updated_at)
      VALUES (7, 'w1', 'deploy', 'r7', 't7', 'succeeded', '{"instances":"wrote"}', 3, 4, 'a', 'b');`);
    db.exec(`PRAGMA user_version = ${String(latest - 33)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    expect(db.prepare("SELECT * FROM worker_tasks").all()).toEqual([
      {
        id: 7,
        environment_id: "w1",
        kind: "deploy",
        client_request_id: "r7",
        message: "",
        thread_id: "t7",
        version: null,
        sha: null,
        status: "succeeded",
        detail: '{"instances":"wrote"}',
        created_seq: 3,
        done_seq: 4,
        created_at: "a",
        updated_at: "b",
      },
    ]);
    db.exec(`INSERT INTO worker_tasks (environment_id, kind, client_request_id, status, created_at,
      updated_at) VALUES ('w1', 'usage', 'r8', 'running', 'c', 'c')`);
    db.close();
  });

  it("keeps the versions saved before titles, which read with a title made from their message", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    let db = openStore(path);
    const latest = userVersion(db);
    backToUntitledVersions(db);
    db.exec(`INSERT INTO config_versions (state, author, message, created_at, document)
      VALUES ('draft', 'improver', 'Tighten the review skill. It missed two failing tests.', 'x', '{}');`);
    db.exec(`PRAGMA user_version = ${String(latest - 47)}`);
    db.close();

    db = openStore(path);
    expect(userVersion(db)).toBe(latest);
    const version = new ConfigStore(db).get(1);
    expect(version).toMatchObject({
      title: "Tighten the review skill",
      message: "Tighten the review skill. It missed two failing tests.",
      state: "draft",
    });
    db.close();
  });
});

describe("transaction", () => {
  function scratch(): Database {
    const db = openStore(":memory:");
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    return db;
  }
  const texts = (db: Database): string[] =>
    (db.prepare("SELECT text FROM notes ORDER BY id").all() as { text: string }[]).map(
      (row) => row.text,
    );

  it("commits every write and returns the function's result", () => {
    const db = scratch();
    const result = transaction(db, () => {
      db.prepare("INSERT INTO notes (text) VALUES (?)").run("a");
      db.prepare("INSERT INTO notes (text) VALUES (?)").run("b");
      return "done";
    });
    expect(result).toBe("done");
    expect(texts(db)).toEqual(["a", "b"]);
    db.close();
  });

  it("rolls back every write when the function throws, and rethrows", () => {
    const db = scratch();
    expect(() => {
      transaction(db, () => {
        db.prepare("INSERT INTO notes (text) VALUES (?)").run("a");
        db.prepare("INSERT INTO notes (text) VALUES (?)").run(null);
      });
    }).toThrow(/NOT NULL/);
    expect(texts(db)).toEqual([]);
    // The connection is out of the failed transaction, so the next one commits.
    transaction(db, () => db.prepare("INSERT INTO notes (text) VALUES (?)").run("c"));
    expect(texts(db)).toEqual(["c"]);
    db.close();
  });

  it("rolls back only a nested call's writes when it throws inside an outer transaction", () => {
    const db = scratch();
    transaction(db, () => {
      db.prepare("INSERT INTO notes (text) VALUES (?)").run("outer");
      expect(() =>
        transaction(db, () => {
          db.prepare("INSERT INTO notes (text) VALUES (?)").run("inner");
          throw new Error("inner failed");
        }),
      ).toThrow("inner failed");
      transaction(db, () => db.prepare("INSERT INTO notes (text) VALUES (?)").run("kept"));
    });
    expect(texts(db)).toEqual(["outer", "kept"]);
    expect(() =>
      transaction(db, () => {
        transaction(db, () => db.prepare("INSERT INTO notes (text) VALUES (?)").run("nested"));
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(texts(db)).toEqual(["outer", "kept"]);
    db.close();
  });

  it("takes the write lock at the start of an immediate transaction", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const first = openStore(path);
    const second = openStore(path);
    second.exec("PRAGMA busy_timeout = 0");
    transaction(
      first,
      () => {
        expect(() => {
          second.exec("BEGIN IMMEDIATE");
        }).toThrow(/locked/);
      },
      { immediate: true },
    );
    second.close();
    first.close();
  });
});

const storeModule = fileURLToPath(new URL("../src/store.ts", import.meta.url));

/** Runs an ES module in a new Node process, which a stray worker thread would keep from exiting. */
function runModule(source: string): SpawnSyncReturns<string> {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", source],
    { encoding: "utf8", timeout: 20_000 },
  );
}

describe("openStore", () => {
  it("commits without an fsync and leaves checkpoints off the main connection", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const db = openStore(join(dir, "state.db"));
    expect(pragma(db, "synchronous")).toBe(1);
    expect(pragma(db, "wal_autocheckpoint")).toBe(0);
    db.close();
    const memory = openStore(":memory:");
    expect(pragma(memory, "synchronous")).toBe(1);
    memory.close();
  });

  it("runs no checkpoint on the main connection however much it writes", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const db = openStore(path);
    const before = statSync(path).size;
    writeMegabytes(db, 8);
    expect(statSync(path).size).toBe(before);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(8_000_000);
    db.close();
  });

  it("lets a command exit after a migration fails, with the store never closed", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const existing = new DatabaseSync(path);
    existing.exec("CREATE TABLE meta (key TEXT)");
    existing.close();
    const run = runModule(
      `import { openStore } from ${JSON.stringify(storeModule)};
       try { openStore(${JSON.stringify(path)}); } catch { console.log("migration failed"); }`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("migration failed\n");
  });

  it("lets a command exit after a checkpoint, with the store never closed", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const run = runModule(
      `import { checkpoint, openStore } from ${JSON.stringify(storeModule)};
       const result = await checkpoint(openStore(${JSON.stringify(path)}));
       console.log(result === undefined ? "none" : "checkpointed");`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("checkpointed\n");
  });

  it("prints no warning that SQLite is experimental", () => {
    const store = fileURLToPath(new URL("../src/store.ts", import.meta.url));
    const run = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { openStore } from ${JSON.stringify(store)}; openStore(":memory:").close();`,
      ],
      { encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toMatch(/SQLite/);
  });
});

describe("schema indexes", () => {
  let directory: string | undefined;

  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  function plan(sql: string): string[] {
    directory = mkdtempSync(join(tmpdir(), "hephaestus-plan-"));
    const db = openStore(join(directory, "state.db"));
    try {
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      return rows.map((row) => row.detail);
    } finally {
      db.close();
    }
  }

  it.each([
    [
      "the script proposals that wait for the owner",
      "SELECT id FROM script_proposals WHERE state = 'draft' ORDER BY id DESC",
      "script_proposals",
    ],
    [
      "the filed script proposals that hold one of some issues",
      `SELECT repo, issue_number AS number FROM script_proposals
       WHERE issue_number IN (?, ?) AND state = 'filed'`,
      "script_proposals",
    ],
    [
      "the factory issues a filer filed under some titles, with their tasks' text",
      `SELECT i.repo, i.number, t.issue_body AS kept_body
       FROM issues i LEFT JOIN tasks t ON t.id = i.task_id
       WHERE i.filed_by = ? AND i.provenance = 'factory' AND i.title IN (?, ?)`,
      "i",
    ],
    [
      "a script proposal's evidence",
      "SELECT environment_id, thread_id, note FROM script_evidence WHERE proposal_id = ? ORDER BY rowid",
      "script_evidence",
    ],
    [
      "the open sub-issues recorded under some issues",
      `SELECT i.parent_repo AS repo, i.parent_number AS number
       FROM json_each(?) p JOIN issues i
         ON i.parent_repo = p.value ->> '$.repo' COLLATE NOCASE
         AND i.parent_number = p.value ->> '$.number'
       WHERE i.closed = 0`,
      "i",
    ],
    [
      "an issue by repo, in any case, and number",
      "SELECT blocked_by FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?",
      "issues",
    ],
    [
      "a task's unfinished blockers by repo, in any case, and issue",
      `SELECT id FROM tasks WHERE repo = ? COLLATE NOCASE AND issue_number = ? AND id <> ?
         AND stage NOT IN ('Done', 'Abandoned') ORDER BY id LIMIT 1`,
      "tasks",
    ],
    [
      "the tasks whose GitHub text is recorded",
      `UPDATE tasks SET github_title = ?, github_body = ?
       WHERE repo = ? COLLATE NOCASE AND issue_number = ? AND stage NOT IN ('Done', 'Abandoned')
         AND issue_body IS NOT NULL
         AND (github_title IS NOT ? OR github_body IS NOT ?)`,
      "tasks",
    ],
    [
      "a task's reviews",
      "SELECT head_sha AS headSha, verdict, at FROM review_results WHERE task_id = ? ORDER BY at",
      "review_results",
    ],
    [
      "a task's threads",
      "SELECT * FROM factory_threads WHERE task_id = ? ORDER BY created_at, thread_id",
      "factory_threads",
    ],
    [
      "the setup job each of some threads on a worker last ran",
      `SELECT w.thread_id AS threadId, w.kind FROM worker_tasks w
       WHERE w.environment_id = ? AND w.thread_id IN (SELECT value FROM json_each(?))
         AND w.id = (SELECT MAX(n.id) FROM worker_tasks n
           WHERE n.environment_id = w.environment_id AND n.thread_id = w.thread_id)`,
      "w",
    ],
    [
      "a thread's items after a position",
      `SELECT item_id AS itemId, position, type, status, text, run_id AS runId FROM thread_items
       WHERE environment_id = ? AND thread_id = ? AND position > ? ORDER BY position, item_id`,
      "thread_items",
    ],
    [
      "the setup turns under way on a worker's factory instance",
      `SELECT client_request_id, environment_id, provider_instance_id, thread_id, after_position,
         run_before, sent, created_at FROM setup_turns
       WHERE environment_id = ? AND provider_instance_id = ?`,
      "setup_turns",
    ],
    [
      "a worker's factory instance's setup thread",
      `SELECT thread_id, started_at FROM setup_threads
       WHERE environment_id = ? AND provider_instance_id = ?`,
      "setup_threads",
    ],
    [
      "the setup threads of the factory instances setup jobs wait on",
      `SELECT t.thread_id FROM setup_waits w JOIN setup_threads t
         ON t.environment_id = w.environment_id AND t.provider_instance_id = w.provider_instance_id`,
      "t",
    ],
    [
      "the engineer and reviewer usage of a set of tasks",
      `SELECT task_id AS taskId, COUNT(*) AS threads, SUM(cost_usd) AS cost,
         SUM(input_tokens) AS input, SUM(output_tokens) AS output
       FROM factory_threads
       WHERE task_id IN (SELECT value FROM json_each(?)) AND kind IN ('implement', 'review')
       GROUP BY task_id`,
      "factory_threads",
    ],
    [
      "the engineer and reviewer threads started in a window",
      `SELECT t.environment_id AS environmentId, t.thread_id AS threadId, t.title AS threadTitle,
         t.created_at AS createdAt, t.status, t.config_version AS configVersion,
         t.kind, t.model, c.id AS taskId, c.repo, c.title,
         t.input_tokens AS input, t.output_tokens AS output, t.cost_usd AS cost
       FROM factory_threads t LEFT JOIN tasks c ON CAST(t.task_id AS INTEGER) = c.id AND t.task_id GLOB '[0-9]*'
       WHERE t.kind IN ('implement', 'review') AND t.created_at >= @since AND t.created_at <= @until
         AND (@repo IS NULL OR c.repo = @repo) ORDER BY t.created_at`,
      "t",
    ],
    [
      "the entries into review of a set of tasks",
      `SELECT j.value AS taskId, (SELECT COUNT(*) FROM task_events e
         WHERE e.task_id = j.value AND e.kind = 'stage:Reviewing') AS entries
       FROM json_each(?) j`,
      "e",
    ],
    [
      "the pending launches",
      "SELECT * FROM factory_launches WHERE status = 'pending' ORDER BY created_at, client_request_id",
      "factory_launches",
    ],
    [
      "a task's pending launch",
      "SELECT 1 FROM factory_launches WHERE task_id = ? AND status = 'pending'",
      "factory_launches",
    ],
    [
      "the running worker tasks",
      "SELECT * FROM worker_tasks WHERE status = 'running' ORDER BY id",
      "worker_tasks",
    ],
    [
      "a worker's latest task of a kind before another task",
      "SELECT id FROM worker_tasks WHERE environment_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1",
      "worker_tasks",
    ],
    [
      "the open audit runs",
      "SELECT id FROM audit_runs WHERE ended_at IS NULL ORDER BY id DESC",
      "audit_runs",
    ],
    [
      "a task's failed lead runs since its last decided one",
      `SELECT to_owner AS toOwner FROM lead_runs
         WHERE task_id = ? AND outcome = 'failed' AND id > COALESCE(
           (SELECT MAX(id) FROM lead_runs WHERE task_id = ? AND outcome = 'decided'), 0)
         ORDER BY id DESC LIMIT ?`,
      "lead_runs",
    ],
    [
      "a task's newest events of some kinds",
      `SELECT id, taskId, at, kind, detail FROM (SELECT id, task_id AS taskId, at, kind, detail
         FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id DESC LIMIT ?)
       UNION ALL SELECT id, taskId, at, kind, detail FROM (SELECT id, task_id AS taskId, at, kind, detail
         FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id DESC LIMIT ?)`,
      "task_events",
    ],
    [
      "a task's last failed lead run",
      `SELECT error FROM lead_runs WHERE task_id = ? AND outcome = 'failed'
         ORDER BY id DESC LIMIT 1`,
      "lead_runs",
    ],
    [
      "the open lead runs",
      "UPDATE lead_runs SET ended_at = ?, outcome = 'stopped', error = ? WHERE ended_at IS NULL",
      "lead_runs",
    ],
    [
      "the latest ended run of each named audit of a project",
      `SELECT id FROM audit_runs WHERE id IN (
         SELECT (SELECT r.id FROM audit_runs r
                 WHERE r.repo = ? AND r.audit = n.value AND r.ended_at IS NOT NULL
                 ORDER BY r.id DESC LIMIT 1)
         FROM json_each(?) n)`,
      "audit_runs",
    ],
    [
      "an audit's last ended runs, newest first",
      `SELECT id, summary FROM audit_runs
         WHERE repo = ? AND audit = ? AND ended_at IS NOT NULL ORDER BY id DESC LIMIT ?`,
      "audit_runs",
    ],
    [
      "a project's open audit run",
      "SELECT audit FROM audit_runs WHERE ended_at IS NULL AND repo = ?",
      "audit_runs",
    ],
    [
      "a project's audit schedules",
      "SELECT repo, audit, schedule, next_run_at FROM audit_schedules WHERE repo = ? COLLATE NOCASE",
      "audit_schedules",
    ],
    [
      "one audit's schedule",
      "DELETE FROM audit_schedules WHERE repo = ? AND audit = ?",
      "audit_schedules",
    ],
    [
      "a project's audits queued to run now",
      "SELECT audit FROM audit_requests WHERE repo = ? COLLATE NOCASE",
      "audit_requests",
    ],
    [
      "one audit queued to run now",
      "DELETE FROM audit_requests WHERE repo = ? AND audit = ?",
      "audit_requests",
    ],
    [
      "a task's advisory review findings",
      "SELECT task_id, head_sha, advisory, at FROM review_results WHERE task_id = ? AND advisory <> '' ORDER BY at DESC",
      "review_results",
    ],
    [
      "a task's found, not fixed list",
      "SELECT task_id, head_sha, items, at FROM not_fixed WHERE task_id = ?",
      "not_fixed",
    ],
    [
      "the queued tasks in queue order",
      "SELECT * FROM tasks WHERE stage = 'Queued' ORDER BY queue_order, id",
      "tasks",
    ],
    ["a project's task ids", "SELECT id FROM tasks WHERE repo = ?", "tasks"],
    [
      "the issues held for the owner",
      "SELECT * FROM issues WHERE state = 'awaiting-owner' AND closed = 0",
      "issues",
    ],
    [
      "the issues queued for a suggestion",
      "UPDATE issues SET suggest_queued_at = NULL WHERE suggest_queued_at IS NOT NULL AND state <> ?",
      "issues",
    ],
    [
      "a thread by its id on any worker",
      "SELECT * FROM factory_threads WHERE thread_id = ?",
      "factory_threads",
    ],
    [
      "the ended threads not settled yet",
      "SELECT * FROM factory_threads WHERE settled_at IS NULL AND status IN (?, ?)",
      "factory_threads",
    ],
    [
      "the launches since a time",
      "SELECT COUNT(*) AS n FROM factory_launches WHERE kind IN (?, ?) AND created_at >= ?",
      "factory_launches",
    ],
    [
      "the task events after an event",
      "SELECT id, task_id AS taskId, at, kind, detail FROM task_events WHERE id > ? ORDER BY id LIMIT ?",
      "task_events",
    ],
    [
      "a task's moves into some stages before an event",
      `SELECT id, task_id AS taskId, at, kind, detail FROM task_events
       WHERE task_id = ? AND id < ? AND kind IN (?, ?) ORDER BY id`,
      "task_events",
    ],
    [
      "the task events of one kind since a time",
      "SELECT task_id, at FROM task_events WHERE kind = 'stage:Done' AND at >= ?",
      "task_events",
    ],
    [
      "the failed tool calls in a time range",
      "SELECT tool, at FROM mcp_calls WHERE ok = 0 AND at >= ? AND at <= ?",
      "mcp_calls",
    ],
    [
      "the failed tool calls since a time",
      "SELECT result FROM mcp_calls WHERE ok = 0 AND at > ?",
      "mcp_calls",
    ],
    [
      "the lead's recent failed tool calls for a task",
      `SELECT result FROM mcp_calls
       WHERE role = 'lead' AND ok = 0 AND at >= ? AND json_valid(arguments) AND (
         json_extract(arguments, '$.kanban_task') = ?
         OR json_extract(arguments, '$.task_id') = ?
         OR (json_extract(arguments, '$.repo') = ? COLLATE NOCASE
             AND json_extract(arguments, '$.issue_number') = ?))`,
      "mcp_calls",
    ],
    [
      "several machines' samples in a time range",
      `SELECT source, at, cpu_load, memory_percent, disk_percent FROM metric_samples
       WHERE source IN (?, ?) AND at >= ? AND at <= ? ORDER BY source, at`,
      "metric_samples",
    ],
    [
      "the merges in a time range, with whether each was reverted",
      `SELECT m.repo, m.pr_number AS prNumber, COALESCE(m.title, c.title) AS title,
         c.issue_number AS issueNumber, m.at AS mergedAt,
         EXISTS (SELECT 1 FROM merges r WHERE r.task_id = m.task_id AND r.revert = 1 AND r.at >= m.at
           AND NOT EXISTS (SELECT 1 FROM merges n WHERE n.task_id = m.task_id AND n.revert = 0
             AND n.at > m.at AND n.at <= r.at)) AS reverted
       FROM merges m JOIN tasks c ON c.id = m.task_id
       WHERE m.revert = 0 AND m.at >= @since AND m.at <= @until AND (@repo IS NULL OR m.repo = @repo)
       ORDER BY m.at`,
      // SQLite names the table by its alias in the plan.
      "m",
    ],
    [
      "the Admitted tasks of admitted issues without a board task",
      `SELECT tasks.id AS taskId, issues.repo, issues.number, issues.title FROM tasks JOIN issues
         ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
           AND issues.task_id = tasks.id
       WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL`,
      "tasks",
    ],
    [
      "the issue of each Admitted task without a board task",
      `SELECT tasks.id AS taskId, issues.repo, issues.number, issues.title FROM tasks JOIN issues
         ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
           AND issues.task_id = tasks.id
       WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL`,
      "issues",
    ],
    [
      "the Admitted tasks without a board task whose issues have parents",
      `WITH RECURSIVE up (task_id, repo, number, above_task, parent_repo, parent_number, depth) AS (
           SELECT tasks.id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, 1
           FROM tasks JOIN issues
             ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
               AND issues.task_id = tasks.id
           JOIN issues parent
             ON parent.repo = issues.parent_repo COLLATE NOCASE AND parent.number = issues.parent_number
           WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL
           UNION ALL
           SELECT up.task_id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, up.depth + 1
           FROM up JOIN issues parent
             ON parent.repo = up.parent_repo COLLATE NOCASE AND parent.number = up.parent_number
           WHERE up.depth < 10
         )
         SELECT up.task_id AS taskId, up.depth, up.repo, up.number, t.id AS aboveTask
         FROM up CROSS JOIN tasks t ON t.id = up.above_task
         WHERE t.started_at IS NOT NULL AND t.stage NOT IN ('Done', 'Abandoned')`,
      "tasks",
    ],
    [
      "the issues above each Admitted task without a board task",
      `WITH RECURSIVE up (task_id, repo, number, above_task, parent_repo, parent_number, depth) AS (
           SELECT tasks.id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, 1
           FROM tasks JOIN issues
             ON issues.repo = tasks.repo COLLATE NOCASE AND issues.number = tasks.issue_number
               AND issues.task_id = tasks.id
           JOIN issues parent
             ON parent.repo = issues.parent_repo COLLATE NOCASE AND parent.number = issues.parent_number
           WHERE tasks.stage = 'Admitted' AND tasks.hermes_task_id IS NULL
           UNION ALL
           SELECT up.task_id, parent.repo, parent.number, parent.task_id, parent.parent_repo,
             parent.parent_number, up.depth + 1
           FROM up JOIN issues parent
             ON parent.repo = up.parent_repo COLLATE NOCASE AND parent.number = up.parent_number
           WHERE up.depth < 10
         )
         SELECT up.task_id AS taskId, up.depth, up.repo, up.number, t.id AS aboveTask
         FROM up CROSS JOIN tasks t ON t.id = up.above_task
         WHERE t.started_at IS NOT NULL AND t.stage NOT IN ('Done', 'Abandoned')`,
      "issues",
    ],
    [
      "an audit's findings waiting on Triage",
      `SELECT COUNT(*) AS n FROM issues
       WHERE repo = ? COLLATE NOCASE AND audit = ? AND ${WAITING_SQL}`,
      "issues",
    ],
    [
      "an audit's findings with unfinished tasks",
      `SELECT COUNT(*) AS n FROM issues i JOIN tasks c ON c.id = i.task_id
       WHERE i.repo = ? COLLATE NOCASE AND i.audit = ? AND i.provenance = 'factory'
         AND i.filed_by = 'auditor' AND c.stage NOT IN ('Done', 'Abandoned')`,
      "i",
    ],
    ["a saved setting", "SELECT value FROM settings WHERE key = ?", "settings"],
    [
      "the saved settings inside a setting",
      "DELETE FROM settings WHERE key > ? AND key < ?",
      "settings",
    ],
    [
      "a setting's audit log",
      `SELECT id, key, author, old_value, new_value, changed_at FROM setting_changes
       WHERE key = ? ORDER BY id DESC LIMIT ?`,
      "setting_changes",
    ],
  ])("looks up %s through an index", (_name, sql, table) => {
    const details = plan(sql);
    expect(details.some((detail) => detail.startsWith(`SEARCH ${table} USING `))).toBe(true);
    expect(details.filter((detail) => detail.startsWith(`SCAN ${table}`))).toEqual([]);
    expect(details.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([]);
  });

  it.each([
    [
      "advisory review findings",
      `SELECT r.task_id, t.repo, t.title, r.head_sha, r.advisory, r.at
       FROM review_results r JOIN tasks t ON t.id = r.task_id
       WHERE r.advisory <> '' ORDER BY r.at DESC LIMIT ?`,
      "review_results_advisory",
    ],
    [
      "found, not fixed lists",
      `SELECT n.task_id, t.repo, t.title, n.head_sha, n.items, n.at
       FROM not_fixed n JOIN tasks t ON t.id = n.task_id
       WHERE n.items <> '[]' ORDER BY n.at DESC LIMIT ?`,
      "not_fixed_listed",
    ],
  ])("reads the latest %s across tasks in index order", (_name, sql, index) => {
    const details = plan(sql);
    expect(details.some((detail) => detail.includes(`USING INDEX ${index}`))).toBe(true);
    expect(details.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([]);
    expect(details.filter((detail) => detail.startsWith("SCAN t"))).toEqual([]);
  });

  it("finds a finished task's unsettled threads and pending launches through indexes", () => {
    const details = plan(
      `SELECT id FROM tasks t
       WHERE stage IN ('Done', 'Abandoned') AND worker_env = ? AND branch IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM factory_threads f
         WHERE f.task_id = CAST(t.id AS TEXT) AND f.settled_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM factory_launches l
         WHERE l.task_id = CAST(t.id AS TEXT) AND l.status = 'pending')`,
    );
    expect(details.filter((detail) => /^SCAN (f|l)\b/.test(detail))).toEqual([]);
  });
});
