import { BUCKETS, type Analytics, type Bucket } from "../factory/analytics.js";
import { MONTHS } from "../time.js";
import { columns, legend, line, tableFold, type Series } from "./charts.js";
import { CHART_TIP_SCRIPT_TAG } from "./chart-tip.js";
import type { FactoryPages } from "./factory.js";
import { dayLabel, empty, escapeHtml, section, segmented } from "./html.js";
import type { Route } from "./http.js";
import { zoneOf } from "./times.js";

/** The periods on offer, in the order shown, by their `days` value in the query string. */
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

/** The page's address for a period and bucket, leaving out each one at its default. */
function pageHref(span: string, bucket: Bucket): string {
  const query = new URLSearchParams();
  if (span !== DEFAULT_SPAN) query.set("days", span);
  if (bucket !== "day") query.set("bucket", bucket);
  const text = query.toString();
  return text === "" ? "/analytics" : `/analytics?${text}`;
}

/** A bucket's short name under a chart: "Nov 23" for a day or the Monday of a week, "Nov 2026" for a month. */
function axisLabel(start: string, bucket: Bucket): string {
  return bucket === "month"
    ? `${MONTHS[Number(start.slice(5, 7)) - 1] ?? ""} ${start.slice(0, 4)}`
    : dayLabel(start);
}

/** A bucket's full name, for its hover tip and table row, saying when the period covers only part of it. */
function bucketName(counts: Analytics["buckets"][number], bucket: Bucket): string {
  const name =
    bucket === "week" ? `Week of ${dayLabel(counts.start)}` : axisLabel(counts.start, bucket);
  return counts.partial ? `${name} (partial)` : name;
}

function hours(value: number): string {
  return `${value.toFixed(1)} h`;
}

function total(value: string, label: string, sub?: string): string {
  return `<li><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span>${sub === undefined ? "" : `<span>${escapeHtml(sub)}</span>`}</li>`;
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

/** The Analytics page: totals, finished tasks per bucket, and trends, for the sidebar's project. */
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
        const data = store.read("analytics", () =>
          factory.analytics({ ...(repo === undefined ? {} : { repo }), days, bucket, zone }),
        );
        const scale = segmented(
          "Group by",
          BUCKETS.map((value) => ({
            href: pageHref(span, value),
            label: BUCKET_WORDS[value].name,
            current: value === bucket,
          })),
        );
        const period = segmented(
          "Period",
          SPANS.map(({ value, label }) => ({
            href: pageHref(value, bucket),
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
              0 && cycleHours.count === 0;
          body = nothing
            ? empty("Nothing to chart yet.")
            : `${totals(data.value)}${charts(data.value)}${CHART_TIP_SCRIPT_TAG}`;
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
