import type { Bucket } from "../factory/analytics.js";
import {
  MAX_PLOT_CATEGORIES,
  PLOT_AGGREGATES,
  PLOT_DATASET_ROWS,
  PLOT_DATASETS,
  PLOT_FIELDS,
  PLOT_MARKS,
  PlotTooLargeError,
  type PlotResult,
  type PlotSpec,
} from "../factory/plot.js";
import { plot } from "./charts.js";
import type { Read } from "./factory.js";
import { empty, escapeHtml, section, sentenceList } from "./html.js";

type Dataset = PlotSpec["dataset"];

/** The builder's query parameters, in the order a link to the page writes them. */
const PARAMS = ["dataset", "x", "y", "mark", "series", "agg", "bins"] as const;
const BINS = ["5", "10", "20"] as const;

/** "a or b", or "a, b, or c". */
function orList(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" or ");
  return `${items.slice(0, -1).join(", ")}, or ${items.at(-1) ?? ""}`;
}

/** "a or b" for two choices, or "one of a, b, and c" for more. */
function pick(items: readonly string[]): string {
  return items.length <= 2 ? items.join(" or ") : `one of ${sentenceList(items)}`;
}

const words = (dataset: Dataset): string => dataset.replace("_", " ");
const capital = (text: string): string => `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;

function fieldsOf(dataset: Dataset, ...kinds: string[]): string[] {
  return Object.entries(PLOT_FIELDS[dataset])
    .filter(([, kind]) => kinds.length === 0 || kinds.includes(kind))
    .map(([field]) => field);
}

/** The builder's choices in the query string, empty ones left out, to keep on the page's links. */
export function builderQuery(params: URLSearchParams): [string, string][] {
  return PARAMS.flatMap((name) => {
    const value = params.get(name)?.trim() ?? "";
    return value === "" ? [] : [[name, value] as [string, string]];
  });
}

type Parsed =
  { kind: "none" } | { kind: "invalid"; problems: string[] } | { kind: "spec"; spec: PlotSpec };

/** The chart the query asks for, or what is wrong with it in words that name the choices that fit. */
function parse(choice: (name: string) => string, bucket: Bucket): Parsed {
  if (PARAMS.every((name) => choice(name) === "")) return { kind: "none" };
  const dataset = PLOT_DATASETS.find((value) => value === (choice("dataset") || "tasks"));
  if (dataset === undefined) {
    return {
      kind: "invalid",
      problems: [`Pick a dataset: ${orList(PLOT_DATASETS.map(words))}.`],
    };
  }
  const kinds = PLOT_FIELDS[dataset];
  const all = fieldsOf(dataset);
  const numbers = fieldsOf(dataset, "number");
  const forDataset = (fields: string[]): string => `For ${words(dataset)}, pick ${pick(fields)}`;
  const noNumbers = `${capital(words(dataset))} have no number fields`;
  const problems: string[] = [];
  const x = choice("x");
  const y = choice("y");
  const series = choice("series");
  const mark = choice("mark");
  const agg = choice("agg");
  const bins = choice("bins");

  if (x === "") problems.push(`Pick an X field. ${forDataset(all)}.`);
  else if (kinds[x] === undefined) {
    problems.push(`${capital(words(dataset))} have no field ${x}. Pick ${pick(all)}.`);
  }
  if (y !== "" && kinds[y] !== "number") {
    problems.push(
      numbers.length === 0
        ? `${noNumbers}, so leave Y empty to count rows.`
        : `Y must be a number field. ${forDataset(numbers)}, or leave it empty to count rows.`,
    );
  }
  if (series !== "" && kinds[series] !== "category") {
    problems.push(
      `The series split must be a category field. ${forDataset(fieldsOf(dataset, "category"))}.`,
    );
  }
  const markValue = mark === "" ? "bar" : PLOT_MARKS.find((value) => value === mark);
  if (markValue === undefined) problems.push(`The chart type must be ${orList(PLOT_MARKS)}.`);
  const aggregate = agg === "" ? undefined : PLOT_AGGREGATES.find((value) => value === agg);
  if (agg !== "" && aggregate === undefined) {
    problems.push(`The aggregation must be ${orList(PLOT_AGGREGATES)}.`);
  }
  if (bins !== "" && !BINS.some((value) => value === bins)) {
    problems.push(`Bins must be ${orList(BINS)}.`);
  }
  if (problems.length > 0 || markValue === undefined) return { kind: "invalid", problems };

  const xKind = kinds[x];
  if (aggregate !== undefined && aggregate !== "count" && y === "") {
    problems.push(
      numbers.length === 0
        ? `The ${aggregate} aggregation needs a Y field, and ${words(dataset)} have no number fields. Use count.`
        : `The ${aggregate} aggregation needs a Y field. ${forDataset(numbers)}.`,
    );
  }
  if (bins !== "" && xKind !== "number") {
    problems.push(
      numbers.length === 0
        ? `Bins group a number X field, and ${words(dataset)} have none.`
        : `Bins group a number X field. ${forDataset(numbers)}.`,
    );
  }
  if (aggregate === "none") {
    if (markValue === "bar") {
      problems.push("Plotting each row needs the point or line chart type, not bar.");
    }
    if (xKind === "category") {
      problems.push(
        `Plotting each row needs a number or time X field. ${forDataset(fieldsOf(dataset, "time", "number"))}.`,
      );
    }
    if (bins !== "") problems.push("Plotting each row draws no bins, so leave Bins empty.");
  }
  if (problems.length > 0) return { kind: "invalid", problems };
  return {
    kind: "spec",
    spec: {
      dataset,
      x,
      mark: markValue,
      ...(y === "" ? {} : { y }),
      ...(series === "" ? {} : { series }),
      ...(aggregate === undefined ? {} : { aggregate }),
      ...(bins === "" ? {} : { x_bins: Number(bins) }),
      ...(xKind === "time" && aggregate !== "none" ? { x_bucket: bucket } : {}),
    },
  };
}

function select(
  name: string,
  label: string,
  current: string,
  options: readonly { value: string; label: string }[],
): string {
  return `<div class="field"><label for="builder-${name}">${escapeHtml(label)}</label><select name="${name}" id="builder-${name}">${options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.value)}"${option.value === current ? " selected" : ""}>${escapeHtml(option.label)}</option>`,
    )
    .join("")}</select></div>`;
}

const plain = (values: readonly string[]): { value: string; label: string }[] =>
  values.map((value) => ({ value, label: value }));

/**
 * The Chart builder section: a GET form back to the page, and the chart its
 * choices ask for over the page's period and bucket, or what does not fit.
 */
export function chartBuilder(options: {
  params: URLSearchParams;
  /** The page's period and bucket as the query string carries them, or nothing at their defaults. */
  hidden: [string, string][];
  bucket: Bucket;
  draw: (spec: PlotSpec) => Read<PlotResult | PlotTooLargeError>;
}): string {
  const choice = (name: string): string => options.params.get(name)?.trim() ?? "";
  const parsed = parse(choice, options.bucket);
  const dataset = PLOT_DATASETS.find((value) => value === choice("dataset")) ?? "tasks";
  const none = (label: string): { value: string; label: string } => ({ value: "", label });
  const form = `<form class="builder" method="get" action="/analytics#builder">${options.hidden
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("")}${[
    select(
      "dataset",
      "Dataset",
      dataset,
      PLOT_DATASETS.map((value) => ({ value, label: words(value) })),
    ),
    select("x", "X", choice("x"), [none("Pick a field"), ...plain(fieldsOf(dataset))]),
    select("y", "Y", choice("y"), [
      none("None: count rows"),
      ...plain(fieldsOf(dataset, "number")),
    ]),
    select("mark", "Chart type", choice("mark") || "bar", plain(PLOT_MARKS)),
    select("series", "Series", choice("series"), [
      none("None"),
      ...plain(fieldsOf(dataset, "category")),
    ]),
    select("agg", "Aggregation", choice("agg"), [
      none("Automatic"),
      ...plain(PLOT_AGGREGATES.filter((value) => value !== "none")),
      { value: "none", label: "none: plot each row" },
    ]),
    select("bins", "Bins", choice("bins"), [none("No bins"), ...plain(BINS)]),
  ].join(
    "",
  )}<button type="submit">Draw</button></form><p class="hint">Each row of ${escapeHtml(words(dataset))} is ${escapeHtml(PLOT_DATASET_ROWS[dataset])}. A time X field groups by the page's Group by choice.</p>`;

  let body: string;
  if (parsed.kind === "none") body = "";
  else if (parsed.kind === "invalid") {
    body = parsed.problems.map((problem) => empty(escapeHtml(problem))).join("");
  } else {
    const result = options.draw(parsed.spec);
    if (!result.ok) body = empty("The chart could not be read.");
    else if (result.value instanceof PlotTooLargeError) {
      body = empty(
        escapeHtml(
          result.value.limit === "buckets"
            ? `Grouping by ${options.bucket} gives more than the ${String(MAX_PLOT_CATEGORIES)} bars a chart can show. Pick a shorter period${options.bucket === "month" ? "" : " or a longer Group by"}.`
            : `That is ${String(result.value.count)} points, more than a chart can show. Pick a shorter period or an aggregation.`,
        ),
      );
    } else if (result.value.kind === "no-data") body = empty(escapeHtml(result.value.message));
    else body = plot(result.value.figure);
  }
  return section({ title: "Chart builder", id: "builder", body: `${form}${body}` });
}
