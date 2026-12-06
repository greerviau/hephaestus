import type { Database } from "../store.js";
import { ThreadEvents } from "../t3/events.js";
import { SERIES_COLORS, type PlotFigure, type PlotPoint } from "./chart-image.js";
import { doneTasks, parseWindow, ROLE_LABELS, type StatsWindow } from "./stats.js";

export const PLOT_DATASETS = ["tasks", "merges", "threads", "stage_changes"] as const;
type PlotDataset = (typeof PLOT_DATASETS)[number];
export const PLOT_MARKS = ["bar", "line", "point"] as const;
export const PLOT_AGGREGATES = ["count", "sum", "mean", "median", "min", "max", "none"] as const;
type PlotAggregate = (typeof PLOT_AGGREGATES)[number];
export const PLOT_BUCKETS = ["hour", "day", "week", "month"] as const;
type PlotBucket = (typeof PLOT_BUCKETS)[number];
export const PLOT_FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte"] as const;

type FieldKind = "time" | "number" | "category";
type Value = string | number | null;
type Row = Record<string, Value>;

/** The fields of each dataset's rows, and what kind of value each holds. */
export const PLOT_FIELDS: Record<PlotDataset, Record<string, FieldKind>> = {
  tasks: {
    done_at: "time",
    started_at: "time",
    merged_at: "time",
    task: "category",
    project: "category",
    cycle_time_hours: "number",
    review_rounds: "number",
    cost_usd: "number",
    tokens: "number",
    threads: "number",
  },
  merges: { merged_at: "time", task: "category", project: "category" },
  threads: {
    started_at: "time",
    task: "category",
    project: "category",
    model: "category",
    role: "category",
    cost_usd: "number",
    input_tokens: "number",
    output_tokens: "number",
    tokens: "number",
  },
  stage_changes: { at: "time", task: "category", project: "category", stage: "category" },
};

/** What one row of each dataset is, and which time puts it in the window. */
export const PLOT_DATASET_ROWS: Record<PlotDataset, string> = {
  tasks: "a task that reached Done in the window, by its first Done",
  merges: "a recorded merge of a task's PR in the window, at its merged_at time",
  threads: "an engineer or reviewer thread started in the window",
  stage_changes: "a task entering a stage in the window",
};

/** The most categories or time buckets on one axis, so labels stay readable. */
export const MAX_PLOT_CATEGORIES = 400;
/** The most tasks, projects, or other named values on one axis; the largest are kept. */
const MAX_NAMED = 60;
/** The most points a raw scatter or line draws. */
const MAX_RAW_POINTS = 2000;

export interface PlotSpec {
  dataset: PlotDataset;
  mark?: (typeof PLOT_MARKS)[number] | undefined;
  x: string;
  y?: string | undefined;
  aggregate?: PlotAggregate | undefined;
  x_bucket?: PlotBucket | undefined;
  x_bins?: number | undefined;
  series?: string | undefined;
  filters?:
    { field: string; op: (typeof PLOT_FILTER_OPS)[number]; value: string | number }[] | undefined;
  title?: string | undefined;
  window?: string | undefined;
  repo?: string | undefined;
}

/**
 * A request that would draw more than a chart can show: more time buckets than
 * `MAX_PLOT_CATEGORIES`, or more raw points than `MAX_RAW_POINTS`.
 */
export class PlotTooLargeError extends Error {
  constructor(
    message: string,
    readonly limit: "buckets" | "points",
    readonly count: number,
  ) {
    super(message);
  }
}

/** The time a chart reads rows from, with how its title and sentences name it. */
interface Span extends StatsWindow {
  /** "last 7d" or "all time", after a comma in the title. */
  title: string;
  /** "in the last 7d" or "over all time", in a sentence. */
  phrase: string;
}

/**
 * The span a chat window names, or the dashboard's period in days. "all" reads
 * every recorded row, so it has no start.
 */
function spanOf(spec: { window?: string | undefined; days?: number | "all"; now: Date }): Span {
  if (spec.days === "all") {
    return {
      label: "all time",
      since: "",
      until: spec.now.toISOString(),
      title: "all time",
      phrase: "over all time",
    };
  }
  if (spec.days !== undefined) {
    const words = `${String(spec.days)} ${spec.days === 1 ? "day" : "days"}`;
    return {
      label: words,
      since: new Date(spec.now.getTime() - spec.days * DAY).toISOString(),
      until: spec.now.toISOString(),
      title: `last ${words}`,
      phrase: `in the last ${words}`,
    };
  }
  const window = parseWindow(spec.window, spec.now);
  return { ...window, title: `last ${window.label}`, phrase: `in the last ${window.label}` };
}

export type PlotResult =
  | { kind: "chart"; figure: PlotFigure; rows: number }
  /** Nothing recorded in the window fits the request, so there is nothing to draw. */
  | { kind: "no-data"; message: string };

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

const hoursBetween = (from: string | null, to: string | null): number | null => {
  if (from === null || to === null) return null;
  const hours = (Date.parse(to) - Date.parse(from)) / 3_600_000;
  return Number.isFinite(hours) && hours >= 0 ? hours : null;
};

const tokenSum = (input: number | null, output: number | null): number | null =>
  input === null && output === null ? null : (input ?? 0) + (output ?? 0);

function load(db: Database, dataset: PlotDataset, window: StatsWindow, repo: string | null): Row[] {
  const params = { repo, since: window.since, until: window.until };
  switch (dataset) {
    case "tasks": {
      const done = doneTasks(db, window, repo);
      const usage = new Map(
        new ThreadEvents(db)
          .taskThreadUse(done.map((task) => task.id))
          .map((row) => [row.taskId, row]),
      );
      return done.map((task) => {
        const used = usage.get(String(task.id));
        return {
          done_at: task.doneAt,
          started_at: task.startedAt,
          merged_at: task.mergedAt,
          task: `#${String(task.id)}`,
          project: task.repo,
          cycle_time_hours: hoursBetween(task.startedAt, task.doneAt),
          review_rounds: task.rounds,
          cost_usd: used?.cost ?? null,
          tokens: tokenSum(used?.input ?? null, used?.output ?? null),
          threads: used?.threads ?? 0,
        };
      });
    }
    case "merges":
      return (
        db
          .prepare(
            `SELECT m.at, c.repo, c.id FROM tasks c
             JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number
             WHERE (@repo IS NULL OR c.repo = @repo) AND m.at >= @since AND m.at <= @until
             ORDER BY m.at`,
          )
          .all(params) as { at: string; repo: string; id: number }[]
      ).map((row) => ({ merged_at: row.at, task: `#${String(row.id)}`, project: row.repo }));
    case "threads":
      return new ThreadEvents(db).threadUse(params, repo).map((row) => ({
        started_at: row.createdAt,
        task: row.taskId === null ? null : `#${String(row.taskId)}`,
        project: row.repo,
        model: row.model,
        role: ROLE_LABELS[row.kind] ?? row.kind,
        cost_usd: row.cost,
        input_tokens: row.input,
        output_tokens: row.output,
        tokens: tokenSum(row.input, row.output),
      }));
    case "stage_changes":
      // A range on kind, unlike LIKE, lets the (kind, at) index find the stage changes.
      return (
        db
          .prepare(
            `SELECT e.at, SUBSTR(e.kind, 7) AS stage, c.id, c.repo
             FROM task_events e JOIN tasks c ON c.id = e.task_id
             WHERE e.kind >= 'stage:' AND e.kind < 'stage;' AND e.at >= @since AND e.at <= @until
               AND (@repo IS NULL OR c.repo = @repo) ORDER BY e.id`,
          )
          .all(params) as { at: string; stage: string; id: number; repo: string }[]
      ).map((row) => ({
        at: row.at,
        task: `#${String(row.id)}`,
        project: row.repo,
        stage: row.stage,
      }));
  }
}

function fieldKind(dataset: PlotDataset, field: string, role: string): FieldKind {
  const kind = PLOT_FIELDS[dataset][field];
  if (kind === undefined) {
    throw new Error(
      `${dataset} has no field "${field}" for ${role}. Its fields are ${Object.keys(PLOT_FIELDS[dataset]).join(", ")}.`,
    );
  }
  return kind;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The start of the UTC hour, day, Monday-starting week, or month that holds `t`. */
function bucketStart(t: number, by: PlotBucket): number {
  if (by === "hour") return Math.floor(t / HOUR) * HOUR;
  const day = Math.floor(t / DAY) * DAY;
  if (by === "day") return day;
  const date = new Date(day);
  if (by === "month") return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return day - ((date.getUTCDay() + 6) % 7) * DAY;
}

function nextBucket(t: number, by: PlotBucket): number {
  if (by === "hour") return t + HOUR;
  if (by === "day") return t + DAY;
  if (by === "week") return t + 7 * DAY;
  const date = new Date(t);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/**
 * Every bucket from the window's start to its end, with labels. A row's x can
 * fall outside the window, such as the start of a task done in it, so the
 * buckets stretch to hold every time in `times`.
 */
function timeBuckets(
  window: StatsWindow,
  by: PlotBucket,
  times: readonly number[],
): { keys: number[]; labels: string[] } {
  const starts = window.since === "" ? times : [Date.parse(window.since), ...times];
  const first = bucketStart(Math.min(...starts), by);
  const last = bucketStart(Math.max(Date.parse(window.until), ...times), by);
  const keys: number[] = [];
  for (let t = first; t <= last; t = nextBucket(t, by)) {
    keys.push(t);
    if (keys.length > MAX_PLOT_CATEGORIES) {
      throw new PlotTooLargeError(
        `Grouping ${new Date(first).toISOString().slice(0, 10)} to ${new Date(last).toISOString().slice(0, 10)} by ${by} gives more than the ${String(MAX_PLOT_CATEGORIES)} bars a chart can show. Use a shorter window, a filter, or a longer x_bucket.`,
        "buckets",
        keys.length,
      );
    }
  }
  const spansDays =
    new Date(first).toISOString().slice(0, 10) !== new Date(last).toISOString().slice(0, 10);
  const labels = keys.map((t) => {
    const iso = new Date(t).toISOString();
    if (by === "month") return iso.slice(0, 7);
    if (by !== "hour") return iso.slice(5, 10);
    return spansDays ? `${iso.slice(5, 10)} ${iso.slice(11, 13)}h` : `${iso.slice(11, 13)}h`;
  });
  return { keys, labels };
}

function aggregateOf(values: number[], how: PlotAggregate): number | null {
  if (how === "count") return values.length;
  if (how === "sum") return values.reduce((a, b) => a + b, 0);
  if (values.length === 0) return null;
  if (how === "mean") return values.reduce((a, b) => a + b, 0) / values.length;
  if (how === "min") return Math.min(...values);
  if (how === "max") return Math.max(...values);
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function matches(row: Row, filter: NonNullable<PlotSpec["filters"]>[number]): boolean {
  const value = row[filter.field];
  if (value === null || value === undefined) return false;
  const want = filter.value;
  if (filter.op === "eq") return String(value) === String(want);
  if (filter.op === "ne") return String(value) !== String(want);
  const numeric = typeof value === "number";
  const a = value;
  const b = numeric ? Number(want) : String(want);
  if (filter.op === "gt") return a > b;
  if (filter.op === "gte") return a >= b;
  if (filter.op === "lt") return a < b;
  return a <= b;
}

const asNumber = (value: Value, kind: FieldKind): number =>
  kind === "time" ? Date.parse(String(value)) : Number(value);

/**
 * A chart of recorded factory data, described as data rather than code, because
 * factory profiles may not run code on the host. Nothing in the window gives `no-data`.
 * `days`, the dashboard's period, takes the place of `window` when given.
 */
export function plotData(
  db: Database,
  spec: PlotSpec & { now?: Date; days?: number | "all" },
): PlotResult {
  const { dataset } = spec;
  const mark = spec.mark ?? "bar";
  const xKind = fieldKind(dataset, spec.x, "x");
  const yKind = spec.y === undefined ? undefined : fieldKind(dataset, spec.y, "y");
  if (yKind !== undefined && yKind !== "number") {
    throw new Error(`y must be a number field; ${spec.y ?? ""} is a ${yKind}.`);
  }
  const seriesKind =
    spec.series === undefined ? undefined : fieldKind(dataset, spec.series, "series");
  if (seriesKind !== undefined && seriesKind !== "category") {
    throw new Error(`series must be a category field; ${spec.series ?? ""} is a ${seriesKind}.`);
  }
  for (const filter of spec.filters ?? []) fieldKind(dataset, filter.field, "a filter");
  const raw =
    spec.x_bucket === undefined &&
    spec.x_bins === undefined &&
    xKind !== "category" &&
    yKind !== undefined;
  const aggregate =
    spec.aggregate ?? (spec.y === undefined ? "count" : raw && mark === "point" ? "none" : "sum");
  if (aggregate !== "count" && spec.y === undefined) {
    throw new Error(`The ${aggregate} aggregate needs a y field.`);
  }
  if (spec.x_bucket !== undefined && xKind !== "time") {
    throw new Error(`x_bucket groups a time field; ${spec.x} is a ${xKind}.`);
  }
  if (spec.x_bins !== undefined && xKind !== "number") {
    throw new Error(`x_bins groups a number field; ${spec.x} is a ${xKind}.`);
  }
  if (aggregate === "none") {
    if (xKind === "category" || spec.x_bucket !== undefined || spec.x_bins !== undefined) {
      throw new Error(
        "The none aggregate plots each row as a point, so x must be a number or time field with no x_bucket or x_bins.",
      );
    }
    if (mark === "bar") throw new Error("Plot each row with the point or line mark, not bar.");
  } else if (xKind === "time" && spec.x_bucket === undefined) {
    throw new Error(
      `Give x_bucket (hour, day, week, or month) to group ${spec.x}, or use the none aggregate to plot each row.`,
    );
  }

  const window = spanOf({
    window: spec.window,
    ...(spec.days === undefined ? {} : { days: spec.days }),
    now: spec.now ?? new Date(),
  });
  const repo = spec.repo ?? null;
  const where = repo ?? "all projects";
  const all = load(db, dataset, window, repo).filter((row) =>
    (spec.filters ?? []).every((filter) => matches(row, filter)),
  );
  const filtered = (spec.filters ?? []).length > 0 ? " that match the filters" : "";
  if (all.length === 0) {
    return {
      kind: "no-data",
      message: `No ${dataset.replace("_", " ")}${filtered} are recorded ${window.phrase} for ${where}.`,
    };
  }
  const needed = [spec.x, ...(aggregate === "count" || spec.y === undefined ? [] : [spec.y])];
  const rows = all.filter((row) => needed.every((field) => row[field] !== null));
  const missing = all.length - rows.length;
  const leftOut =
    missing === 0
      ? ""
      : ` ${plural(missing, "row")} left out because ${missing === 1 ? "it has" : "they have"} no recorded ${needed.join(" or ")}.`;
  if (rows.length === 0) {
    return {
      kind: "no-data",
      message: `No ${dataset.replace("_", " ")}${filtered} ${window.phrase} for ${where} have a recorded ${needed.join(" and ")}.`,
    };
  }

  // Series: the most frequent values keep their own color; the rest share "other".
  const seriesOf = (row: Row): string =>
    spec.series === undefined ? "" : String(row[spec.series] ?? "none");
  const frequency = new Map<string, number>();
  for (const row of rows) frequency.set(seriesOf(row), (frequency.get(seriesOf(row)) ?? 0) + 1);
  const limit = SERIES_COLORS.length;
  const ranked = [...frequency].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  const kept = new Set(ranked.length <= limit ? ranked : ranked.slice(0, limit - 1));
  // A symbol, so a recorded value named "other" keeps its own series.
  const OTHER = Symbol("other");
  const names: (string | typeof OTHER)[] = [...kept].sort();
  if (ranked.length > limit) names.push(OTHER);
  const seriesName = (row: Row): string | typeof OTHER =>
    kept.has(seriesOf(row)) ? seriesOf(row) : OTHER;
  // A kept value named "other" keeps that label, so the overflow says how many it holds instead.
  const otherLabel = kept.has("other") ? `+${String(ranked.length - kept.size)} more` : "other";
  const label = (name: string | typeof OTHER): string => (name === OTHER ? otherLabel : name);

  const yValue = (row: Row): number => (spec.y === undefined ? 1 : Number(row[spec.y]));
  const notes: string[] = [];
  let axis: PlotFigure["x"];
  let series: { name: string; points: PlotPoint[] }[];

  if (aggregate === "none") {
    const values = rows.map((row) => asNumber(row[spec.x] ?? null, xKind));
    if (rows.length > MAX_RAW_POINTS) {
      throw new PlotTooLargeError(
        `That is ${String(rows.length)} points, more than the ${String(MAX_RAW_POINTS)} a chart can show. Use a shorter window, a filter, or an aggregate.`,
        "points",
        rows.length,
      );
    }
    axis = {
      kind: xKind === "time" ? "time" : "number",
      min: Math.min(...values),
      max: Math.max(...values),
    };
    series = names.map((name) => ({
      name: label(name),
      points: rows
        .filter((row) => seriesName(row) === name)
        .map((row) => ({ x: asNumber(row[spec.x] ?? null, xKind), y: yValue(row) })),
    }));
  } else {
    // Each row goes to one category on the x axis.
    let labels: string[];
    let categoryOf: (row: Row) => number;
    if (spec.x_bucket !== undefined) {
      const by = spec.x_bucket;
      const buckets = timeBuckets(
        window,
        by,
        rows.map((row) => Date.parse(String(row[spec.x]))),
      );
      const index = new Map(buckets.keys.map((key, i) => [key, i]));
      labels = buckets.labels;
      categoryOf = (row) => index.get(bucketStart(Date.parse(String(row[spec.x])), by)) ?? -1;
    } else if (spec.x_bins !== undefined) {
      const values = rows.map((row) => Number(row[spec.x]));
      const lo = Math.min(...values);
      const hi = Math.max(...values);
      const bins = spec.x_bins;
      const width = hi === lo ? 1 : (hi - lo) / bins;
      labels = Array.from({ length: bins }, (_, i) => {
        const from = lo + i * width;
        return `${formatBound(from)}-${formatBound(from + width)}`;
      });
      categoryOf = (row) => Math.min(bins - 1, Math.floor((Number(row[spec.x]) - lo) / width));
    } else {
      const distinct = [...new Set(rows.map((row) => String(row[spec.x])))];
      if (xKind === "number") distinct.sort((a, b) => Number(a) - Number(b));
      else if (spec.x === "task") distinct.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      const limitCategories = xKind === "number" ? MAX_PLOT_CATEGORIES : MAX_NAMED;
      if (distinct.length > limitCategories) {
        // Keep the categories with the largest values; rows of the rest are left out.
        const totals = new Map<string, number>();
        for (const row of rows) {
          const key = String(row[spec.x]);
          totals.set(key, (totals.get(key) ?? 0) + yValue(row));
        }
        const top = new Set(
          [...distinct]
            .sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0))
            .slice(0, limitCategories),
        );
        notes.push(
          ` ${plural(distinct.length - top.size, `${spec.x} value`)} with the smallest totals left out.`,
        );
        labels = distinct.filter((key) => top.has(key));
      } else labels = distinct;
      if (xKind === "category" && spec.x !== "task" && spec.series === undefined) {
        // One series of named values reads best from the largest down.
        const order = new Map<string, number>();
        for (const label of labels) {
          const values = rows.filter((row) => String(row[spec.x]) === label).map(yValue);
          order.set(label, aggregateOf(values, aggregate) ?? 0);
        }
        labels.sort((a, b) => (order.get(b) ?? 0) - (order.get(a) ?? 0) || a.localeCompare(b));
      }
      const index = new Map(labels.map((label, i) => [label, i]));
      categoryOf = (row) => index.get(String(row[spec.x])) ?? -1;
    }
    series = names.map((name) => {
      const groups: number[][] = labels.map(() => []);
      for (const row of rows) {
        if (seriesName(row) !== name) continue;
        const at = categoryOf(row);
        if (at >= 0) groups[at]?.push(yValue(row));
      }
      return {
        name: label(name),
        points: groups.map((values, i) => ({ x: i, y: aggregateOf(values, aggregate) })),
      };
    });
    axis = { kind: "category", labels };
  }

  const yText =
    aggregate === "count"
      ? `count of ${dataset.replace("_", " ")}`
      : aggregate === "none"
        ? (spec.y ?? "")
        : `${aggregate} of ${spec.y ?? ""}`;
  const xText =
    spec.x_bucket !== undefined
      ? `${spec.x} by UTC ${spec.x_bucket}`
      : spec.x_bins !== undefined
        ? `${spec.x} in ${String(spec.x_bins)} bins`
        : spec.x;
  const title =
    spec.title ??
    `${yText[0]?.toUpperCase() ?? ""}${yText.slice(1)} by ${spec.x}, ${window.title}${repo === null ? "" : `, ${repo}`}`;
  const split =
    spec.series === undefined
      ? ""
      : `, one ${mark === "bar" ? "bar" : "series"} per ${spec.series}`;
  return {
    kind: "chart",
    rows: rows.length,
    figure: {
      title,
      caption:
        `${plural(rows.length, "row")}${filtered} for ${where} ${window.phrase}, each ${PLOT_DATASET_ROWS[dataset]}: ${yText} by ${xText}${split}.` +
        leftOut +
        notes.join(""),
      mark,
      x: axis,
      series: series.map((s) => (spec.series === undefined ? { ...s, name: "" } : s)),
      xLabel: xText,
      yLabel: yText,
    },
  };
}

function formatBound(value: number): string {
  return String(Number(value.toPrecision(3)));
}
