import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { renderChart } from "../../src/factory/chart-image.js";
import {
  MAX_PLOT_POINTS,
  plotData,
  type PlotGroup,
  type PlotMeasure,
} from "../../src/factory/plot.js";
import { TaskStore } from "../../src/factory/tasks.js";
import { openStore } from "../../src/store.js";
import { ThreadEvents } from "../../src/t3/events.js";

const NOW = new Date("2026-11-25T12:00:00Z");

function setup() {
  let clock = Date.parse("2026-11-20T10:00:00Z");
  const db = openStore(":memory:");
  const now = (): Date => new Date(clock);
  const tasks = new TaskStore(db, now);
  const events = new ThreadEvents(db, now);
  const at = (iso: string): void => {
    clock = Date.parse(iso);
  };
  let pr = 0;
  /** A task that starts at `startedAt` and is merged and Done at `doneAt`. */
  const finish = (o: {
    repo?: string;
    startedAt?: string;
    doneAt: string;
    merged?: boolean;
    rounds?: number;
  }): number => {
    pr += 1;
    at(o.startedAt ?? o.doneAt);
    const repo = o.repo ?? "octo/app";
    const id = tasks.create({ repo, issueNumber: pr, title: `task ${String(pr)}` }).id;
    tasks.update(id, {
      prNumber: pr,
      rounds: o.rounds ?? 0,
      ...(o.startedAt === undefined ? {} : { startedAt: new Date(o.startedAt).toISOString() }),
    });
    tasks.transition(id, "Queued", "the lead queued the work");
    tasks.transition(id, "Implementing", "work started");
    at(o.doneAt);
    if (o.merged ?? true) tasks.recordMerge(repo, pr, "sha", id, false);
    tasks.transition(id, "Done", "merged");
    return id;
  };
  let thread = 0;
  /** An engineer or reviewer thread of `taskId` started at `at`, with the usage given. */
  const run = (o: {
    taskId: number;
    at: string;
    kind?: "implement" | "review";
    model?: string;
    cost?: number;
    tokens?: [number, number];
  }): void => {
    thread += 1;
    at(o.at);
    const threadId = `t${String(thread)}`;
    events.recordThread({
      environmentId: "w1",
      threadId,
      title: "thread",
      providerInstanceId: "i",
      model: o.model ?? "m1",
      configVersion: 1,
      taskId: String(o.taskId),
      kind: o.kind ?? "implement",
    });
    events.setUsage("w1", threadId, {
      ...(o.cost === undefined ? {} : { costUsd: o.cost }),
      ...(o.tokens === undefined ? {} : { inputTokens: o.tokens[0], outputTokens: o.tokens[1] }),
    });
  };
  return { db, tasks, finish, run };
}

function plot(
  db: ReturnType<typeof openStore>,
  measure: PlotMeasure,
  by: PlotGroup,
  extra: { window?: string; repo?: string } = {},
) {
  const result = plotData(db, { measure, by, window: "7d", now: NOW, ...extra });
  if (result.kind !== "chart") throw new Error(`expected a chart, got: ${result.message}`);
  return result;
}

describe("plotData", () => {
  it("puts each recorded merge in the UTC hour of its merged_at time", () => {
    const { db, tasks, finish } = setup();
    finish({ doneAt: "2026-11-25T09:05:00Z" });
    finish({ doneAt: "2026-11-25T09:55:00Z" });
    finish({ doneAt: "2026-11-25T11:30:00Z" });
    finish({ doneAt: "2026-11-24T10:00:00Z" }); // outside a 6h window
    finish({ doneAt: "2026-11-25T10:00:00Z", merged: false });

    const chart = plot(db, "merges", "hour", { window: "6h" });
    expect(chart.bars).toEqual([
      { label: "06h", value: 0 },
      { label: "07h", value: 0 },
      { label: "08h", value: 0 },
      { label: "09h", value: 2 },
      { label: "10h", value: 0 },
      { label: "11h", value: 1 },
      { label: "12h", value: 0 },
    ]);
    // The bars agree with the merge times the task tools report.
    const mergedAt = tasks
      .list()
      .map((task) => tasks.mergedAt(task.repo, task.prNumber))
      .filter((at): at is string => at !== null && at >= "2026-11-25T06:00:00.000Z");
    expect(mergedAt.map((at) => at.slice(11, 13)).sort()).toEqual(["09", "09", "11"]);
    expect(chart.title).toBe("Merges by hour, last 6h");
    expect(chart.caption).toContain("by UTC hour: 3 in all");
  });

  it("labels hours with their day when the window spans days", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-25T09:05:00Z" });
    const chart = plot(db, "merges", "hour", { window: "24h" });
    expect(chart.bars).toHaveLength(25);
    expect(chart.bars[0]?.label).toBe("11-24 12h");
    expect(chart.bars.find((bar) => bar.value === 1)?.label).toBe("11-25 09h");
  });

  it("plots cost per day from recorded thread cost, leaving out threads with none", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-24T12:00:00Z" });
    run({ taskId: task, at: "2026-11-23T08:00:00Z", cost: 1.25 });
    run({ taskId: task, at: "2026-11-23T20:00:00Z", cost: 0.5, kind: "review" });
    run({ taskId: task, at: "2026-11-24T08:00:00Z", cost: 2 });
    run({ taskId: task, at: "2026-11-24T09:00:00Z" });

    const chart = plot(db, "cost_usd", "day", { window: "3d" });
    expect(chart.bars).toEqual([
      { label: "11-22", value: 0 },
      { label: "11-23", value: 1.75 },
      { label: "11-24", value: 2 },
      { label: "11-25", value: 0 },
    ]);
    expect(chart.caption).toContain("3.75 in all");
    expect(chart.caption).toContain("1 thread left out because it has no recorded cost");
    expect(plot(db, "cost_usd", "role", { window: "3d" }).bars).toEqual([
      { label: "engineer", value: 3.25 },
      { label: "reviewer", value: 0.5 },
    ]);
  });

  it("plots cycle time per task in task order, and averages it per day", () => {
    const { db, finish } = setup();
    const a = finish({ startedAt: "2026-11-24T00:00:00Z", doneAt: "2026-11-24T06:00:00Z" });
    const b = finish({ startedAt: "2026-11-23T12:00:00Z", doneAt: "2026-11-24T12:00:00Z" });
    finish({ doneAt: "2026-11-25T06:00:00Z" });

    const perTask = plot(db, "cycle_time_hours", "task");
    expect(perTask.bars).toEqual([
      { label: `#${String(a)}`, value: 6 },
      { label: `#${String(b)}`, value: 24 },
    ]);
    expect(perTask.caption).toContain("1 Done task left out because it has no recorded start");
    expect(perTask.caption).toContain("by task: 2 tasks, average 15.");
    const perDay = plot(db, "cycle_time_hours", "day", { window: "2d" });
    expect(perDay.bars.find((bar) => bar.label === "11-24")?.value).toBe(15);
    expect(perDay.caption).toContain("each day showing the average of its tasks");
  });

  it("groups by week from Monday", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-16T01:00:00Z" }); // a Monday
    finish({ doneAt: "2026-11-22T23:00:00Z" }); // the Sunday after
    finish({ doneAt: "2026-11-23T01:00:00Z" }); // the next Monday
    expect(plot(db, "tasks_done", "week", { window: "14d" }).bars).toEqual([
      { label: "11-09", value: 0 },
      { label: "11-16", value: 2 },
      { label: "11-23", value: 1 },
    ]);
  });

  it("limits a plot to one project", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-25T09:00:00Z" });
    finish({ repo: "octo/lib", doneAt: "2026-11-25T09:00:00Z" });
    expect(plot(db, "merges", "project").bars).toEqual([
      { label: "octo/app", value: 1 },
      { label: "octo/lib", value: 1 },
    ]);
    const one = plot(db, "merges", "day", { repo: "octo/lib" });
    expect(one.bars.reduce((sum, bar) => sum + bar.value, 0)).toBe(1);
    expect(one.title).toContain("octo/lib");
  });

  it("returns no-data and no bars when the window holds nothing for the measure", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-10T09:00:00Z" });
    run({ taskId: task, at: "2026-11-25T09:00:00Z" });
    for (const [measure, by] of [
      ["merges", "hour"],
      ["tasks_done", "day"],
      ["cycle_time_hours", "task"],
      ["cost_usd", "day"],
      ["tokens", "model"],
    ] as const) {
      const result = plotData(db, { measure, by, window: "7d", now: NOW });
      expect(result.kind).toBe("no-data");
      if (result.kind === "no-data") expect(result.message).toMatch(/^No .+ last 7d/);
    }
  });

  it("refuses a grouping the measure has no data for", () => {
    const { db } = setup();
    expect(() => plotData(db, { measure: "merges", by: "model", now: NOW })).toThrow(
      /merges cannot be grouped by model/,
    );
  });

  it("refuses a time grouping with more bars than a chart can show", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-25T09:00:00Z" });
    expect(() => plotData(db, { measure: "merges", by: "hour", window: "30d", now: NOW })).toThrow(
      new RegExp(`more than the ${String(MAX_PLOT_POINTS)}`),
    );
  });
});

function decode(png: Buffer): { width: number; rows: Buffer[] } {
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++)
    rows.push(raw.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1)));
  return { width, rows };
}

describe("renderChart as a line", () => {
  it("draws points joined by a line instead of bars", () => {
    const bars = [
      { label: "a", value: 0.25 },
      { label: "b", value: 1.5 },
      { label: "c", value: 0.75 },
    ];
    const blue = (png: Buffer): number => {
      let n = 0;
      for (const row of decode(png).rows) {
        for (let i = 0; i < row.length; i += 3) {
          if (row[i] === 47 && row[i + 1] === 111 && row[i + 2] === 203) n += 1;
        }
      }
      return n;
    };
    const asBars = blue(renderChart({ title: "t", caption: "c", bars }));
    const asLine = blue(renderChart({ title: "t", caption: "c", bars, style: "line" }));
    expect(asLine).toBeGreaterThan(0);
    // Filled bars cover far more of the plot than a three-pixel line.
    expect(asLine).toBeLessThan(asBars / 3);
  });
});
