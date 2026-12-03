import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..") + sep;
const SOURCE = join(ROOT, "src") + sep;

/** Tables that grow with the factory's history, where a full scan in a lookup is a bug. */
export const LARGE_TABLES = new Set([
  "issues",
  "tasks",
  "task_events",
  "factory_threads",
  "factory_launches",
  "thread_items",
  "worker_tasks",
  "mcp_calls",
]);

/**
 * Statements that scan a large table on purpose, by their SQL with whitespace collapsed, each
 * with the reason.
 */
export const ALLOWED_SCANS = new Map<string, string>([
  [
    "SELECT * FROM factory_threads WHERE status NOT IN (?, ?, ?, ?, ?, ?) ORDER BY created_at, thread_id",
    "Threads that have not ended: NOT IN over the ended statuses, which no index can serve.",
  ],
  ["SELECT * FROM issues ORDER BY created_at DESC", "The Issues page lists every issue."],
  [
    "SELECT * FROM mcp_calls WHERE (@role IS NULL OR role = @role) AND (@repo IS NULL OR CASE WHEN NOT json_valid(arguments) THEN 0 WHEN json_type(arguments, '$.repo') = 'text' THEN json_extract(arguments, '$.repo') = @repo WHEN json_type(arguments, '$.task_id') IN ('integer', 'real') THEN json_extract(arguments, '$.task_id') IN (SELECT id FROM tasks WHERE repo = @repo) ELSE 0 END) AND (@text IS NULL OR instr(lower(role || char(10) || tool || char(10) || arguments), lower(@text)) > 0) ORDER BY id DESC LIMIT @limit",
    "The tool call log search matches text in every call.",
  ],
  ["SELECT * FROM tasks ORDER BY id DESC", "The task list with no stage filter shows every task."],
  [
    "SELECT COUNT(*) AS n FROM factory_threads WHERE kind IN (?, ?) AND status NOT IN (?, ?, ?, ?, ?, ?, ?) AND thread_id != ?",
    "Counts running threads: NOT IN over the ended and idle statuses, which no index can serve.",
  ],
  [
    "SELECT SUBSTR(e.kind, 7) AS stage, COUNT(DISTINCT e.task_id) AS n FROM task_events e JOIN tasks c ON c.id = e.task_id WHERE e.kind LIKE 'stage:%' AND e.at >= @since AND e.at <= @until AND (@repo IS NULL OR c.repo = @repo) GROUP BY e.kind ORDER BY MIN(e.id)",
    "A chart of stage changes over a time range; LIKE cannot use the kind index.",
  ],
  [
    "SELECT SUBSTR(m.at, 1, 10) AS day FROM tasks c JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number WHERE (@repo IS NULL OR c.repo = @repo) AND m.at >= @since AND m.at <= @until",
    "A chart of merges over a time range across all tasks.",
  ],
  [
    "SELECT c.id, c.repo, c.started_at AS startedAt, c.rounds + c.earlier_rounds AS rounds, d.doneAt, m.at AS mergedAt, u.threads, u.cost, u.input, u.output FROM (SELECT task_id, MIN(at) AS doneAt FROM task_events WHERE kind = 'stage:Done' GROUP BY task_id) d JOIN tasks c ON c.id = d.task_id LEFT JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number LEFT JOIN (SELECT task_id, COUNT(*) AS threads, SUM(cost_usd) AS cost, SUM(input_tokens) AS input, SUM(output_tokens) AS output FROM factory_threads WHERE kind IN ('implement', 'review') GROUP BY task_id) u ON u.task_id = CAST(c.id AS TEXT) WHERE (@repo IS NULL OR c.repo = @repo) AND d.doneAt >= @since AND d.doneAt <= @until ORDER BY d.doneAt",
    "A plot of every finished task over a time range.",
  ],
  [
    "SELECT e.id, e.task_id AS taskId, e.at, e.kind, e.detail, c.title, c.repo, c.issue_number AS issueNumber FROM task_events e JOIN tasks c ON c.id = e.task_id WHERE @repo IS NULL OR c.repo = @repo ORDER BY e.id DESC LIMIT @limit",
    "The Activity page reads events newest first and stops at the limit.",
  ],
  [
    "SELECT e.id, e.task_id AS taskId, e.at, e.kind, e.detail, c.title, c.repo, c.issue_number AS issueNumber FROM task_events e JOIN tasks c ON c.id = e.task_id WHERE @repo IS NULL OR c.repo = @repo ORDER BY e.id DESC",
    "The Activity page search reads events newest first until it has enough matches.",
  ],
  [
    "SELECT implement_thread AS i, review_thread AS r FROM tasks WHERE stage NOT IN ('Done', 'Abandoned') AND (implement_thread IS NOT NULL OR review_thread IS NOT NULL)",
    "The threads of unfinished tasks: NOT IN over the finished stages, which no index can serve.",
  ],
  [
    "SELECT m.at, c.repo, c.id FROM tasks c JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number WHERE (@repo IS NULL OR c.repo = @repo) AND m.at >= @since AND m.at <= @until ORDER BY m.at",
    "A plot of merges over a time range across all tasks.",
  ],
  [
    "SELECT stage, COUNT(*) AS n FROM tasks WHERE (@repo IS NULL OR repo = @repo) GROUP BY stage ORDER BY stage",
    "Stats count the tasks in every stage.",
  ],
  [
    "SELECT t.created_at AS at, t.kind, t.model, c.id, c.repo, t.input_tokens AS input, t.output_tokens AS output, t.cost_usd AS cost FROM factory_threads t LEFT JOIN tasks c ON CAST(t.task_id AS INTEGER) = c.id AND t.task_id GLOB '[0-9]*' WHERE t.kind IN ('implement', 'review') AND t.created_at >= @since AND t.created_at <= @until AND (@repo IS NULL OR c.repo = @repo) ORDER BY t.created_at",
    "A plot of thread usage over a time range.",
  ],
  [
    "SELECT t.kind, t.model, c.id AS taskId, c.repo, c.title, t.input_tokens AS input, t.output_tokens AS output, t.cost_usd AS cost FROM factory_threads t LEFT JOIN tasks c ON CAST(t.task_id AS INTEGER) = c.id AND t.task_id GLOB '[0-9]*' WHERE t.kind IN ('implement', 'review') AND t.created_at >= @since AND t.created_at <= @until AND (@repo IS NULL OR c.repo = @repo) ORDER BY t.created_at",
    "Stats sum thread usage over a time range.",
  ],
  [
    "SELECT text FROM ( SELECT title AS text FROM tasks UNION ALL SELECT issue_title FROM tasks UNION ALL SELECT issue_body FROM tasks UNION ALL SELECT github_title FROM tasks UNION ALL SELECT github_body FROM tasks UNION ALL SELECT title FROM issues UNION ALL SELECT title FROM pending_issues UNION ALL SELECT body FROM pending_issues ) WHERE text IS NOT NULL",
    "Web research reads the text of every task and issue to keep it out of its searches.",
  ],
]);

type Prepare = (sql: string) => { all(...parameters: string[]): unknown[] };

const NOT_ALIASES = new Set([
  "as",
  "from",
  "where",
  "on",
  "using",
  "join",
  "inner",
  "left",
  "cross",
  "natural",
  "set",
  "order",
  "group",
  "limit",
  "union",
  "values",
  "default",
  "select",
  "having",
  "returning",
  "indexed",
  "not",
]);

export function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

/** Maps each name a statement gives a table, its own name or an alias, to the table. */
function tableNames(sql: string): Map<string, string> {
  const names = new Map<string, string>();
  const pattern = /(\bfrom|\bjoin|\bupdate|\binto|,)\s+(\w+)(?:\s+(?:as\s+)?(\w+))?/gi;
  for (const match of sql.matchAll(pattern)) {
    const table = (match[2] ?? "").toLowerCase();
    // A comma also separates columns, so after one only a large table's name counts as a table.
    if (match[1] === "," && !LARGE_TABLES.has(table)) continue;
    names.set(table, table);
    const alias = match[3]?.toLowerCase();
    if (alias !== undefined && !NOT_ALIASES.has(alias)) names.set(alias, table);
  }
  return names;
}

/**
 * The plan of `sql` when it scans a large table, or undefined when it does not or SQLite cannot
 * plan it. Unbound parameters plan as nulls. A scan of a partial index reads only the rows the
 * index holds, so it does not count.
 */
export function largeTableScan(prepare: Prepare, sql: string): string[] | undefined {
  let details: string[];
  try {
    const rows = prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
    details = rows.map((row) => row.detail);
  } catch {
    return undefined;
  }
  const names = tableNames(sql);
  const scans = details.some((detail) => {
    const scan = /^SCAN (\w+)(?: USING (?:COVERING )?INDEX (\w+))?/.exec(detail);
    if (scan === null) return false;
    const name = (scan[1] ?? "").toLowerCase();
    if (!LARGE_TABLES.has(names.get(name) ?? name)) return false;
    return scan[2] === undefined || !partial(prepare, scan[2]);
  });
  return scans ? details : undefined;
}

function partial(prepare: Prepare, index: string): boolean {
  const row = prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").all(
    index,
  )[0] as { sql: string | null } | undefined;
  return /\bWHERE\b/i.test(row?.sql ?? "");
}

/**
 * Whether the code that called `prepare`, the first frame of the repo's own outside this module,
 * is Hephaestus's source. Tests read whole tables to check results, which the service never runs.
 */
export function preparedBySource(stack: string): boolean {
  const caller = stack
    .split("\n")
    .slice(1)
    .find((frame) => frame.includes(ROOT) && !frame.includes("query-plan-guard"));
  return caller?.includes(SOURCE) ?? false;
}

/** A statement the guard caught scanning a large table. */
export interface Violation {
  sql: string;
  plan: string[];
}

/** The failure message for statements the guard caught. */
export function describeViolations(violations: readonly Violation[]): string {
  const statements = violations.map(
    (violation) => `${violation.sql}\n${violation.plan.map((step) => `  ${step}`).join("\n")}`,
  );
  return [
    "These statements scan a large table. Add an index they can use, or add them to ALLOWED_SCANS in test/query-plan-guard.ts with the reason they must scan:",
    ...statements,
  ].join("\n\n");
}

/** Fails the running test when the guard caught statements since the last check. */
export function failOnViolations(guard: { violations: Violation[] }): void {
  const found = guard.violations.splice(0);
  if (found.length > 0) throw new Error(describeViolations(found));
}

let suiteGuard: ReturnType<typeof installQueryPlanGuard> | undefined;

/** The guard `test/setup.ts` installs for every test file, once it has. */
export function installedSuiteGuard(): ReturnType<typeof installQueryPlanGuard> | undefined {
  return suiteGuard;
}

/** Installs the guard for the whole test file, for `test/setup.ts`. */
export function installSuiteGuard(): ReturnType<typeof installQueryPlanGuard> {
  suiteGuard = installQueryPlanGuard();
  return suiteGuard;
}

/**
 * Wraps node:sqlite's `prepare` so the first time each statement from Hephaestus's source is
 * prepared, its query plan is checked. Returns the violations it finds and a function that
 * removes the wrapper.
 */
export function installQueryPlanGuard(fromSource: (stack: string) => boolean = preparedBySource): {
  violations: Violation[];
  uninstall: () => void;
} {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite",
  ) as typeof import("node:sqlite");
  type Connection = InstanceType<typeof DatabaseSync>;
  const proto = DatabaseSync.prototype;
  const original = Reflect.get<Connection, "prepare">(proto, "prepare");
  const checked = new Set<string>();
  const violations: Violation[] = [];
  proto.prepare = function (this: Connection, sql: string) {
    const statement = original.call(this, sql);
    const key = normalize(sql);
    if (!checked.has(key) && !ALLOWED_SCANS.has(key) && fromSource(new Error().stack ?? "")) {
      checked.add(key);
      const plan = largeTableScan((text) => original.call(this, text), sql);
      if (plan !== undefined) violations.push({ sql: key, plan });
    }
    return statement;
  };
  return {
    violations,
    uninstall: () => {
      proto.prepare = original;
    },
  };
}
