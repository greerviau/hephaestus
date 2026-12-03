import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../src/factory/tasks.js";
import { type Database, openStore } from "../src/store.js";
import {
  ALLOWED_SCANS,
  describeViolations,
  failOnViolations,
  installedSuiteGuard,
  installQueryPlanGuard,
  largeTableScan,
  preparedBySource,
} from "./query-plan-guard.js";

describe("query plan guard", () => {
  let db: Database | undefined;
  let uninstall: (() => void) | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
    uninstall?.();
    uninstall = undefined;
  });

  function guarded(): ReturnType<typeof installQueryPlanGuard> {
    const guard = installQueryPlanGuard(() => true);
    uninstall = guard.uninstall;
    db = openStore(":memory:");
    return guard;
  }

  it("catches a keyed query on a large table that no index serves, with its SQL and plan", () => {
    const guard = guarded();
    db?.prepare("SELECT id FROM tasks  WHERE title = ?");
    expect(guard.violations).toEqual([
      { sql: "SELECT id FROM tasks WHERE title = ?", plan: ["SCAN tasks"] },
    ]);
    const message = describeViolations(guard.violations);
    expect(message).toContain("SELECT id FROM tasks WHERE title = ?\n  SCAN tasks");
  });

  it("checks each statement the first time it is prepared", () => {
    const guard = guarded();
    db?.prepare("SELECT id FROM tasks WHERE title = ?");
    db?.prepare("SELECT id FROM tasks WHERE title = ?");
    expect(guard.violations).toHaveLength(1);
  });

  it("finds the table behind an alias", () => {
    const guard = guarded();
    db?.prepare(
      "SELECT c.id FROM tasks AS c JOIN task_events e ON e.task_id = c.id WHERE c.title = ?",
    );
    expect(guard.violations.map((violation) => violation.plan[0])).toEqual(["SCAN c"]);
  });

  it("finds a large table named after a comma, but not a column", () => {
    const guard = guarded();
    db?.prepare(
      "SELECT t.id FROM issues i, tasks t WHERE i.repo = ? COLLATE NOCASE AND i.number = ? AND t.title = i.title",
    );
    db?.prepare("SELECT e.task_id FROM task_events e WHERE e.task_id = ? ORDER BY e.at, e.id");
    expect(guard.violations.map((violation) => violation.sql)).toEqual([
      "SELECT t.id FROM issues i, tasks t WHERE i.repo = ? COLLATE NOCASE AND i.number = ? AND t.title = i.title",
    ]);
  });

  it("fails the test with the statements it caught, once", () => {
    const guard = guarded();
    db?.prepare("SELECT id FROM tasks WHERE title = ?");
    expect(() => {
      failOnViolations(guard);
    }).toThrow(/SELECT id FROM tasks WHERE title = \?\n {2}SCAN tasks/);
    expect(() => {
      failOnViolations(guard);
    }).not.toThrow();
  });

  it("is installed for the suite and catches a scan prepared by Hephaestus's source", () => {
    const suite = installedSuiteGuard();
    expect(suite).toBeDefined();
    const sql = "SELECT * FROM tasks ORDER BY id DESC";
    const reason = ALLOWED_SCANS.get(sql) ?? "";
    ALLOWED_SCANS.delete(sql);
    const store = openStore(":memory:");
    try {
      new TaskStore(store).list();
      expect(suite?.violations.splice(0).map((violation) => violation.sql)).toEqual([sql]);
    } finally {
      ALLOWED_SCANS.set(sql, reason);
      store.close();
    }
  });

  it("passes lookups through a primary key or an index", () => {
    const guard = guarded();
    db?.prepare("SELECT * FROM tasks WHERE id = ?");
    db?.prepare("SELECT * FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?");
    db?.prepare("SELECT * FROM factory_threads WHERE thread_id = ?");
    expect(guard.violations).toEqual([]);
  });

  it("passes a scan of a partial index, which holds only the rows it reads", () => {
    const guard = guarded();
    db?.prepare(
      "SELECT repo, number FROM issues WHERE link_parent IS NOT NULL ORDER BY read_order",
    );
    expect(guard.violations).toEqual([]);
  });

  it("skips statements with no plan to scan, and those SQLite cannot plan", () => {
    const guard = guarded();
    db?.prepare("INSERT INTO task_events (task_id, at, kind, detail) VALUES (?, ?, ?, ?)");
    db?.prepare("PRAGMA user_version");
    db?.prepare("CREATE TABLE scratch (a)");
    db?.prepare("SELECT * FROM meta");
    expect(
      largeTableScan((sql) => {
        throw new Error(sql);
      }, "SELECT * FROM tasks"),
    ).toBeUndefined();
    expect(guard.violations).toEqual([]);
  });

  it("skips statements on the allow list", () => {
    const guard = guarded();
    const [sql = ""] = ALLOWED_SCANS.keys();
    db?.prepare(sql);
    expect(guard.violations).toEqual([]);
  });

  it("removes its wrapper when uninstalled", () => {
    const guard = guarded();
    guard.uninstall();
    db?.prepare("SELECT id FROM tasks WHERE title = ?");
    expect(guard.violations).toEqual([]);
  });

  it("checks statements prepared by Hephaestus's source, not by tests", () => {
    const root = new URL("..", import.meta.url).pathname;
    const frame = (path: string) => `    at fn (${root}${path}:1:1)`;
    const stack = (...paths: string[]) => ["Error", ...paths.map(frame)].join("\n");
    expect(
      preparedBySource(stack("test/query-plan-guard.ts", "src/factory/tasks.ts", "test/a.test.ts")),
    ).toBe(true);
    expect(
      preparedBySource(stack("test/query-plan-guard.ts", "test/a.test.ts", "src/store.ts")),
    ).toBe(false);
    expect(preparedBySource(stack())).toBe(false);
  });

  it("gives every allowed scan a reason, and allows only scans", () => {
    const store = openStore(":memory:");
    try {
      for (const [sql, reason] of ALLOWED_SCANS) {
        expect(reason.length, sql).toBeGreaterThan(0);
        expect(
          largeTableScan((text) => store.prepare(text) as never, sql),
          sql,
        ).toBeDefined();
      }
    } finally {
      store.close();
    }
  });
});
