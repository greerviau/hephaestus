import { BUCKETS, type Analytics, type Bucket } from "../factory/analytics.js";
import { PlotTooLargeError } from "../factory/plot.js";
import { MONTHS } from "../time.js";
import { builderQuery, chartBuilder } from "./chart-builder.js";
import { columns, legend, line, tableFold, type Series } from "./charts.js";
import { CHART_TIP_SCRIPT_TAG } from "./chart-tip.js";
import type { FactoryPages } from "./factory.js";
import { dayLabel, empty, escapeHtml, section, segmented } from "./html.js";
import type { Route } from "./http.js";
import { zoneOf } from "./times.js";

type Counts = Analytics["buckets"][number];
type Role = keyof Counts["spend"];

/** The roles the spend and token charts stack, from the bottom up. */
const ROLES: { key: Role; label: string; color: string; hatch: boolean }[] = [
  { key: "engineer", label: "Engineer", color: "var(--series-1)", hatch: false },
  { key: "reviewer", label: "Reviewer", color: "var(--series-4)", hatch: true },
];

/** The periods on offer, in the order shown, by their days value in the query string. */
const SPANS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "12 months" },
  { value: "all", label: "All time" },
] as const;
const DEFAULT_SPAN = "30";

/** How each bucket reads in the page's words. */
const BUCKET_WORDS: Record<Bucket, { name: string; per: string; numbers: string }> = {
  day: { name: "Day", per: "day", numbers: "Daily numbers" },
  week: { name: "Week", per: "week", numbers: "Weekly numbers" },
  month: { name: "Month", per: "month", numbers: "Monthly numbers" },
};

/** The page's period and bucket as query parameters, leaving out each one at its default. */
function spanQuery(span: string, bucket: Bucket): [string, string][] {
  return [
    ...(span === DEFAULT_SPAN ? [] : [["days", span] as [string, string]]),
    ...(bucket === "day" ? [] : [["bucket", bucket] as [string, string]]),
  ];
}

/** The page's address for a period and bucket, keeping the chart builder's choices. */
function pageHref(span: string, bucket: Bucket, builder: [string, string][]): string {
  const text = new URLSearchParams([...spanQuery(span, bucket), ...builder]).toString();
  return text === "" ? "/analytics" : `/analytics?${text}`;
}

/** A bucket's short name under a chart: "Nov 23" for a day or the Monday of a week, "Nov 2026" for a month. */
function axisLabel(start: string, bucket: Bucket): string {
  return bucket === "month"
    ? `${MONTHS[Number(start.slice(5, 7)) - 1] ?? ""} ${start.slice(0, 4)}`
    : dayLabel(start);
}

/** A bucket's full name, for its hover tip and table row, saying when the period covers only part of it. */
function bucketName(counts: Counts, bucket: Bucket): string {
  const name =
    bucket === "week" ? `Week of ${dayLabel(counts.start)}` : axisLabel(counts.start, bucket);
  return counts.partial ? `${name} (partial)` : name;
}

function hours(value: number): string {
  return `${value.toFixed(1)} h`;
}

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function tokens(value: number): string {
  return COMPACT.format(value);
}

function dollars(value: number): string {
  return value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** Dollars short enough for a chart's axis on a phone. */
function axisDollars(value: number): string {
  return `$${COMPACT.format(value)}`;
}

function lines(value: number): string {
  return `${String(Math.round(value))} ${Math.round(value) === 1 ? "line" : "lines"}`;
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

function total(value: string, label: string, sub?: string): string {
  return `<li><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span>${sub === undefined ? "" : `<span>${escapeHtml(sub)}</span>`}</li>`;
}

/** Whether every PR merged in the bucket lacks a recorded size, so the bucket has no line count. */
function unsizedBucket(counts: Counts): boolean {
  return counts.unsized > 0 && counts.unsized === counts.merges;
}

function totals(data: Analytics): string {
  const { totals: sums, cycleHours } = data;
  return `<ul class="totals">${[
    total(String(sums.prs), "PRs"),
    total(String(sums.reviews), "Review rounds"),
    total(String(sums.merges), "Merged"),
    total(String(sums.reverts), "Reverted"),
    total(String(sums.abandoned), "Abandoned"),
    total(String(sums.escalations), "Escalations"),
    total(
      cycleHours.median === null ? "-" : hours(cycleHours.median),
      "Median cycle time",
      cycleHours.p90 === null
        ? undefined
        : `p90 ${hours(cycleHours.p90)}, ${String(cycleHours.count)} ${cycleHours.count === 1 ? "task" : "tasks"}`,
    ),
  ].join("")}</ul>`;
}

function charts(data: Analytics): string {
  const { bucket, buckets } = data;
  const words = BUCKET_WORDS[bucket];
  const labels = buckets.map((counts) => axisLabel(counts.start, bucket));
  const tips = buckets.map((counts) => bucketName(counts, bucket));
  const finished: (Series & { total: number })[] = [
    {
      name: "Merged",
      values: buckets.map((counts) => counts.merges),
      color: "var(--series-1)",
      total: data.totals.merges,
    },
    {
      name: "Reverted",
      values: buckets.map((counts) => counts.reverts),
      color: "var(--series-2)",
      hatch: true,
      total: data.totals.reverts,
    },
    {
      name: "Abandoned",
      values: buckets.map((counts) => counts.abandoned),
      color: "var(--series-muted)",
      total: data.totals.abandoned,
    },
  ];
  const mini = (title: string, chart: string): string =>
    `<div><h3>${escapeHtml(title)}</h3>${chart}</div>`;
  const table = tableFold(
    "Show as a table",
    words.numbers,
    [
      words.name,
      "Merged",
      "Reverted",
      "Abandoned",
      "Review rounds",
      "At the merge gate",
      "Escalations",
      "Median hours",
      "Engineer spend",
      "Reviewer spend",
      "Engineer tokens",
      "Reviewer tokens",
      "Lines added",
      "Lines deleted",
    ],
    buckets
      .map((counts, index) => [
        tips[index] ?? counts.start,
        String(counts.merges),
        String(counts.reverts),
        String(counts.abandoned),
        String(counts.reviews),
        String(counts.prs),
        String(counts.escalations),
        // Blank where nothing finished, as the chart leaves a gap there.
        counts.cycleHours === null ? "" : counts.cycleHours.toFixed(1),
        counts.spend.engineer.toFixed(2),
        counts.spend.reviewer.toFixed(2),
        String(counts.tokens.engineer),
        String(counts.tokens.reviewer),
        // Blank where every merged PR lacks a recorded size, which zero would misstate.
        unsizedBucket(counts) ? "" : String(counts.added),
        unsizedBucket(counts) ? "" : String(counts.deleted),
      ])
      .reverse(),
  );
  return [
    section({
      title: `Finished tasks per ${words.per}`,
      body: `${legend(finished)}${columns({
        id: "finished",
        labels,
        tips,
        series: finished,
        aria: `Merged, reverted, and abandoned tasks per ${words.per}: ${String(data.totals.merges)} merged, ${String(data.totals.reverts)} reverted, ${String(data.totals.abandoned)} abandoned.`,
      })}`,
    }),
    spendSection(data, labels, tips),
    sizeSection(data, labels, tips),
    section({
      title: "Trends",
      body: `<div class="minis">${[
        mini(
          "PRs at the merge gate",
          line({
            labels,
            tips,
            values: buckets.map((counts) => counts.prs),
            color: "var(--series-1)",
            integer: true,
            name: "PRs",
            aria: `PRs that first reached the merge gate per ${words.per}, ${String(data.totals.prs)} in all.`,
          }),
        ),
        mini(
          "Escalations",
          line({
            labels,
            tips,
            values: buckets.map((counts) => counts.escalations),
            color: "var(--series-2)",
            integer: true,
            name: "Escalations",
            aria: `Escalations per ${words.per}, ${String(data.totals.escalations)} in all.`,
          }),
        ),
        mini(
          "Median cycle time, hours",
          line({
            labels,
            tips,
            values: buckets.map((counts) => counts.cycleHours),
            color: "var(--series-3)",
            name: "Median cycle time",
            format: hours,
            aria: `Median hours from a task's first thread to done, per ${words.per}.`,
          }),
        ),
      ].join("")}</div>${table}`,
    }),
  ].join("");
}

function spendSection(data: Analytics, labels: string[], tips: string[]): string {
  const { usage, taskCost, buckets } = data;
  const per = BUCKET_WORDS[data.bucket].per;
  const left = (n: number, what: string): string | undefined =>
    n === 0 ? undefined : `${count(n, "thread")} with no recorded ${what} left out`;
  const sums = (pick: (counts: Counts) => number): number =>
    buckets.reduce((sum, counts) => sum + pick(counts), 0);
  const byRole = (pick: (counts: Counts) => Record<Role, number>) =>
    ROLES.map((role) => ({
      name: role.label,
      values: buckets.map((counts) => pick(counts)[role.key]),
      color: role.color,
      hatch: role.hatch,
      total: sums((counts) => pick(counts)[role.key]),
    }));
  const spend = byRole((counts) => counts.spend);
  const used = byRole((counts) => counts.tokens);
  const costSub = [
    taskCost.median === null ? undefined : `median ${dollars(taskCost.median)}`,
    count(taskCost.count, "task"),
    taskCost.unpriced === 0 ? undefined : `${String(taskCost.unpriced)} with no full cost left out`,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
  const models = tableFold(
    "Show by model",
    "Spend and tokens by model",
    ["Model", "Threads", "Tokens", "Estimated spend", "No recorded cost"],
    usage.byModel.map((model) => [
      model.model,
      String(model.threads),
      model.tokens === null ? "" : String(model.tokens),
      model.spend === null ? "" : model.spend.toFixed(2),
      String(model.unpriced),
    ]),
  );
  const split = (series: { total: number }[], format: (value: number) => string): string =>
    ROLES.map((role, index) => `${format(series[index]?.total ?? 0)} ${role.key}`).join(", ");
  return section({
    title: "Spend and tokens",
    body: `<ul class="totals">${[
      total(
        usage.spend === null ? "-" : dollars(usage.spend),
        "Estimated spend",
        left(usage.unpriced, "cost"),
      ),
      total(
        usage.tokens === null ? "-" : tokens(usage.tokens),
        "Tokens",
        left(usage.uncounted, "tokens"),
      ),
      total(
        taskCost.average === null ? "-" : dollars(taskCost.average),
        "Average cost per merged task",
        costSub,
      ),
    ].join("")}</ul><h3>Estimated spend per ${per}</h3>${legend(spend, dollars)}${columns({
      id: "spend",
      labels,
      tips,
      series: spend,
      format: dollars,
      tick: axisDollars,
      aria: `Estimated spend per ${per} by role: ${split(spend, dollars)}.`,
    })}<h3>Tokens per ${per}</h3>${legend(used, tokens)}${columns({
      id: "tokens",
      labels,
      tips,
      series: used,
      format: tokens,
      aria: `Tokens per ${per} by role: ${split(used, tokens)}.`,
    })}${models}`,
  });
}

function sizeSection(data: Analytics, labels: string[], tips: string[]): string {
  const { prSize, reviews, buckets } = data;
  const per = BUCKET_WORDS[data.bucket].per;
  const changed: (Series & { total: number })[] = [
    {
      name: "Added",
      values: buckets.map((counts) => counts.added),
      color: "var(--series-3)",
      total: prSize.added,
    },
    {
      name: "Deleted",
      values: buckets.map((counts) => counts.deleted),
      color: "var(--series-2)",
      hatch: true,
      total: prSize.deleted,
    },
  ];
  // Merged PRs whose sizes were all left unrecorded have no line count, which zero would misstate.
  const noSizes = prSize.merged > 0 && prSize.merged === prSize.unrecorded;
  const unrecorded = (n: number): string => `${count(n, "merged PR")} with no recorded size`;
  const rows = buckets.map((counts) =>
    counts.unsized === 0
      ? undefined
      : unsizedBucket(counts)
        ? [unrecorded(counts.unsized)]
        : [
            `Added ${String(counts.added)}`,
            `Deleted ${String(counts.deleted)}`,
            unrecorded(counts.unsized),
          ],
  );
  const aria = noSizes
    ? `not recorded for any of the ${count(prSize.merged, "merged PR")}`
    : `${String(prSize.added)} added, ${String(prSize.deleted)} deleted${prSize.unrecorded === 0 ? "" : `, ${unrecorded(prSize.unrecorded)}`}`;
  const sizeSub = [
    prSize.median === null ? undefined : `median ${lines(prSize.median)}`,
    count(prSize.merged - prSize.unrecorded, "PR"),
    prSize.unrecorded === 0 ? undefined : `${String(prSize.unrecorded)} not recorded`,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
  return section({
    title: "PR size and review",
    body: `<ul class="totals">${[
      total(noSizes ? "-" : String(prSize.added), "Lines added"),
      total(noSizes ? "-" : String(prSize.deleted), "Lines deleted"),
      total(prSize.average === null ? "-" : lines(prSize.average), "Average PR size", sizeSub),
      total(
        reviews.firstPass === null ? "-" : `${String(Math.round(reviews.firstPass))}%`,
        "First-pass approval",
        reviews.merged === 0 ? undefined : `of ${count(reviews.merged, "merged PR")}`,
      ),
      total(
        reviews.averageRounds === null ? "-" : reviews.averageRounds.toFixed(1),
        "Review rounds per PR",
      ),
    ].join("")}</ul><h3>Lines changed per ${per}</h3>${legend(
      changed,
      noSizes ? () => "not recorded" : String,
    )}${columns({
      id: "lines",
      labels,
      tips,
      series: changed,
      rows,
      aria: `Lines added and deleted by merged PRs per ${per}: ${aria}.`,
    })}`,
  });
}

/**
 * The Analytics page: totals, finished tasks per bucket, spend and tokens, PR size and review,
 * trends, and a chart builder, for the sidebar's project.
 */
export function analyticsRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "GET",
      path: /^\/analytics$/,
      handle: ({ render, store, url, shell, request }) => {
        const span =
          SPANS.find(({ value }) => value === url.searchParams.get("days"))?.value ?? DEFAULT_SPAN;
        const days = span === "all" ? span : Number(span);
        const bucket = BUCKETS.find((value) => value === url.searchParams.get("bucket")) ?? "day";
        const repo = shell?.project;
        const zone = zoneOf(request);
        const builder = builderQuery(url.searchParams);
        const data = store.read("analytics", () =>
          factory.analytics({ ...(repo === undefined ? {} : { repo }), days, bucket, zone }),
        );
        const scale = segmented(
          "Group by",
          BUCKETS.map((value) => ({
            href: pageHref(span, value, builder),
            label: BUCKET_WORDS[value].name,
            current: value === bucket,
          })),
        );
        const period = segmented(
          "Period",
          SPANS.map(({ value, label }) => ({
            href: pageHref(value, bucket, builder),
            label,
            current: value === span,
          })),
        );

        let body: string;
        if (!data.ok) body = empty("The numbers could not be read.");
        else {
          const { totals: sums, cycleHours } = data.value;
          const nothing =
            sums.prs +
              sums.reviews +
              sums.merges +
              sums.reverts +
              sums.escalations +
              sums.abandoned ===
              0 &&
            cycleHours.count === 0 &&
            data.value.usage.threads === 0;
          body = nothing
            ? empty("Nothing to chart yet.")
            : `${totals(data.value)}${charts(data.value)}${chartBuilder({
                params: url.searchParams,
                hidden: spanQuery(span, bucket),
                bucket,
                draw: (spec) =>
                  store.read("chart builder", () => {
                    try {
                      return factory.plot({
                        ...spec,
                        ...(repo === undefined ? {} : { repo }),
                        days,
                      });
                    } catch (error) {
                      if (error instanceof PlotTooLargeError) return error;
                      throw error;
                    }
                  }),
              })}${CHART_TIP_SCRIPT_TAG}`;
        }
        render("Analytics", `${store.banner}${body}`, {
          section: "/analytics",
          picker: true,
          actions: `${scale}${period}`,
        });
      },
    },
  ];
}
