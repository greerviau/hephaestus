import { describe, expect, it } from "vitest";
import { chartData } from "../../src/factory/chart.js";
import { plotData } from "../../src/factory/plot.js";
import { doneTasks, factoryStats, parseWindow } from "../../src/factory/stats.js";
import { TaskStore } from "../../src/factory/tasks.js";
import { type Database, openStore } from "../../src/store.js";

const NOW = new Date("2026-11-25T12:00:00Z");

function setup(): {
  db: Database;
  finish: (o: {
    doneAt: string;
    merged: boolean;
    rounds?: number;
    earlierRounds?: number;
  }) => number;
} {
  let clock = Date.parse("2026-11-01T10:00:00Z");
  const db = openStore(":memory:");
  const tasks = new TaskStore(db, () => new Date(clock));
  let pr = 0;
  return {
    db,
    finish: (o) => {
      pr += 1;
      clock = Date.parse(o.doneAt);
      const id = tasks.create({ repo: "octo/app", issueNumber: pr, title: "t" }).id;
      tasks.update(id, {
        prNumber: pr,
        rounds: o.rounds ?? 0,
        earlierRounds: o.earlierRounds ?? 0,
      });
      tasks.transition(id, "Queued", "the lead queued the work");
      tasks.transition(id, "Implementing", "work started");
      if (o.merged) tasks.recordMerge("octo/app", pr, "sha", id, false);
      tasks.transition(id, "Done", "merged");
      return id;
    },
  };
}

describe("doneTasks", () => {
  it("is what stats, the review rounds chart, and the tasks plot count: each task's first Done, with its lifetime rounds", () => {
    const { db, finish } = setup();
    // Done before the window, then Done again in it after a revert: its first Done is outside.
    const early = finish({ doneAt: "2026-11-10T10:00:00Z", merged: true, rounds: 5 });
    db.prepare("INSERT INTO task_events (task_id, at, kind, detail) VALUES (?, ?, ?, ?)").run(
      early,
      "2026-11-22T10:00:00Z",
      "stage:Done",
      "merged",
    );
    const restarted = finish({
      doneAt: "2026-11-21T10:00:00Z",
      merged: true,
      rounds: 1,
      earlierRounds: 2,
    });
    const unmerged = finish({ doneAt: "2026-11-23T10:00:00Z", merged: false });

    expect(
      doneTasks(db, parseWindow("7d", NOW), null).map((task) => [
        task.id,
        task.rounds,
        task.mergedAt === null,
      ]),
    ).toEqual([
      [restarted, 3, false],
      [unmerged, 0, true],
    ]);
    const stats = factoryStats(db, { window: "7d", now: NOW });
    expect(stats.completed).toBe(2);
    expect(stats.reviewRounds).toEqual({ average: 1.5, max: 3, count: 2 });
    const chart = chartData(db, { metric: "review_rounds", window: "7d", now: NOW });
    expect(chart.kind === "chart" ? chart.caption : chart.message).toBe(
      "2 completed tasks for all projects, by review rounds: average 1.5, most 3.",
    );
    const plot = plotData(db, {
      dataset: "tasks",
      x: "task",
      y: "review_rounds",
      window: "7d",
      now: NOW,
    });
    if (plot.kind !== "chart" || plot.figure.x.kind !== "category") throw new Error("no chart");
    expect(plot.figure.x.labels).toEqual([`#${String(restarted)}`, `#${String(unmerged)}`]);
    expect(plot.figure.series[0]?.points.map((point) => point.y)).toEqual([3, 0]);
  });

  it("counts Done tasks with no recorded merge in one query, however many there are", () => {
    const { db, finish } = setup();
    for (let i = 0; i < 5; i++) {
      finish({ doneAt: `2026-11-2${String(i)}T10:00:00Z`, merged: i % 2 === 0 });
    }
    const runs: string[] = [];
    const counted: Database = {
      ...db,
      close: () => {
        db.close();
      },
      exec: (sql) => {
        db.exec(sql);
      },
      prepare: (sql) => {
        const statement = db.prepare(sql);
        return {
          ...statement,
          run: (...args) => (runs.push(sql), statement.run(...args)),
          get: (...args) => (runs.push(sql), statement.get(...args)),
          all: (...args) => (runs.push(sql), statement.all(...args)),
          iterate: (...args) => (runs.push(sql), statement.iterate(...args)),
        };
      },
    };

    const chart = chartData(counted, { metric: "merges_per_day", window: "7d", now: NOW });
    expect(chart.kind === "chart" ? chart.caption : chart.message).toContain(
      "2 Done tasks left out because they have no recorded merge time",
    );
    expect(runs.filter((sql) => sql.includes("merges"))).toHaveLength(2);
  });
});
