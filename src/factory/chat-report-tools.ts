import { z } from "zod";
import { utcMinute } from "../time.js";
import { CHART_METRICS } from "./chart.js";
import {
  REPORT_KINDS,
  WEEKDAYS,
  describeRequest,
  describeSchedule,
  formatConversation,
  makeSchedule,
  parseConversation,
  type ScheduledReport,
} from "./reports.js";
import { tool } from "./tool.js";

const conversation = z
  .string()
  .min(1)
  .describe(
    "this conversation's address, exactly as the note that starts [This conversation's address gives it, such as slack:C0123ABCD:1700000000.000100",
  );

function summary(report: ScheduledReport): Record<string, unknown> {
  return {
    report_id: report.id,
    report: describeRequest(report.request),
    schedule: describeSchedule(report.schedule),
    time_zone: report.schedule.timeZone,
    next_run: utcMinute(Date.parse(report.nextRunAt)),
    posts_to: formatConversation(report.conversation),
    last_run: report.lastRunAt === null ? null : utcMinute(Date.parse(report.lastRunAt)),
    last_error: report.lastError,
  };
}

const ONLY_REPORTS =
  "A report only reads stats and charts; it cannot schedule factory work or tasks.";

const COMMUNICATOR = ["communicator"] as const;

/** The tools that schedule stats and chart reports into a chat. Their logic is in `ScheduledReports`. */
export const REPORT_TOOLS = [
  tool({
    name: "schedule_report",
    description: `Schedule a stats or chart report that Hephaestus posts in this conversation on given days at a time of day, such as factory stats every weekday at 09:00. Pass this conversation's address. When the person gives no time, or a time or days you cannot read for sure, ask in one line and do not guess. Reply with the confirmation the tool returns, which names the schedule and its time zone. ${ONLY_REPORTS}`,
    shape: {
      conversation,
      report: z
        .enum(REPORT_KINDS)
        .describe(
          "factory_stats (as get_factory_stats gives), usage_stats (as get_usage_stats gives), or chart (as get_factory_chart draws)",
        ),
      metric: z
        .enum(CHART_METRICS)
        .optional()
        .describe("for a chart only: merges_per_day, tasks_by_stage, or review_rounds"),
      window: z
        .string()
        .optional()
        .describe("the time window each run covers, such as 24h, 7d, or 30d; default 7d"),
      repo: z.string().optional().describe("owner/repo to limit the report to one project"),
      days: z
        .array(z.enum(WEEKDAYS))
        .optional()
        .describe(
          "the days it runs, such as [mon, tue, wed, thu, fri] for weekdays; leave it out for every day",
        ),
      time: z
        .string()
        .describe("the time of day it runs, as HH:MM on a 24-hour clock, such as 09:00"),
      time_zone: z
        .string()
        .optional()
        .describe(
          "the IANA time zone the time is read in, such as Europe/Berlin; leave it out for the Hephaestus host's time zone",
        ),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: ({ conversation, report, metric, window, repo, days, time, time_zone }, { reports }) => {
      const created = reports.create(
        parseConversation(conversation),
        { kind: report, metric, window, repo },
        makeSchedule({ days, time, timeZone: time_zone }),
      );
      return {
        ...summary(created),
        confirmation: `Scheduled report ${String(created.id)}: ${describeRequest(created.request)}, posted here ${describeSchedule(created.schedule)}. Next run ${utcMinute(Date.parse(created.nextRunAt))}.`,
      };
    },
  }),
  tool({
    name: "list_reports",
    description: `The reports scheduled in this conversation's channel, with each one's schedule, time zone, next run, where it posts, and the error of its last run, if it failed. Pass this conversation's address. ${ONLY_REPORTS}`,
    shape: { conversation },
    roles: COMMUNICATOR,
    readOnly: true,
    run: ({ conversation }, { reports }) => ({
      reports: reports.list(parseConversation(conversation)).map(summary),
    }),
  }),
  tool({
    name: "delete_report",
    description: `Delete a scheduled report of this conversation's channel, by the id list_reports gives, when a person asks for it. Pass this conversation's address. A report of another channel cannot be deleted from here.`,
    shape: {
      conversation,
      report_id: z.number().int().describe("the report's id, as list_reports gives it"),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: ({ conversation, report_id }, { reports }) => ({
      deleted: summary(reports.delete(parseConversation(conversation), report_id)),
    }),
  }),
];
