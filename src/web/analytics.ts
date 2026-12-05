import type { Analytics } from "../factory/analytics.js";
import { columns, legend, line, tableFold, type Series } from "./charts.js";
import { CHART_TIP_SCRIPT_TAG } from "./chart-tip.js";
import type { FactoryPages } from "./factory.js";
import { dayLabel, empty, escapeHtml, section, segmented } from "./html.js";
import type { Route } from "./http.js";
import { zoneOf } from "./times.js";

type Role = keyof Analytics["days"][number]["spend"];

/** The roles the spend and token charts stack, from the bottom up. */
const ROLES: { key: Role; label: string; color: string; hatch: boolean }[] = [
  { key: "engineer", label: "Engineer", color: "var(--series-1)", hatch: false },
  { key: "reviewer", label: "Reviewer", color: "var(--series-4)", hatch: true },
];

/** The periods on offer, in the order shown. */
const SPANS = ["7", "30", "90"] as const;
const DEFAULT_SPAN = "30";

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
  const labels = data.days.map((day) => dayLabel(day.day));
  const finished: (Series & { total: number })[] = [
    {
      name: "Merged",
      values: data.days.map((day) => day.merges),
      color: "var(--series-1)",
      total: data.totals.merges,
    },
    {
      name: "Reverted",
      values: data.days.map((day) => day.reverts),
      color: "var(--series-2)",
      hatch: true,
      total: data.totals.reverts,
    },
    {
      name: "Abandoned",
      values: data.days.map((day) => day.abandoned),
      color: "var(--series-muted)",
      total: data.totals.abandoned,
    },
  ];
  const mini = (title: string, chart: string): string =>
    `<div><h3>${escapeHtml(title)}</h3>${chart}</div>`;
  const table = tableFold(
    "Show as a table",
    "Daily numbers",
    [
      "Day",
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
    data.days
      .map((day, index) => [
        labels[index] ?? day.day,
        String(day.merges),
        String(day.reverts),
        String(day.abandoned),
        String(day.reviews),
        String(day.prs),
        String(day.escalations),
        // Blank on a day nothing finished, as the chart leaves a gap there.
        day.cycleHours === null ? "" : day.cycleHours.toFixed(1),
        day.spend.engineer.toFixed(2),
        day.spend.reviewer.toFixed(2),
        String(day.tokens.engineer),
        String(day.tokens.reviewer),
        // Blank on a day whose merged PRs all lack a recorded size, which zero would misstate.
        unsizedDay(day) ? "" : String(day.added),
        unsizedDay(day) ? "" : String(day.deleted),
      ])
      .reverse(),
  );
  return [
    section({
      title: "Finished tasks per day",
      body: `${legend(finished)}${columns({
        id: "finished",
        labels,
        series: finished,
        aria: `Merged, reverted, and abandoned tasks per day: ${String(data.totals.merges)} merged, ${String(data.totals.reverts)} reverted, ${String(data.totals.abandoned)} abandoned.`,
      })}`,
    }),
    spendSection(data),
    sizeSection(data),
    section({
      title: "Trends",
      body: `<div class="minis">${[
        mini(
          "PRs at the merge gate",
          line({
            labels,
            values: data.days.map((day) => day.prs),
            color: "var(--series-1)",
            integer: true,
            name: "PRs",
            aria: `PRs that first reached the merge gate per day, ${String(data.totals.prs)} in all.`,
          }),
        ),
        mini(
          "Escalations",
          line({
            labels,
            values: data.days.map((day) => day.escalations),
            color: "var(--series-2)",
            integer: true,
            name: "Escalations",
            aria: `Escalations per day, ${String(data.totals.escalations)} in all.`,
          }),
        ),
        mini(
          "Median cycle time, hours",
          line({
            labels,
            values: data.days.map((day) => day.cycleHours),
            color: "var(--series-3)",
            name: "Median cycle time",
            format: hours,
            aria: "Median hours from a task's first thread to done, per day.",
          }),
        ),
      ].join("")}</div>${table}`,
    }),
  ].join("");
}

function spendSection(data: Analytics): string {
  const { usage, taskCost } = data;
  const labels = data.days.map((day) => dayLabel(day.day));
  const left = (n: number, what: string): string | undefined =>
    n === 0 ? undefined : `${count(n, "thread")} with no recorded ${what} left out`;
  const sums = (pick: (day: Analytics["days"][number]) => number): number =>
    data.days.reduce((sum, day) => sum + pick(day), 0);
  const byRole = (pick: (day: Analytics["days"][number]) => Record<Role, number>) =>
    ROLES.map((role) => ({
      name: role.label,
      values: data.days.map((day) => pick(day)[role.key]),
      color: role.color,
      hatch: role.hatch,
      total: sums((day) => pick(day)[role.key]),
    }));
  const spend = byRole((day) => day.spend);
  const used = byRole((day) => day.tokens);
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
    ].join("")}</ul><h3>Estimated spend per day</h3>${legend(spend, dollars)}${columns({
      id: "spend",
      labels,
      series: spend,
      format: dollars,
      tick: axisDollars,
      aria: `Estimated spend per day by role: ${split(spend, dollars)}.`,
    })}<h3>Tokens per day</h3>${legend(used, tokens)}${columns({
      id: "tokens",
      labels,
      series: used,
      format: tokens,
      aria: `Tokens per day by role: ${split(used, tokens)}.`,
    })}${models}`,
  });
}

/** Whether every PR merged that day lacks a recorded size, so the day has no line count. */
function unsizedDay(day: Analytics["days"][number]): boolean {
  return day.unsized > 0 && day.unsized === day.merges;
}

function sizeSection(data: Analytics): string {
  const { prSize, reviews } = data;
  const labels = data.days.map((day) => dayLabel(day.day));
  const changed: (Series & { total: number })[] = [
    {
      name: "Added",
      values: data.days.map((day) => day.added),
      color: "var(--series-3)",
      total: prSize.added,
    },
    {
      name: "Deleted",
      values: data.days.map((day) => day.deleted),
      color: "var(--series-2)",
      hatch: true,
      total: prSize.deleted,
    },
  ];
  // Merged PRs whose sizes were all left unrecorded have no line count, which zero would misstate.
  const noSizes = prSize.merged > 0 && prSize.merged === prSize.unrecorded;
  const unrecorded = (n: number): string => `${count(n, "merged PR")} with no recorded size`;
  const tips = data.days.map((day) =>
    day.unsized === 0
      ? undefined
      : unsizedDay(day)
        ? [unrecorded(day.unsized)]
        : [`Added ${String(day.added)}`, `Deleted ${String(day.deleted)}`, unrecorded(day.unsized)],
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
    ].join("")}</ul><h3>Lines changed per day</h3>${legend(
      changed,
      noSizes ? () => "not recorded" : String,
    )}${columns({
      id: "lines",
      labels,
      series: changed,
      tips,
      aria: `Lines added and deleted by merged PRs per day: ${aria}.`,
    })}`,
  });
}

/**
 * The Analytics page: totals, finished tasks per day, spend and tokens, PR size and review, and
 * trends, for the sidebar's project.
 */
export function analyticsRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "GET",
      path: /^\/analytics$/,
      handle: ({ render, store, url, shell, request }) => {
        const span = SPANS.find((value) => value === url.searchParams.get("days")) ?? DEFAULT_SPAN;
        const days = Number(span);
        const repo = shell?.project;
        const zone = zoneOf(request);
        const data = store.read("analytics", () =>
          factory.analytics(repo === undefined ? { days, zone } : { repo, days, zone }),
        );
        const period = segmented(
          "Period",
          SPANS.map((value) => ({
            href: value === DEFAULT_SPAN ? "/analytics" : `/analytics?days=${value}`,
            label: `${value} days`,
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
            : `${totals(data.value)}${charts(data.value)}${CHART_TIP_SCRIPT_TAG}`;
        }
        render("Analytics", `${store.banner}${body}`, {
          section: "/analytics",
          picker: true,
          actions: period,
        });
      },
    },
  ];
}
