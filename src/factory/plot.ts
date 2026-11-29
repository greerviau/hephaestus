import type { Database } from "better-sqlite3";
import type { ChartBar } from "./chart.js";
import { parseWindow, type StatsWindow } from "./stats.js";

export const PLOT_MEASURES = [
  "merges",
  "tasks_done",
  "cycle_time_hours",
  "review_rounds",
  "cost_usd",
  "tokens",
  "threads",
] as const;
export type PlotMeasure = (typeof PLOT_MEASURES)[number];

export const PLOT_GROUPS = ["hour", "day", "week", "project", "task", "model", "role"] as const;
export type PlotGroup = (typeof PLOT_GROUPS)[number];

export const PLOT_STYLES = ["bar", "line"] as const;
export type PlotStyle = (typeof PLOT_STYLES)[number];

/** The most bars or points one plot draws; more would not be readable at the chart's width. */
export const MAX_PLOT_POINTS = 400;
/** Tasks, projects, models, and roles beyond this many are left out, highest values kept. */
const MAX_CATEGORIES = 60;

export type PlotResult =
  | {
      kind: "chart";
      measure: PlotMeasure;
      style: PlotStyle;
      title: string;
      caption: string;
      bars: ChartBar[];
    }
  /** The window holds nothing recorded for the measure, so there is nothing to draw. */
  | { kind: "no-data"; measure: PlotMeasure; message: string };

const TIME_GROUPS: readonly PlotGroup[] = ["hour", "day", "week"];
const TASK_GROUPS: readonly PlotGroup[] = [...TIME_GROUPS, "project", "task"];
const THREAD_GROUPS: readonly PlotGroup[] = [...TASK_GROUPS, "model", "role"];

/** The groupings each measure has data for. */
export const MEASURE_GROUPS: Record<PlotMeasure, readonly PlotGroup[]> = {
  merges: [...TIME_GROUPS, "project"],
  tasks_done: [...TIME_GROUPS, "project"],
  cycle_time_hours: TASK_GROUPS,
  review_rounds: TASK_GROUPS,
  cost_usd: THREAD_GROUPS,
  tokens: THREAD_GROUPS,
  threads: THREAD_GROUPS,
};

/** One recorded value: when it happened, what it belongs to, and how much. */
interface Point {
  at: string;
  project: string;
  task: number | null;
  model: string | null;
  role: string | null;
  value: number;
}

const NAMES: Record<PlotMeasure, { title: string; unit: string }> = {
  merges: { title: "Merges", unit: "recorded merges" },
  tasks_done: { title: "Tasks done", unit: "tasks that reached Done" },
  cycle_time_hours: {
    title: "Cycle time (hours)",
    unit: "hours from first thread to Done of tasks that reached Done",
  },
  review_rounds: { title: "Review rounds", unit: "review rounds of tasks that reached Done" },
  cost_usd: { title: "Cost (USD)", unit: "recorded cost of engineer and reviewer threads" },
  tokens: {
    title: "Tokens",
    unit: "recorded input and output tokens of engineer and reviewer threads",
  },
  threads: { title: "Threads", unit: "engineer and reviewer threads started" },
};

/** Measures that are a property of each task, so a group's value is the mean of its tasks. */
const AVERAGED: ReadonlySet<PlotMeasure> = new Set(["cycle_time_hours", "review_rounds"]);

const ROLE_LABELS: Record<string, string> = { implement: "engineer", review: "reviewer" };

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The recorded merges of task PRs, at the time each was recorded, as the task tools give it. */
function merges(db: Database, window: StatsWindow, repo: string | null): Point[] {
  return (
    db
      .prepare(
        `SELECT m.at, c.repo, c.id AS task FROM tasks c
         JOIN merges m ON m.repo = c.repo AND m.pr_number = c.pr_number
         WHERE (@repo IS NULL OR c.repo = @repo) AND m.at >= @since AND m.at <= @until
         ORDER BY m.at`,
      )
      .all({ repo, since: window.since, until: window.until }) as {
      at: string;
      repo: string;
      task: number | null;
    }[]
  ).map((row) => ({
    at: row.at,
    project: row.repo,
    task: row.task,
    model: null,
    role: null,
    value: 1,
  }));
}

/** The tasks whose first Done event falls in the window, with their start and rounds. */
function done(
  db: Database,
  window: StatsWindow,
  repo: string | null,
): { id: number; repo: string; startedAt: string | null; rounds: number; doneAt: string }[] {
  return db
    .prepare(
      `SELECT c.id, c.repo, c.started_at AS startedAt, c.rounds, MIN(e.at) AS doneAt
       FROM tasks c JOIN task_events e ON e.task_id = c.id AND e.kind = 'stage:Done'
       WHERE (@repo IS NULL OR c.repo = @repo)
       GROUP BY c.id HAVING MIN(e.at) >= @since AND MIN(e.at) <= @until ORDER BY doneAt`,
    )
    .all({ repo, since: window.since, until: window.until }) as {
    id: number;
    repo: string;
    startedAt: string | null;
    rounds: number;
    doneAt: string;
  }[];
}

/** Engineer and reviewer threads started in the window, as the usage stats count them. */
function threads(
  db: Database,
  window: StatsWindow,
  repo: string | null,
): {
  at: string;
  kind: string;
  model: string;
  task: number | null;
  repo: string | null;
  input: number | null;
  output: number | null;
  cost: number | null;
}[] {
  return db
    .prepare(
      `SELECT t.created_at AS at, t.kind, t.model, c.id AS task, c.repo,
         t.input_tokens AS input, t.output_tokens AS output, t.cost_usd AS cost
       FROM factory_threads t LEFT JOIN tasks c ON CAST(t.task_id AS INTEGER) = c.id AND t.task_id GLOB '[0-9]*'
       WHERE t.kind IN ('implement', 'review') AND t.created_at >= @since AND t.created_at <= @until
         AND (@repo IS NULL OR c.repo = @repo) ORDER BY t.created_at`,
    )
    .all({ repo, since: window.since, until: window.until }) as ReturnType<typeof threads>;
}

/** The recorded values of a measure in the window, and a note on what was left out. */
function points(
  db: Database,
  measure: PlotMeasure,
  window: StatsWindow,
  repo: string | null,
): { points: Point[]; leftOut: string } {
  switch (measure) {
    case "merges":
      return { points: merges(db, window, repo), leftOut: "" };
    case "tasks_done":
    case "review_rounds":
      return {
        points: done(db, window, repo).map((task) => ({
          at: task.doneAt,
          project: task.repo,
          task: task.id,
          model: null,
          role: null,
          value: measure === "tasks_done" ? 1 : task.rounds,
        })),
        leftOut: "",
      };
    case "cycle_time_hours": {
      const tasks = done(db, window, repo);
      const timed = tasks.flatMap((task) => {
        const hours =
          task.startedAt === null
            ? NaN
            : (Date.parse(task.doneAt) - Date.parse(task.startedAt)) / 3_600_000;
        return Number.isFinite(hours) && hours >= 0
          ? [
              {
                at: task.doneAt,
                project: task.repo,
                task: task.id,
                model: null,
                role: null,
                value: hours,
              },
            ]
          : [];
      });
      const missing = tasks.length - timed.length;
      return {
        points: timed,
        leftOut:
          missing === 0
            ? ""
            : ` ${plural(missing, "Done task")} left out because ${missing === 1 ? "it has" : "they have"} no recorded start.`,
      };
    }
    case "cost_usd":
    case "tokens":
    case "threads": {
      const rows = threads(db, window, repo);
      const value = (row: (typeof rows)[number]): number | null => {
        if (measure === "threads") return 1;
        if (measure === "cost_usd") return row.cost;
        return row.input === null && row.output === null
          ? null
          : (row.input ?? 0) + (row.output ?? 0);
      };
      const kept = rows.flatMap((row) => {
        const v = value(row);
        return v === null
          ? []
          : [
              {
                at: row.at,
                project: row.repo ?? "no project",
                task: row.task,
                model: row.model,
                role: ROLE_LABELS[row.kind] ?? row.kind,
                value: v,
              },
            ];
      });
      const missing = rows.length - kept.length;
      return {
        points: kept,
        leftOut:
          missing === 0
            ? ""
            : ` ${plural(missing, "thread")} left out because ${missing === 1 ? "it has" : "they have"} no recorded ${measure === "cost_usd" ? "cost" : "token counts"}.`,
      };
    }
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The start of the UTC hour, day, or Monday-starting week that holds `t`. */
function bucketStart(t: number, by: "hour" | "day" | "week"): number {
  if (by === "hour") return Math.floor(t / HOUR) * HOUR;
  const day = Math.floor(t / DAY) * DAY;
  if (by === "day") return day;
  // 1970-01-01 was a Thursday, so a Monday is 4 days after a multiple of 7.
  return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
}

function bucketLabel(t: number, by: "hour" | "day" | "week", spansDays: boolean): string {
  const iso = new Date(t).toISOString();
  if (by !== "hour") return iso.slice(5, 10);
  return spansDays ? `${iso.slice(5, 10)} ${iso.slice(11, 13)}h` : `${iso.slice(11, 13)}h`;
}

function timeBars(
  values: Point[],
  window: StatsWindow,
  by: "hour" | "day" | "week",
  averaged: boolean,
): ChartBar[] {
  const step = by === "hour" ? HOUR : by === "day" ? DAY : 7 * DAY;
  const first = bucketStart(Date.parse(window.since), by);
  const last = bucketStart(Date.parse(window.until), by);
  const count = Math.round((last - first) / step) + 1;
  if (count > MAX_PLOT_POINTS) {
    throw new Error(
      `A ${by}ly chart of the last ${window.label} would have ${String(count)} bars, more than the ${String(MAX_PLOT_POINTS)} a chart can show. Use a shorter window or group by a longer period.`,
    );
  }
  const spansDays =
    new Date(first).toISOString().slice(0, 10) !== new Date(last).toISOString().slice(0, 10);
  const sums = new Map<number, { total: number; n: number }>();
  for (const point of values) {
    const key = bucketStart(Date.parse(point.at), by);
    const slot = sums.get(key) ?? { total: 0, n: 0 };
    slot.total += point.value;
    slot.n += 1;
    sums.set(key, slot);
  }
  const bars: ChartBar[] = [];
  for (let i = 0; i < count; i++) {
    const key = first + i * step;
    const slot = sums.get(key);
    const value = slot === undefined ? 0 : averaged ? slot.total / slot.n : slot.total;
    bars.push({ label: bucketLabel(key, by, spansDays), value: round(value) });
  }
  return bars;
}

function categoryBars(
  values: Point[],
  by: "project" | "task" | "model" | "role",
  averaged: boolean,
): { bars: ChartBar[]; dropped: number } {
  const sums = new Map<string, { total: number; n: number; order: number }>();
  for (const point of values) {
    const key =
      by === "task"
        ? point.task === null
          ? null
          : `#${String(point.task)}`
        : by === "project"
          ? point.project
          : by === "model"
            ? point.model
            : point.role;
    if (key === null) continue;
    const slot = sums.get(key) ?? { total: 0, n: 0, order: point.task ?? 0 };
    slot.total += point.value;
    slot.n += 1;
    sums.set(key, slot);
  }
  const all = [...sums].map(([label, slot]) => ({
    label,
    value: round(averaged ? slot.total / slot.n : slot.total),
    order: slot.order,
  }));
  const kept = all.sort((a, b) => b.value - a.value).slice(0, MAX_CATEGORIES);
  // Tasks read best in id order, other groups from the largest down.
  if (by === "task") kept.sort((a, b) => a.order - b.order);
  return {
    bars: kept.map(({ label, value }) => ({ label, value })),
    dropped: all.length - kept.length,
  };
}

/**
 * A chart of any measure the factory records, grouped by time or by what it
 * belongs to, drawn only from recorded data. A window with nothing recorded
 * for the measure gives `no-data` and no bars. A grouping the measure has no
 * data for, or a time grouping with more bars than a chart can show, throws.
 */
export function plotData(
  db: Database,
  options: {
    measure: PlotMeasure;
    by: PlotGroup;
    style?: PlotStyle | undefined;
    repo?: string | undefined;
    window?: string | undefined;
    now?: Date;
  },
): PlotResult {
  const { measure, by } = options;
  if (!MEASURE_GROUPS[measure].includes(by)) {
    throw new Error(
      `${measure} cannot be grouped by ${by}. Group it by ${MEASURE_GROUPS[measure].join(", ")}.`,
    );
  }
  const window = parseWindow(options.window, options.now ?? new Date());
  const repo = options.repo ?? null;
  const where = repo ?? "all projects";
  const { points: values, leftOut } = points(db, measure, window, repo);
  const name = NAMES[measure];
  if (values.length === 0) {
    return {
      kind: "no-data",
      measure,
      message: `No ${name.unit} in the last ${window.label} for ${where}.${leftOut}`,
    };
  }
  const averaged = AVERAGED.has(measure);
  let bars: ChartBar[];
  let dropped = 0;
  if (by === "hour" || by === "day" || by === "week") {
    bars = timeBars(values, window, by, averaged);
  } else {
    ({ bars, dropped } = categoryBars(values, by, averaged));
    if (bars.length === 0) {
      return {
        kind: "no-data",
        measure,
        message: `None of the ${name.unit} in the last ${window.label} for ${where} belong to a task.`,
      };
    }
  }
  const total = round(values.reduce((sum, point) => sum + point.value, 0));
  const summary = averaged
    ? `${plural(values.length, "task")}, average ${String(round(total / values.length))}` +
      (by === "task" ? "" : `, each ${by} showing the average of its tasks`)
    : `${String(total)} in all`;
  const byWhat = TIME_GROUPS.includes(by) ? `UTC ${by}` : by;
  return {
    kind: "chart",
    measure,
    style: options.style ?? "bar",
    title: `${name.title} by ${by}, last ${window.label}${repo === null ? "" : `, ${repo}`}`,
    caption:
      `${name.unit[0]?.toUpperCase() ?? ""}${name.unit.slice(1)} for ${where}, by ${byWhat}: ${summary}.${leftOut}` +
      (dropped === 0 ? "" : ` ${plural(dropped, by)} with the smallest values left out.`),
    bars,
  };
}
