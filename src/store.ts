import { createRequire } from "node:module";
import type { SQLInputValue } from "node:sqlite";
import { Worker } from "node:worker_threads";

type BindValues =
  SQLInputValue[] | [named: Record<string, SQLInputValue>, ...anonymous: SQLInputValue[]];

/**
 * A prepared statement. Rows come back untyped for each caller to name, and counts are numbers
 * because the store never turns on node:sqlite's BigInt reads.
 */
interface Statement {
  run(...parameters: BindValues): { changes: number; lastInsertRowid: number };
  get(...parameters: BindValues): unknown;
  all(...parameters: BindValues): unknown[];
  iterate(...parameters: BindValues): IterableIterator<unknown>;
}

/** Hephaestus's SQLite state database, a node:sqlite connection. */
export interface Database {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
}

// Node prints an ExperimentalWarning when node:sqlite first loads, which would land in every
// command's output and the service journal, so that one warning is dropped while it loads.
const sqlite = (() => {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (text.startsWith("SQLite is an experimental feature")) return;
    (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
  };
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = emitWarning;
  }
})();

const MIGRATIONS: string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   );`,
  `CREATE TABLE config_versions (
     id INTEGER PRIMARY KEY,
     parent_id INTEGER REFERENCES config_versions (id),
     state TEXT NOT NULL CHECK (state IN ('draft', 'approved', 'deployed', 'rejected', 'superseded')),
     author TEXT NOT NULL,
     message TEXT NOT NULL,
     created_at TEXT NOT NULL,
     document TEXT NOT NULL
   );
   CREATE UNIQUE INDEX one_deployed_version ON config_versions (state) WHERE state = 'deployed';`,
  `CREATE TABLE factory_threads (
     environment_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     title TEXT NOT NULL,
     provider_instance_id TEXT NOT NULL,
     model TEXT NOT NULL,
     config_version INTEGER NOT NULL,
     card_id TEXT,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (environment_id, thread_id)
   );
   CREATE TABLE thread_items (
     environment_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     item_id TEXT NOT NULL,
     position INTEGER NOT NULL,
     type TEXT NOT NULL,
     status TEXT NOT NULL,
     text TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (environment_id, thread_id, item_id),
     FOREIGN KEY (environment_id, thread_id) REFERENCES factory_threads (environment_id, thread_id)
   );`,
  `CREATE TABLE factory_launches (
     client_request_id TEXT PRIMARY KEY,
     environment_id TEXT NOT NULL,
     title TEXT NOT NULL,
     provider_instance_id TEXT NOT NULL,
     model TEXT NOT NULL,
     config_version INTEGER NOT NULL,
     card_id TEXT,
     status TEXT NOT NULL CHECK (status IN ('pending', 'launched', 'failed')),
     thread_id TEXT,
     error TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );`,
  `CREATE TABLE hermes_cron_jobs (
     role TEXT NOT NULL,
     name TEXT NOT NULL,
     job_id TEXT NOT NULL,
     PRIMARY KEY (role, name)
   );
   CREATE TABLE hermes_skills (
     role TEXT NOT NULL,
     name TEXT NOT NULL,
     PRIMARY KEY (role, name)
   );`,
  `ALTER TABLE factory_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'factory';
   ALTER TABLE factory_launches ADD COLUMN kind TEXT NOT NULL DEFAULT 'factory';
   CREATE TABLE workers (
     environment_id TEXT PRIMARY KEY,
     label TEXT NOT NULL,
     enabled INTEGER NOT NULL,
     home TEXT,
     deployed_version INTEGER,
     deployed_sha TEXT,
     instance_problem TEXT,
     checked_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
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
   CREATE INDEX worker_tasks_by_worker ON worker_tasks (environment_id, kind, id);`,
  `CREATE TABLE issues (
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     title TEXT NOT NULL,
     author TEXT NOT NULL,
     provenance TEXT NOT NULL CHECK (provenance IN ('factory', 'external')),
     filed_by TEXT,
     state TEXT NOT NULL CHECK (state IN ('admitted', 'awaiting-owner', 'held-cap', 'rejected')),
     card_id INTEGER,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (repo, number)
   );
   CREATE TABLE cards (
     id INTEGER PRIMARY KEY,
     repo TEXT NOT NULL,
     issue_number INTEGER,
     title TEXT NOT NULL,
     stage TEXT NOT NULL,
     hermes_card_id TEXT,
     brief TEXT,
     worker_env TEXT,
     project_id TEXT,
     base_branch TEXT,
     implementer TEXT,
     implement_thread TEXT,
     review_thread TEXT,
     handled_item TEXT,
     pr_number INTEGER,
     head_sha TEXT,
     rounds INTEGER NOT NULL DEFAULT 0,
     escalated_to TEXT,
     reason TEXT,
     waiting TEXT,
     merge_sha TEXT,
     revert_pr INTEGER,
     owner_approved_sha TEXT,
     pending_message TEXT,
     owner_action TEXT CHECK (owner_action IN ('merge', 'revert-merge')),
     branch TEXT,
     head_at TEXT,
     expected_checks TEXT,
     started_at TEXT,
     foreign_merge INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE card_events (
     id INTEGER PRIMARY KEY,
     card_id INTEGER NOT NULL REFERENCES cards (id),
     at TEXT NOT NULL,
     kind TEXT NOT NULL,
     detail TEXT NOT NULL
   );
   CREATE INDEX card_events_by_card ON card_events (card_id, id);
   CREATE TABLE review_results (
     card_id INTEGER NOT NULL REFERENCES cards (id),
     head_sha TEXT NOT NULL,
     reviewer TEXT NOT NULL,
     author TEXT NOT NULL,
     verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'changes')),
     thread_id TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE merges (
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     merge_sha TEXT NOT NULL,
     card_id INTEGER,
     revert INTEGER NOT NULL DEFAULT 0,
     at TEXT NOT NULL,
     PRIMARY KEY (repo, pr_number)
   );
   CREATE TABLE worker_projects (
     environment_id TEXT NOT NULL,
     repo TEXT NOT NULL,
     project_id TEXT NOT NULL,
     PRIMARY KEY (environment_id, repo)
   );
   CREATE TABLE mcp_calls (
     id INTEGER PRIMARY KEY,
     role TEXT NOT NULL,
     tool TEXT NOT NULL,
     arguments TEXT NOT NULL,
     ok INTEGER NOT NULL,
     result TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE notifications (
     id INTEGER PRIMARY KEY,
     at TEXT NOT NULL,
     card_id INTEGER,
     text TEXT NOT NULL,
     dismissed INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE version_evidence (
     version_id INTEGER NOT NULL REFERENCES config_versions (id),
     environment_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     note TEXT NOT NULL DEFAULT ''
   );`,
  `ALTER TABLE notifications ADD COLUMN kind TEXT NOT NULL DEFAULT 'info';`,
  `ALTER TABLE merges ADD COLUMN foreign_merge INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE issues ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;`,
  // The backfills are safe to run on a database that already ran an earlier form of them.
  `UPDATE notifications SET kind = 'escalation' WHERE text LIKE 'Card % needs you: %';
   ALTER TABLE issues ADD COLUMN checked_at TEXT;
   ALTER TABLE cards ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE cards ADD COLUMN reverting INTEGER NOT NULL DEFAULT 0;
   UPDATE cards SET reverting = 1
   WHERE stage NOT IN ('Done', 'Abandoned')
   AND (SELECT MAX(id) FROM card_events WHERE card_id = cards.id AND kind = 'stage:Reverting')
     > COALESCE((SELECT MAX(id) FROM card_events WHERE card_id = cards.id AND kind = 'stage:Implementing'), 0);`,
  // Issue reads are ordered by a counter, which a clock change cannot reorder.
  `ALTER TABLE issues DROP COLUMN checked_at;
   ALTER TABLE issues ADD COLUMN read_order INTEGER NOT NULL DEFAULT 0;`,
  // When Hephaestus settled a finished thread in T3, so each is settled once.
  `ALTER TABLE factory_threads ADD COLUMN settled_at TEXT;`,
  // The policy a card last ran under, so a merge in flight can finish if its project is removed.
  `ALTER TABLE cards ADD COLUMN policy TEXT;`,
  // The chat thread each request came from, so its progress is posted there.
  `CREATE TABLE chat_threads (
     repo TEXT NOT NULL COLLATE NOCASE,
     number INTEGER NOT NULL,
     platform TEXT NOT NULL,
     chat TEXT NOT NULL,
     linked_at TEXT NOT NULL,
     PRIMARY KEY (repo, number)
   );`,
  // The newest card event the thread's catch-up covered; 0 until the catch-up is sent.
  `ALTER TABLE chat_threads ADD COLUMN after_event INTEGER NOT NULL DEFAULT 0;`,
  // A card whose thread stopped on a provider's usage limit waits for it to reset.
  `ALTER TABLE cards ADD COLUMN limit_until TEXT;
   ALTER TABLE cards ADD COLUMN limit_run TEXT;`,
  // Changes to the factory's own skills, instructions, and settings agreed in a chat.
  `CREATE TABLE chat_changes (
     id INTEGER PRIMARY KEY,
     target TEXT NOT NULL,
     summary TEXT NOT NULL,
     conversation TEXT NOT NULL,
     state TEXT NOT NULL,
     before_text TEXT,
     after_text TEXT NOT NULL,
     proposed_at TEXT NOT NULL,
     approval TEXT,
     applied_at TEXT,
     version_id INTEGER,
     error TEXT,
     revert_conversation TEXT,
     revert_request TEXT,
     reverted_at TEXT,
     revert_version_id INTEGER
   );`,
  // What the upload of each file attached to a factory-filed issue returned, for the engineer's instructions.
  `CREATE TABLE issue_attachments (
     repo TEXT NOT NULL COLLATE NOCASE,
     number INTEGER NOT NULL,
     path TEXT NOT NULL,
     name TEXT NOT NULL,
     commit_sha TEXT NOT NULL,
     sha256 TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     PRIMARY KEY (repo, number, path)
   );`,
  // What T3 reported a thread used. NULL means T3 did not report it, which is not zero.
  `ALTER TABLE factory_threads ADD COLUMN input_tokens INTEGER;
   ALTER TABLE factory_threads ADD COLUMN output_tokens INTEGER;
   ALTER TABLE factory_threads ADD COLUMN cost_usd REAL;`,
  // The run that wrote each item, so a thread's result is read from its latest run alone.
  `ALTER TABLE thread_items ADD COLUMN run_id TEXT;`,
  // The run T3 last reported for each factory thread, so a run that wrote no item is still told apart.
  `ALTER TABLE factory_threads ADD COLUMN latest_run_id TEXT;`,
  // Gives the tables and columns the first migrations create their current names.
  `ALTER TABLE cards RENAME TO tasks;
   ALTER TABLE card_events RENAME TO task_events;
   ALTER TABLE tasks RENAME COLUMN hermes_card_id TO hermes_task_id;
   ALTER TABLE task_events RENAME COLUMN card_id TO task_id;
   ALTER TABLE review_results RENAME COLUMN card_id TO task_id;
   ALTER TABLE factory_threads RENAME COLUMN card_id TO task_id;
   ALTER TABLE factory_launches RENAME COLUMN card_id TO task_id;
   ALTER TABLE issues RENAME COLUMN card_id TO task_id;
   ALTER TABLE merges RENAME COLUMN card_id TO task_id;
   ALTER TABLE notifications RENAME COLUMN card_id TO task_id;
   DROP INDEX card_events_by_card;
   CREATE INDEX task_events_by_task ON task_events (task_id, id);`,
  // When a task's start was first asked for while its worker had no free task slot, for its place in the queue.
  // A start asked for while paused, before queues existed, keeps its place from when it was asked.
  `ALTER TABLE tasks ADD COLUMN queued_at TEXT;
   UPDATE tasks SET queued_at = updated_at WHERE stage = 'Admitted' AND brief IS NOT NULL;`,
  // Empty, so the migrations after it keep their numbers.
  "",
  // The lead's queue of work waiting to start, in the lead's order, and its deferrals. A task
  // whose start was asked for before the queue existed waited as Admitted with a brief, or in
  // Implementing with no thread; both move to the queue, oldest request first. A task with a
  // pending or answered launch keeps its stage, since T3 may have its thread, and a task whose
  // launch was refused keeps its worker.
  `ALTER TABLE tasks ADD COLUMN queue_order INTEGER;
   ALTER TABLE tasks ADD COLUMN defer_reason TEXT;
   ALTER TABLE tasks ADD COLUMN defer_after INTEGER;
   ALTER TABLE tasks ADD COLUMN defer_mark INTEGER;
   ALTER TABLE tasks ADD COLUMN triage_since TEXT;
   ALTER TABLE tasks ADD COLUMN triage_alerted INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tasks ADD COLUMN park_pending INTEGER NOT NULL DEFAULT 0;
   CREATE TEMP TABLE queued_on_upgrade AS
     SELECT id, ROW_NUMBER() OVER (ORDER BY COALESCE(queued_at, updated_at), id) AS place
     FROM tasks
     WHERE ((stage = 'Implementing' AND implement_thread IS NULL AND started_at IS NULL)
            OR (stage = 'Admitted' AND brief IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM factory_launches l
                       WHERE l.task_id = CAST(tasks.id AS TEXT) AND l.status IN ('pending', 'launched'));
   UPDATE tasks SET stage = 'Queued', waiting = NULL, version = version + 1, park_pending = 1,
     queue_order = (SELECT place FROM queued_on_upgrade q WHERE q.id = tasks.id),
     worker_env = CASE WHEN EXISTS (SELECT 1 FROM factory_launches l
                                    WHERE l.task_id = CAST(tasks.id AS TEXT))
                  THEN worker_env ELSE NULL END
   WHERE id IN (SELECT id FROM queued_on_upgrade);
   INSERT INTO task_events (task_id, at, kind, detail)
     SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'stage:Queued',
            'moved to the queue: it had not started a thread'
     FROM queued_on_upgrade;
   DROP TABLE queued_on_upgrade;
   ALTER TABLE tasks DROP COLUMN queued_at;`,
  // A version's short title, apart from the message that describes it. A version saved before
  // keeps an empty title, and reads with one made from its message.
  `ALTER TABLE config_versions ADD COLUMN title TEXT NOT NULL DEFAULT '';`,
  // A filing sent to GitHub that no issue is recorded for yet, so an issue GitHub created though
  // its reply was lost is still taken as factory-filed. The attachments are what the upload returned.
  `CREATE TABLE pending_issues (
     repo TEXT NOT NULL COLLATE NOCASE,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     filed_by TEXT NOT NULL,
     attachments TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (repo, title)
   );`,
  // A parked task's re-alert time, and whether an escalation to the owner asks for their answer,
  // which is what can be parked. An escalation from before is taken as a question when the lead
  // handed it on, or when it came from a hold on the board.
  `ALTER TABLE tasks ADD COLUMN defer_until TEXT;
   ALTER TABLE tasks ADD COLUMN owner_question INTEGER NOT NULL DEFAULT 0;
   UPDATE tasks SET owner_question = 1
   WHERE stage = 'Escalated' AND escalated_to = 'owner' AND owner_action IS NULL AND reverting = 0
     AND (reason LIKE 'It was put on hold on the Hermes board%'
          OR (SELECT kind FROM task_events WHERE task_id = tasks.id
              AND kind IN ('escalated:owner', 'stage:Escalated') ORDER BY id DESC LIMIT 1) = 'escalated:owner');`,
  // When a worker cloned a project that loads skills of its own. Only a deploy started after it
  // puts the clone's hook in place, which links the skills into each new worktree.
  `ALTER TABLE worker_projects ADD COLUMN skills_cloned_at TEXT;`,
  // The effort level each factory thread was launched with. NULL means none was set, so the
  // model ran at its own default.
  `ALTER TABLE factory_threads ADD COLUMN effort TEXT;
   ALTER TABLE factory_launches ADD COLUMN effort TEXT;`,
  // Reports the chat agent or the dashboard schedules. `request` and `schedule` are JSON;
  // `next_run_at` is saved before a run posts, so a restart never repeats a run, though a run cut
  // off while posting is lost.
  `CREATE TABLE scheduled_reports (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     platform TEXT NOT NULL,
     chat TEXT NOT NULL,
     request TEXT NOT NULL,
     schedule TEXT NOT NULL,
     next_run_at TEXT NOT NULL,
     last_run_at TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL
   );`,
  // The issue's title and body kept for the task, which its engineer gets, and the latest text
  // intake read from GitHub. A task admitted before has none until its next implement thread starts.
  `ALTER TABLE tasks ADD COLUMN issue_title TEXT;
   ALTER TABLE tasks ADD COLUMN issue_body TEXT;
   ALTER TABLE tasks ADD COLUMN github_title TEXT;
   ALTER TABLE tasks ADD COLUMN github_body TEXT;`,
  // Review rounds outside the current attempt's count, and the lead's restarts. A task's earlier
  // restarts were not counted, so it starts at none.
  `ALTER TABLE tasks ADD COLUMN earlier_rounds INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tasks ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;`,
  // Each search or fetch the chat agent sent out, which its per-conversation and daily caps count.
  `CREATE TABLE research_requests (
     id INTEGER PRIMARY KEY,
     conversation TEXT NOT NULL,
     kind TEXT NOT NULL,
     target TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE INDEX research_requests_at ON research_requests (at);`,
  // An outside issue's body as intake last read it while the issue waits for the owner, for the
  // Triage page. NULL until a poll reads it.
  `ALTER TABLE issues ADD COLUMN body TEXT;`,
  // The screener's runs and the latest suggestion for each outside issue. A run is open while
  // ended_at is NULL, and the MCP server answers the screener only about an open run's issue.
  // related and duplicates are JSON lists of issue numbers that exist in the project.
  `CREATE TABLE screener_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     source_hash TEXT,
     calls INTEGER NOT NULL DEFAULT 0,
     submitted INTEGER NOT NULL DEFAULT 0,
     started_at TEXT NOT NULL,
     ended_at TEXT,
     duration_ms INTEGER,
     outcome TEXT,
     error TEXT
   );
   CREATE TABLE issue_suggestions (
     repo TEXT NOT NULL COLLATE NOCASE,
     number INTEGER NOT NULL,
     verdict TEXT NOT NULL CHECK (verdict IN ('admit', 'reject', 'ask')),
     reason TEXT NOT NULL,
     size TEXT NOT NULL CHECK (size IN ('S', 'M', 'L')),
     urgency TEXT NOT NULL CHECK (urgency IN ('high', 'normal', 'low')),
     urgency_reason TEXT NOT NULL,
     related TEXT NOT NULL,
     duplicates TEXT NOT NULL,
     summary TEXT NOT NULL,
     question TEXT,
     addressed_to_agent INTEGER NOT NULL,
     source_hash TEXT,
     run_id INTEGER,
     created_at TEXT NOT NULL,
     PRIMARY KEY (repo, number)
   );`,
  // When GitHub last changed an outside issue, as the intake poll lists it; the updatedAt the
  // suggestion runs last read the issue's text at, and that text's hash; when a screener run for
  // the issue was queued, NULL when none waits; and whether the owner asked for that run.
  `ALTER TABLE issues ADD COLUMN github_updated_at TEXT;
   ALTER TABLE issues ADD COLUMN checked_updated_at TEXT;
   ALTER TABLE issues ADD COLUMN text_hash TEXT;
   ALTER TABLE issues ADD COLUMN suggest_queued_at TEXT;
   ALTER TABLE issues ADD COLUMN suggest_manual INTEGER NOT NULL DEFAULT 0;`,
  // The question the owner posted on an outside issue from Triage, when, and how many comments
  // the issue had with it; all NULL once someone comments after it.
  `ALTER TABLE issues ADD COLUMN question_url TEXT;
   ALTER TABLE issues ADD COLUMN question_at TEXT;
   ALTER TABLE issues ADD COLUMN question_comments INTEGER;`,
  // The models a task's threads stopped on a usage limit on, as JSON keyed by instance and
  // model, each with when the pipeline counts it as limited until.
  `ALTER TABLE tasks ADD COLUMN limited_models TEXT;`,
  // Worker tasks gain the usage read; SQLite changes a CHECK only by rebuilding the table.
  `CREATE TABLE worker_tasks_next (
     id INTEGER PRIMARY KEY,
     environment_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN
       ('deploy', 'claude-sign-in', 'codex-sign-in', 'test-claude', 'test-codex', 'usage', 'cleanup')),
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
   INSERT INTO worker_tasks_next (id, environment_id, kind, client_request_id, message, thread_id,
     version, sha, status, detail, created_seq, done_seq, created_at, updated_at)
   SELECT id, environment_id, kind, client_request_id, message, thread_id, version, sha, status,
     detail, created_seq, done_seq, created_at, updated_at FROM worker_tasks;
   DROP TABLE worker_tasks;
   ALTER TABLE worker_tasks_next RENAME TO worker_tasks;
   CREATE INDEX worker_tasks_by_worker ON worker_tasks (environment_id, kind, id);`,
  // What each worker last reported about its machine, as JSON, NULL until it reports; and the
  // owner's labels for it, as a JSON list.
  `ALTER TABLE workers ADD COLUMN facts TEXT;
   ALTER TABLE workers ADD COLUMN owner_labels TEXT NOT NULL DEFAULT '[]';`,
  // Whether the owner holds the task's PR for their own merge approval, whatever the policy; a
  // filing and its issue keep the hold asked for until admission gives the issue its task.
  `ALTER TABLE tasks ADD COLUMN hold_merge INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE pending_issues ADD COLUMN hold_merge INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE issues ADD COLUMN hold_merge INTEGER NOT NULL DEFAULT 0;`,
  // When a finished task's worktrees were removed from its worker, or the reason they were kept,
  // and when and how often git failed on their removal; worker tasks gain the worktree cleanup.
  `ALTER TABLE tasks ADD COLUMN worktrees_removed_at TEXT;
   ALTER TABLE tasks ADD COLUMN worktrees_kept TEXT;
   ALTER TABLE tasks ADD COLUMN worktrees_failed_at TEXT;
   ALTER TABLE tasks ADD COLUMN worktrees_failures INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE worker_tasks_next (
     id INTEGER PRIMARY KEY,
     environment_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN
       ('deploy', 'claude-sign-in', 'codex-sign-in', 'test-claude', 'test-codex', 'usage', 'cleanup',
        'worktrees')),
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
   INSERT INTO worker_tasks_next (id, environment_id, kind, client_request_id, message, thread_id,
     version, sha, status, detail, created_seq, done_seq, created_at, updated_at)
   SELECT id, environment_id, kind, client_request_id, message, thread_id, version, sha, status,
     detail, created_seq, done_seq, created_at, updated_at FROM worker_tasks;
   DROP TABLE worker_tasks;
   ALTER TABLE worker_tasks_next RENAME TO worker_tasks;
   CREATE INDEX worker_tasks_by_worker ON worker_tasks (environment_id, kind, id);`,
  // Samples of the host's and each worker's resource use; a NULL reading is one that could not be
  // taken. A worker's sample is stamped with its report's time, so each report is kept once.
  `CREATE TABLE metric_samples (
     source TEXT NOT NULL,
     at TEXT NOT NULL,
     cpu_load REAL,
     memory_percent REAL,
     disk_percent REAL,
     PRIMARY KEY (source, at)
   );
   CREATE INDEX metric_samples_by_at ON metric_samples (at);`,
  // Each issue's links as the intake poll last listed them: the issue it is a sub-issue of, whether
  // it has sub-issues, and a JSON list of the issues that block it. An issue tree is derived from
  // the parent links, so it is not stored apart.
  `ALTER TABLE issues ADD COLUMN parent_repo TEXT;
   ALTER TABLE issues ADD COLUMN parent_number INTEGER;
   ALTER TABLE issues ADD COLUMN container INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE issues ADD COLUMN blocked_by TEXT NOT NULL DEFAULT '[]';
   CREATE INDEX issues_parent ON issues (parent_repo COLLATE NOCASE, parent_number);`,
  // Each open container issue's sub-issue list as intake last read it, in GitHub's order, with
  // sub-issues in repos that are not factory projects, which intake tracks nowhere else.
  `CREATE TABLE sub_issues (
     parent_repo TEXT NOT NULL COLLATE NOCASE,
     parent_number INTEGER NOT NULL,
     position INTEGER NOT NULL,
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     title TEXT NOT NULL,
     state TEXT NOT NULL,
     state_reason TEXT,
     container INTEGER NOT NULL,
     PRIMARY KEY (parent_repo, parent_number, position)
   );`,
  // The screener reads a waiting issue tree as a whole: each listed sub-issue's body, the hash of
  // the tree's sub-issue text when a top issue was last checked, and the tree each run was given.
  `ALTER TABLE sub_issues ADD COLUMN body TEXT NOT NULL DEFAULT '';
   ALTER TABLE issues ADD COLUMN tree_hash TEXT;
   ALTER TABLE screener_runs ADD COLUMN tree TEXT NOT NULL DEFAULT '[]';`,
  // The text of the issues above a task's issue when it was admitted, for its implement threads.
  "ALTER TABLE tasks ADD COLUMN issue_ancestors TEXT NOT NULL DEFAULT '[]';",
  // The sub-issue list a container issue had when Hephaestus closed it, so a reopen sticks.
  "ALTER TABLE issues ADD COLUMN closed_list TEXT;",
  // Whether a task's deferral is Hephaestus's own, for issues that block its issue on GitHub.
  "ALTER TABLE tasks ADD COLUMN defer_blocked INTEGER NOT NULL DEFAULT 0;",
  // The parent a filing named, kept until GitHub has the filed issue under it.
  `ALTER TABLE pending_issues ADD COLUMN parent INTEGER;
   ALTER TABLE issues ADD COLUMN link_parent INTEGER;`,
  // Lookups match a repo in any case, which the BINARY primary key of issues cannot serve; the
  // rest are lookups every service tick makes.
  `CREATE INDEX issues_by_repo ON issues (repo COLLATE NOCASE, number);
   CREATE INDEX tasks_by_issue ON tasks (repo COLLATE NOCASE, issue_number);
   CREATE INDEX factory_threads_by_task ON factory_threads (task_id, created_at, thread_id);
   CREATE INDEX factory_launches_by_status ON factory_launches (status, created_at, client_request_id);
   CREATE INDEX factory_launches_by_task ON factory_launches (task_id, status);
   CREATE INDEX worker_tasks_by_status ON worker_tasks (status);`,
  // Review findings that do not block, kept with their verdict, and the "Found, not fixed" items
  // a task's PR body listed at its latest head, for the task page and the lead's and improver's reads.
  `ALTER TABLE review_results ADD COLUMN advisory TEXT NOT NULL DEFAULT '';
   CREATE INDEX review_results_by_task ON review_results (task_id, at);
   CREATE INDEX review_results_advisory ON review_results (at) WHERE advisory <> '';
   CREATE TABLE not_fixed (
     task_id INTEGER PRIMARY KEY REFERENCES tasks (id),
     head_sha TEXT NOT NULL,
     items TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE INDEX not_fixed_listed ON not_fixed (at) WHERE items <> '[]';`,
  // Lookups by stage, state, event kind, thread, or exact repo, and the few rows a pass revisits,
  // which otherwise read every row ever written.
  `CREATE INDEX tasks_by_stage ON tasks (stage, queue_order, id);
   CREATE INDEX issues_by_state ON issues (state, closed);
   CREATE INDEX task_events_by_kind ON task_events (kind, at);
   CREATE INDEX factory_threads_by_thread ON factory_threads (thread_id);
   CREATE INDEX factory_threads_by_settled ON factory_threads (settled_at, status);
   CREATE INDEX factory_launches_by_created ON factory_launches (created_at);
   CREATE INDEX issues_by_link_parent ON issues (read_order) WHERE link_parent IS NOT NULL;
   CREATE INDEX issues_by_suggest_queued ON issues (suggest_queued_at)
     WHERE suggest_queued_at IS NOT NULL;
   CREATE INDEX tasks_by_repo ON tasks (repo);
   CREATE INDEX mcp_calls_by_failure ON mcp_calls (ok, at);`,
  // The design survey's runs, one project each, and each project's next run. A run is open while
  // ended_at is NULL, and the MCP server answers the surveyor only about an open run's project.
  `CREATE TABLE survey_runs (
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
   );`,
  // Whether GitHub's rate limit stopped one of a screener run's reads, which says why it failed.
  "ALTER TABLE screener_runs ADD COLUMN rate_limited INTEGER NOT NULL DEFAULT 0;",
  // A thread's working time summed over its runs, and when its status last changed, which starts
  // the span the next status change adds. work_ms is NULL for a thread recorded before either.
  `ALTER TABLE factory_threads ADD COLUMN work_ms INTEGER;
   ALTER TABLE factory_threads ADD COLUMN status_at TEXT;`,
  // The share of time all non-idle tasks were stalled on IO at once; the load average counts IO
  // waits that CPU use does not.
  "ALTER TABLE metric_samples ADD COLUMN io_pressure REAL;",
  // The merged PR's title, for the changelog report; NULL for a revert or a merge recorded before.
  // The indexes serve the changelog's merges in a time range and the reverts of a task's merge.
  `ALTER TABLE merges ADD COLUMN title TEXT;
   CREATE INDEX merges_by_at ON merges (at);
   CREATE INDEX merges_by_task ON merges (task_id, at);`,
  // Audits replace the design survey, and its runs are not kept. Each audit run covers one audit of
  // one project, and each audit has its own next run. A run is open while ended_at is NULL, and the
  // MCP server answers the auditor only about an open run's project. A finding keeps the name of
  // the audit that filed it, and so does a filing that waits to be found on GitHub.
  `DROP TABLE survey_runs;
   DROP TABLE survey_schedules;
   CREATE TABLE audit_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     repo TEXT NOT NULL COLLATE NOCASE,
     audit TEXT NOT NULL,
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
   CREATE INDEX audit_runs_open ON audit_runs (ended_at);
   CREATE INDEX audit_runs_ended ON audit_runs (repo, audit, id) WHERE ended_at IS NOT NULL;
   CREATE TABLE audit_schedules (
     repo TEXT NOT NULL COLLATE NOCASE,
     audit TEXT NOT NULL,
     schedule TEXT NOT NULL,
     next_run_at TEXT NOT NULL,
     PRIMARY KEY (repo, audit)
   );
   ALTER TABLE issues ADD COLUMN audit TEXT;
   ALTER TABLE pending_issues ADD COLUMN audit TEXT;`,
  // A project script the improver suggests, which waits for the owner. Approving it files an
  // issue on the project, whose number the row keeps. filing_at marks an approval that started
  // filing, and the issues index finds its issue by title when the filing lost its reply.
  `CREATE TABLE script_proposals (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     repo TEXT NOT NULL COLLATE NOCASE,
     title TEXT NOT NULL,
     message TEXT NOT NULL,
     purpose TEXT NOT NULL,
     inputs TEXT NOT NULL,
     outputs TEXT NOT NULL,
     path TEXT NOT NULL,
     saves TEXT NOT NULL,
     checked TEXT NOT NULL,
     tasks TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'draft',
     issue_number INTEGER,
     filing_at TEXT,
     created_at TEXT NOT NULL,
     decided_at TEXT
   );
   CREATE INDEX script_proposals_by_state ON script_proposals (state, id);
   CREATE INDEX script_proposals_by_issue ON script_proposals (issue_number);
   CREATE TABLE script_evidence (
     proposal_id INTEGER NOT NULL REFERENCES script_proposals (id),
     environment_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     note TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX script_evidence_by_proposal ON script_evidence (proposal_id);
   CREATE INDEX issues_by_filed_title ON issues (filed_by, title);`,
  // An audit the owner asked to run now, waiting for its turn. A run asked for this way leaves the
  // audit's schedule alone, so it is kept apart from audit_schedules, whose rows only on audits have.
  `CREATE TABLE audit_requests (
     repo TEXT NOT NULL COLLATE NOCASE,
     audit TEXT NOT NULL,
     requested_at TEXT NOT NULL,
     PRIMARY KEY (repo, audit)
   );`,
  // Each audit run counts the findings of its audit the owner has not handled.
  "CREATE INDEX issues_by_audit ON issues (repo COLLATE NOCASE, audit) WHERE audit IS NOT NULL;",
  // The auditor's summary of a run, which says what it read and why it filed what it did. NULL on
  // a run that ended without one.
  "ALTER TABLE audit_runs ADD COLUMN summary TEXT;",
  // Nothing reads the flag the queue's migration set, so the column goes.
  "ALTER TABLE tasks DROP COLUMN park_pending;",
  // Each run of the lead Hephaestus starts for a task that waits on it, and the index its prompt
  // reads a task's newest events of a few kinds through, however long the task's history. A run is open while
  // ended_at is NULL. to_owner marks the failed run that sent its task to the owner, so the
  // failures counted toward the next escalation start after it.
  `CREATE TABLE lead_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id INTEGER NOT NULL REFERENCES tasks (id),
     started_at TEXT NOT NULL,
     ended_at TEXT,
     outcome TEXT,
     error TEXT,
     to_owner INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX IF NOT EXISTS lead_runs_by_outcome ON lead_runs (task_id, outcome, id);
   CREATE INDEX lead_runs_open ON lead_runs (ended_at);
   CREATE INDEX task_events_by_task_kind ON task_events (task_id, kind, id);`,
  // The merged PR's size as GitHub counted it when Hephaestus merged it. NULL on a revert and on a
  // merge recorded without one, which Analytics shows as not recorded rather than as zero.
  `ALTER TABLE merges ADD COLUMN additions INTEGER;
   ALTER TABLE merges ADD COLUMN deletions INTEGER;
   ALTER TABLE merges ADD COLUMN changed_files INTEGER;`,
  // The thread usage reads of stats, plots, and Analytics read the threads started in a window.
  "CREATE INDEX factory_threads_by_created ON factory_threads (created_at);",
  // The setup thread on each worker's factory instance that takes its setup jobs as turns, each
  // turn under way with where its reply starts, the lookup of the setup job a thread last ran, and
  // the read of a thread's items after the position a turn's reply starts at.
  `CREATE TABLE setup_threads (
     environment_id TEXT NOT NULL,
     provider_instance_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     started_at TEXT NOT NULL,
     PRIMARY KEY (environment_id, provider_instance_id)
   );
   CREATE TABLE setup_turns (
     client_request_id TEXT PRIMARY KEY,
     environment_id TEXT NOT NULL,
     provider_instance_id TEXT NOT NULL,
     thread_id TEXT,
     after_position INTEGER NOT NULL,
     run_before TEXT,
     sent INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL
   );
   CREATE INDEX setup_turns_by_instance ON setup_turns (environment_id, provider_instance_id);
   CREATE INDEX worker_tasks_by_thread ON worker_tasks (environment_id, thread_id, id);
   CREATE INDEX thread_items_by_position ON thread_items (environment_id, thread_id, position, item_id);`,
  // Factory settings saved apart from config versions, by config path, and the audit log of each
  // save with the value before and after, which the dashboard lists newest first, also by key.
  `CREATE TABLE settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE setting_changes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     key TEXT NOT NULL,
     author TEXT NOT NULL CHECK (author IN ('dashboard', 'chat')),
     old_value TEXT,
     new_value TEXT NOT NULL,
     changed_at TEXT NOT NULL
   );
   CREATE INDEX setting_changes_by_key ON setting_changes (key, id);`,
  // The setup job that waits on each worker's factory instance while its setup thread is busy, so
  // that thread is not settled before the job sends its turn there, and a count of the messages
  // sent to each thread, so a settle whose reply comes after a newer send does not record it.
  `CREATE TABLE setup_waits (
     client_request_id TEXT PRIMARY KEY,
     environment_id TEXT NOT NULL,
     provider_instance_id TEXT NOT NULL
   );
   ALTER TABLE factory_threads ADD COLUMN sends INTEGER NOT NULL DEFAULT 0;`,
  // Whether Hephaestus parked a task's board task because a pause holds it, to hand back on resume.
  "ALTER TABLE tasks ADD COLUMN pause_parked INTEGER NOT NULL DEFAULT 0;",
];

const depths = new WeakMap<Database, number>();

/**
 * Runs `fn` in one transaction and returns its result: the writes commit together when it
 * returns and roll back together when it throws. A nested call runs in a savepoint, so its own
 * failure rolls back only its writes. `immediate` takes the write lock when the outer
 * transaction begins.
 */
export function transaction<T>(
  db: Database,
  fn: () => T,
  options: { immediate?: boolean } = {},
): T {
  const depth = depths.get(db) ?? 0;
  const savepoint = `hephaestus_${String(depth)}`;
  const begin = options.immediate === true ? "BEGIN IMMEDIATE" : "BEGIN";
  db.exec(depth === 0 ? begin : `SAVEPOINT ${savepoint}`);
  depths.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    } catch {
      // SQLite has already rolled the transaction back for some errors, such as a full disk.
    }
    throw error;
  } finally {
    depths.set(db, depth);
  }
}

/** The schema version the migrations have reached, from SQLite's `user_version`. */
export function userVersion(db: Database): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

/** One WAL checkpoint the worker ran, with its start and end in ms since the epoch. */
export interface Checkpoint {
  started: number;
  finished: number;
  /** Whether another connection kept SQLite from finishing it. */
  busy: boolean;
  /** Frames in the WAL, and how many of them are now in the database file. */
  log: number;
  checkpointed: number;
}

/** How often the service checkpoints the WAL. */
export const CHECKPOINT_INTERVAL_MS = 5_000;

/** The longest close waits for the worker to close its connection. */
const STOP_WAIT_MS = 10_000;

type CheckpointReply = { id: number; checkpoint: Checkpoint } | { id: number; failure: string };

/**
 * The worker's code. Node runs it from its source text, so the same code works from dist and
 * from the TypeScript sources, and it may use only require and its own locals.
 */
function checkpointWorker(require: NodeJS.Require): void {
  const threads = require("node:worker_threads") as typeof import("node:worker_threads");
  const parentPort = threads.parentPort;
  const { path, closed } = threads.workerData as { path: string; closed: Int32Array };
  const signalClosed = (): void => {
    Atomics.store(closed, 0, 1);
    Atomics.notify(closed, 0);
  };
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = () => undefined;
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  process.emitWarning = emitWarning;
  let db: InstanceType<typeof DatabaseSync>;
  try {
    db = new DatabaseSync(path);
  } catch (error) {
    signalClosed();
    throw error;
  }
  const now = (): number => performance.timeOrigin + performance.now();
  parentPort?.on("message", (message: { id: number; hold?: Int32Array } | "stop") => {
    if (message === "stop") {
      try {
        db.close();
      } finally {
        signalClosed();
        parentPort.close();
      }
      return;
    }
    const { id, hold } = message;
    if (hold !== undefined) {
      Atomics.store(hold, 1, 1);
      Atomics.notify(hold, 1);
      Atomics.wait(hold, 0, 1);
    }
    const started = now();
    try {
      // PASSIVE never waits on the main connection's readers or writers, so it cannot stall them.
      const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      parentPort.postMessage({
        id,
        checkpoint: {
          started,
          finished: now(),
          busy: row.busy !== 0,
          log: row.log,
          checkpointed: row.checkpointed,
        },
      });
    } catch (error) {
      parentPort.postMessage({
        id,
        failure: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/**
 * A worker thread with its own connection to a WAL database, which checkpoints it on request so
 * the fsyncs a checkpoint makes never block the main thread.
 */
class Checkpoints {
  private readonly worker: Worker;
  private readonly closed = new Int32Array(new SharedArrayBuffer(4));
  private readonly pending = new Map<
    number,
    { resolve: (checkpoint: Checkpoint) => void; reject: (error: Error) => void }
  >();
  private nextId = 0;

  constructor(path: string, onStop: (error: Error) => void) {
    this.worker = new Worker(`(${checkpointWorker.toString()})(require)`, {
      eval: true,
      // The parent's flags, such as --input-type=module, would stop the worker's source from
      // running as a script.
      execArgv: [],
      workerData: { path, closed: this.closed },
    });
    this.worker.on("message", (reply: CheckpointReply) => {
      const waiting = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      // The worker keeps the process alive only while a checkpoint waits, so a command that opened
      // the store still exits.
      if (this.pending.size === 0) this.worker.unref();
      if ("checkpoint" in reply) waiting?.resolve(reply.checkpoint);
      else waiting?.reject(new Error(reply.failure));
    });
    this.worker.on("error", (error) => {
      Atomics.store(this.closed, 0, 1);
      for (const waiting of this.pending.values()) waiting.reject(error);
      this.pending.clear();
      onStop(error);
    });
  }

  run(hold: Int32Array | undefined): Promise<Checkpoint> {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.ref();
      this.worker.postMessage(hold === undefined ? { id } : { id, hold });
    });
  }

  /** Stops the worker and waits until its connection is closed. */
  stop(): void {
    if (Atomics.load(this.closed, 0) === 1) return;
    this.worker.postMessage("stop");
    Atomics.wait(this.closed, 0, 0, STOP_WAIT_MS);
  }
}

/** The file path of each store with a database file, and its checkpoint worker once one runs. */
const files = new WeakMap<Database, { path: string; worker?: Checkpoints; stopped?: boolean }>();

/**
 * Checkpoints a store's WAL on a worker thread, which starts on the first call, and resolves with
 * the result. Resolves with undefined for a store in memory, and for one whose worker stopped,
 * since that store has gone back to SQLite's own checkpoints. A test passes hold, an Int32Array of
 * two, with its first value 1 to hold the worker in its checkpoint pass, before the checkpoint
 * statement, until it sets that value to 0. The worker sets the second value to 1 once it waits.
 */
export async function checkpoint(db: Database, hold?: Int32Array): Promise<Checkpoint | undefined> {
  const file = files.get(db);
  if (file === undefined || file.stopped === true) return undefined;
  file.worker ??= new Checkpoints(file.path, (error) => {
    file.stopped = true;
    // Without the worker, the store must checkpoint on the main thread or the WAL grows forever.
    try {
      db.exec("PRAGMA wal_autocheckpoint = 1000");
    } catch {
      // The store closed while the worker stopped, so nothing is left to checkpoint.
    }
    console.error("The state database's checkpoint worker stopped", error);
  });
  return file.worker.run(hold);
}

/** Opens Hephaestus's SQLite state database and applies any pending migrations. */
export function openStore(path: string): Database {
  return openStoreAt(path, MIGRATIONS.length);
}

/**
 * The position in the migration list of the one migration whose SQL contains the marker, which is
 * the schema version a database has just before that migration. Throws unless exactly one does.
 */
export function migrationIndex(marker: string): number {
  const matches = [...MIGRATIONS.keys()].filter((index) => MIGRATIONS[index]?.includes(marker));
  const [index] = matches;
  if (index === undefined || matches.length > 1) {
    throw new Error(
      `"${marker}" names ${String(matches.length)} migrations, at ${matches.join(", ") || "none"}; a marker must name exactly one`,
    );
  }
  return index;
}

/**
 * Opens the state database with only the first version migrations applied, so a test can start
 * an upgrade from the schema an older build left. openStore applies the rest.
 */
export function openStoreAt(path: string, version: number): Database {
  const db = new sqlite.DatabaseSync(path) as unknown as Database;
  // Writers from other processes, such as a CLI command beside the service, wait for the lock.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  // In WAL mode a commit then makes no fsync except when it restarts a fully checkpointed WAL.
  // An OS crash can lose the last commits, but nothing can corrupt the database.
  db.exec("PRAGMA synchronous = NORMAL");
  const applied = userVersion(db);
  for (const [index, sql] of MIGRATIONS.slice(0, version).entries()) {
    if (index < applied) continue;
    transaction(db, () => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${String(index + 1)}`);
    });
  }
  if (path !== ":memory:" && path !== "") {
    // Checkpoints run on a worker thread, through checkpoint, so no commit here waits on one.
    db.exec("PRAGMA wal_autocheckpoint = 0");
    const file: { path: string; worker?: Checkpoints } = { path };
    files.set(db, file);
    const close = db.close.bind(db);
    db.close = () => {
      file.worker?.stop();
      close();
    };
  }
  return db;
}
