import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { renderPlot, SERIES_COLORS, type PlotFigure } from "../../src/factory/chart-image.js";
import { MAX_PLOT_CATEGORIES, plotData, type PlotSpec } from "../../src/factory/plot.js";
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
    earlierRounds?: number;
  }): number => {
    pr += 1;
    at(o.startedAt ?? o.doneAt);
    const repo = o.repo ?? "octo/app";
    const id = tasks.create({ repo, issueNumber: pr, title: `task ${String(pr)}` }).id;
    tasks.update(id, {
      prNumber: pr,
      rounds: o.rounds ?? 0,
      earlierRounds: o.earlierRounds ?? 0,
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

function plot(db: ReturnType<typeof openStore>, spec: PlotSpec): PlotFigure {
  const result = plotData(db, { window: "7d", now: NOW, ...spec });
  if (result.kind !== "chart") throw new Error(`expected a chart, got: ${result.message}`);
  return result.figure;
}

/** The one series' values by category label. */
function bars(figure: PlotFigure): { label: string; value: number | null }[] {
  if (figure.x.kind !== "category") throw new Error("expected a category axis");
  const { labels } = figure.x;
  return (figure.series[0]?.points ?? []).map((point) => ({
    label: labels[point.x] ?? "",
    value: point.y,
  }));
}

describe("plotData", () => {
  it("puts each recorded merge in the UTC hour of its merged_at time", () => {
    const { db, tasks, finish } = setup();
    finish({ doneAt: "2026-11-25T09:05:00Z" });
    finish({ doneAt: "2026-11-25T09:55:00Z" });
    finish({ doneAt: "2026-11-25T11:30:00Z" });
    finish({ doneAt: "2026-11-24T10:00:00Z" }); // outside a 6h window
    finish({ doneAt: "2026-11-25T10:00:00Z", merged: false });

    const figure = plot(db, { dataset: "merges", x: "merged_at", x_bucket: "hour", window: "6h" });
    expect(bars(figure)).toEqual([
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
    expect(figure.title).toBe("Count of merges by merged_at, last 6h");
    expect(figure.caption).toContain("3 rows for all projects in the last 6h");
  });

  it("labels hours with their day when the window spans days", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-25T09:05:00Z" });
    const figure = plot(db, {
      dataset: "merges",
      x: "merged_at",
      x_bucket: "hour",
      window: "24h",
    });
    expect(bars(figure)).toHaveLength(25);
    expect(bars(figure)[0]?.label).toBe("11-24 12h");
    expect(bars(figure).find((bar) => bar.value === 1)?.label).toBe("11-25 09h");
  });

  it("keeps sub-cent costs exact instead of rounding them to zero", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-24T12:00:00Z" });
    run({ taskId: task, at: "2026-11-24T08:00:00Z", cost: 0.004 });
    run({ taskId: task, at: "2026-11-24T09:00:00Z", cost: 0.0005 });
    const figure = plot(db, {
      dataset: "threads",
      x: "started_at",
      y: "cost_usd",
      x_bucket: "day",
      window: "2d",
    });
    expect(bars(figure).find((bar) => bar.label === "11-24")?.value).toBeCloseTo(0.0045, 10);
    // The bar is drawn, not flattened to the baseline.
    expect(blue(renderPlot(figure))).toBeGreaterThan(1000);
  });

  it("keeps a row whose x falls before the window, stretching the axis to hold it", () => {
    const { db, finish } = setup();
    finish({ startedAt: "2026-11-01T09:00:00Z", doneAt: "2026-11-25T09:00:00Z" });
    const figure = plot(db, { dataset: "tasks", x: "started_at", x_bucket: "day" });
    const shown = bars(figure);
    expect(shown[0]).toEqual({ label: "11-01", value: 1 });
    expect(shown.at(-1)?.label).toBe("11-25");
    expect(shown.reduce((sum, bar) => sum + (bar.value ?? 0), 0)).toBe(1);
    expect(figure.caption).toContain("1 row for all projects");
  });

  it("plots cost per day, leaving out threads with no recorded cost", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-24T12:00:00Z" });
    run({ taskId: task, at: "2026-11-23T08:00:00Z", cost: 1.25 });
    run({ taskId: task, at: "2026-11-23T20:00:00Z", cost: 0.5, kind: "review" });
    run({ taskId: task, at: "2026-11-24T08:00:00Z", cost: 2 });
    run({ taskId: task, at: "2026-11-24T09:00:00Z" });

    const figure = plot(db, {
      dataset: "threads",
      x: "started_at",
      y: "cost_usd",
      x_bucket: "day",
      window: "3d",
    });
    expect(bars(figure)).toEqual([
      { label: "11-22", value: 0 },
      { label: "11-23", value: 1.75 },
      { label: "11-24", value: 2 },
      { label: "11-25", value: 0 },
    ]);
    expect(figure.caption).toContain(
      "1 row left out because it has no recorded started_at or cost_usd",
    );
    expect(bars(plot(db, { dataset: "threads", x: "role", y: "cost_usd", window: "3d" }))).toEqual([
      { label: "engineer", value: 3.25 },
      { label: "reviewer", value: 0.5 },
    ]);
  });

  it("plots cycle time per task and a histogram of it", () => {
    const { db, finish } = setup();
    const a = finish({ startedAt: "2026-11-24T00:00:00Z", doneAt: "2026-11-24T06:00:00Z" });
    const b = finish({ startedAt: "2026-11-23T12:00:00Z", doneAt: "2026-11-24T12:00:00Z" });
    const c = finish({ startedAt: "2026-11-24T10:00:00Z", doneAt: "2026-11-24T12:00:00Z" });
    finish({ doneAt: "2026-11-25T06:00:00Z" });

    const perTask = plot(db, { dataset: "tasks", x: "task", y: "cycle_time_hours" });
    expect(bars(perTask)).toEqual([
      { label: `#${String(a)}`, value: 6 },
      { label: `#${String(b)}`, value: 24 },
      { label: `#${String(c)}`, value: 2 },
    ]);
    expect(perTask.caption).toContain(
      "1 row left out because it has no recorded task or cycle_time_hours",
    );

    const histogram = plot(db, { dataset: "tasks", x: "cycle_time_hours", x_bins: 2 });
    expect(bars(histogram)).toEqual([
      { label: "2-13", value: 2 },
      { label: "13-24", value: 1 },
    ]);
  });

  it("plots each task as a point for a scatter of cost against cycle time", () => {
    const { db, finish, run } = setup();
    const a = finish({ startedAt: "2026-11-24T00:00:00Z", doneAt: "2026-11-24T06:00:00Z" });
    const b = finish({ startedAt: "2026-11-23T12:00:00Z", doneAt: "2026-11-24T12:00:00Z" });
    run({ taskId: a, at: "2026-11-24T01:00:00Z", cost: 0.75 });
    run({ taskId: b, at: "2026-11-23T13:00:00Z", cost: 2 });
    run({ taskId: b, at: "2026-11-23T14:00:00Z", cost: 1, kind: "review" });

    const figure = plot(db, {
      dataset: "tasks",
      x: "cycle_time_hours",
      y: "cost_usd",
      mark: "point",
    });
    expect(figure.x).toEqual({ kind: "number", min: 6, max: 24 });
    expect(figure.series[0]?.points).toEqual([
      { x: 6, y: 0.75 },
      { x: 24, y: 3 },
    ]);
  });

  it("splits a chart into series, one per value of a category field", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-24T09:00:00Z" });
    finish({ repo: "octo/lib", doneAt: "2026-11-24T10:00:00Z" });
    finish({ repo: "octo/lib", doneAt: "2026-11-25T10:00:00Z" });
    const figure = plot(db, {
      dataset: "merges",
      x: "merged_at",
      x_bucket: "day",
      series: "project",
      mark: "line",
      window: "2d",
    });
    expect(figure.series.map((s) => [s.name, s.points.map((p) => p.y)])).toEqual([
      ["octo/app", [0, 1, 0]],
      ["octo/lib", [0, 1, 1]],
    ]);
  });

  it("keeps a recorded value named other apart from the series that hold the overflow", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-24T12:00:00Z" });
    for (const model of ["other", "a", "b", "c", "d", "e", "f", "g", "h"]) {
      run({ taskId: task, at: "2026-11-24T08:00:00Z", model, cost: 1 });
    }
    const figure = plot(db, {
      dataset: "threads",
      x: "started_at",
      y: "cost_usd",
      x_bucket: "day",
      series: "model",
      window: "2d",
    });
    const names = figure.series.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    const total = figure.series
      .flatMap((s) => s.points)
      .reduce((sum, point) => sum + (point.y ?? 0), 0);
    expect(total).toBe(9);
  });

  it("groups by week from Monday, and keeps only rows that match the filters", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-16T01:00:00Z" }); // a Monday
    finish({ doneAt: "2026-11-22T23:00:00Z", earlierRounds: 3 }); // the Sunday after
    finish({ doneAt: "2026-11-23T01:00:00Z" }); // the next Monday
    const spec: PlotSpec = { dataset: "tasks", x: "done_at", x_bucket: "week", window: "14d" };
    expect(bars(plot(db, spec))).toEqual([
      { label: "11-09", value: 0 },
      { label: "11-16", value: 2 },
      { label: "11-23", value: 1 },
    ]);
    const filtered = plot(db, {
      ...spec,
      filters: [{ field: "review_rounds", op: "gte", value: 1 }],
    });
    expect(bars(filtered).map((bar) => bar.value)).toEqual([0, 1, 0]);
    expect(filtered.caption).toContain("that match the filters");
  });

  it("returns no-data and no figure when the window holds nothing for the request", () => {
    const { db, finish, run } = setup();
    const task = finish({ doneAt: "2026-11-10T09:00:00Z" });
    run({ taskId: task, at: "2026-11-25T09:00:00Z" });
    const empty: PlotSpec[] = [
      { dataset: "merges", x: "merged_at", x_bucket: "hour" },
      { dataset: "tasks", x: "task", y: "cycle_time_hours" },
      { dataset: "threads", x: "started_at", y: "cost_usd", x_bucket: "day" },
      { dataset: "threads", x: "model", filters: [{ field: "role", op: "eq", value: "reviewer" }] },
    ];
    for (const spec of empty) {
      const result = plotData(db, { window: "7d", now: NOW, ...spec });
      expect(result.kind).toBe("no-data");
      if (result.kind === "no-data") expect(result.message).toMatch(/^No .+ last 7d/);
    }
  });

  it("refuses a description that does not fit the dataset, saying what does", () => {
    const { db, finish } = setup();
    finish({ doneAt: "2026-11-25T09:00:00Z" });
    const refused = (spec: PlotSpec): string => {
      try {
        plotData(db, { now: NOW, ...spec });
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a refusal");
    };
    expect(refused({ dataset: "merges", x: "model" })).toContain(
      "Its fields are merged_at, task, project",
    );
    expect(refused({ dataset: "merges", x: "merged_at" })).toContain("Give x_bucket");
    expect(refused({ dataset: "tasks", x: "task", y: "project" })).toContain("y must be a number");
    expect(
      refused({ dataset: "merges", x: "merged_at", x_bucket: "hour", window: "30d" }),
    ).toContain(`more than the ${String(MAX_PLOT_CATEGORIES)}`);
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

function count(png: Buffer, color: readonly [number, number, number]): number {
  let n = 0;
  for (const row of decode(png).rows) {
    for (let i = 0; i < row.length; i += 3) {
      if (row[i] === color[0] && row[i + 1] === color[1] && row[i + 2] === color[2]) n += 1;
    }
  }
  return n;
}

const blue = (png: Buffer): number => count(png, [37, 125, 224]);

describe("renderPlot", () => {
  const categories = { kind: "category", labels: ["a", "b", "c"] } as const;
  const points = [
    { x: 0, y: 0.25 },
    { x: 1, y: 1.5 },
    { x: 2, y: 0.75 },
  ];

  it("draws points joined by a line with far less ink than bars", () => {
    const figure = { title: "t", caption: "c", x: categories, series: [{ name: "", points }] };
    const asBars = blue(renderPlot({ ...figure, mark: "bar" }));
    const asLine = blue(renderPlot({ ...figure, mark: "line" }));
    expect(asLine).toBeGreaterThan(0);
    expect(asLine).toBeLessThan(asBars / 3);
    // Segments join the points, so blue runs across the plot, not only in three dots.
    const { rows, width } = decode(renderPlot({ ...figure, mark: "line" }));
    let columns = 0;
    for (let x = 0; x < width; x++) {
      if (rows.some((row) => row[x * 3] === 37 && row[x * 3 + 1] === 125 && row[x * 3 + 2] === 224))
        columns += 1;
    }
    expect(columns).toBeGreaterThan(400);
  });

  it("draws a scatter whose x values differ only by floating-point rounding", () => {
    const { db, finish, run } = setup();
    const a = finish({ doneAt: "2026-11-24T06:00:00Z", rounds: 1 });
    const b = finish({ doneAt: "2026-11-24T08:00:00Z", rounds: 2 });
    run({ taskId: a, at: "2026-11-24T01:00:00Z", cost: 0.3 });
    run({ taskId: b, at: "2026-11-24T02:00:00Z", cost: 0.1 });
    run({ taskId: b, at: "2026-11-24T03:00:00Z", cost: 0.2 });
    const figure = plot(db, {
      dataset: "tasks",
      x: "cost_usd",
      y: "review_rounds",
      mark: "point",
    });
    expect(figure.x).toMatchObject({ kind: "number" });
    expect(blue(renderPlot(figure))).toBeGreaterThan(0);
    for (const [min, max] of [
      [0.3, 0.1 + 0.2],
      [1e15, 1e15 + 0.125],
      [-1e-300, 1e-300],
    ] as const) {
      const png = renderPlot({
        title: "t",
        caption: "c",
        mark: "point",
        x: { kind: "number", min, max },
        series: [
          {
            name: "",
            points: [
              { x: min, y: 1 },
              { x: max, y: 2 },
            ],
          },
        ],
      });
      expect(blue(png)).toBeGreaterThan(0);
    }
  });

  it("keeps every bar of a dense group inside its own bucket", () => {
    // Seven days by hour with eight series: each bucket is under 5px wide.
    const buckets = 169;
    const png = renderPlot({
      title: "t",
      caption: "c",
      mark: "bar",
      x: { kind: "category", labels: Array.from({ length: buckets }, (_, i) => String(i)) },
      series: Array.from({ length: 8 }, (_, s) => ({
        name: `s${String(s)}`,
        points: Array.from({ length: buckets }, (_, i) => ({ x: i, y: i === 0 ? 1 : 0 })),
      })),
    });
    const { rows } = decode(png);
    const colored = (row: Buffer, x: number): boolean =>
      SERIES_COLORS.some(
        (c) => row[x * 3] === c[0] && row[x * 3 + 1] === c[1] && row[x * 3 + 2] === c[2],
      );
    // The lowest row with a series color is the bars' base, below the legend's swatches.
    const base = rows.findLastIndex((row) =>
      Array.from({ length: row.length / 3 }, (_, x) => x).some((x) => colored(row, x)),
    );
    const row = rows[base] ?? Buffer.alloc(0);
    const columns = Array.from({ length: row.length / 3 }, (_, x) => x).filter((x) =>
      colored(row, x),
    );
    const bucketWidth = 800 / buckets;
    expect(columns.length).toBeGreaterThan(0);
    expect(Math.max(...columns) - Math.min(...columns) + 1).toBeLessThanOrEqual(
      Math.ceil(bucketWidth),
    );
  });

  it("draws a scatter on a numeric axis, with a second series in its own color", () => {
    const png = renderPlot({
      title: "t",
      caption: "c",
      mark: "point",
      x: { kind: "number", min: 0, max: 30 },
      series: [
        { name: "one", points: [{ x: 3, y: 0.004 }] },
        { name: "two", points: [{ x: 25, y: 0.002 }] },
      ],
    });
    // Each series has its legend swatch and its point.
    expect(blue(png)).toBeGreaterThan(14 * 14);
    expect(count(png, [244, 114, 48])).toBeGreaterThan(14 * 14);
  });
});
