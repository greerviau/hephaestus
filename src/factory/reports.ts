import type { Database } from "../store.js";
import { PLATFORMS, PLATFORM_NAMES, type PlatformName } from "../messaging.js";
import { utcMinute } from "../time.js";
import { CHART_METRICS, chartData, type ChartMetric } from "./chart.js";
import { barFigure, CHART_DIR, deliverChart } from "./chart-image.js";
import { prUrl } from "./github.js";
import {
  doneTasks,
  factoryStats,
  formatFactoryStats,
  formatUsageStats,
  mergedPrs,
  parseWindow,
  usageStats,
  type MergedPr,
} from "./stats.js";

export const REPORT_KINDS = ["factory_stats", "usage_stats", "chart", "changelog"] as const;
type ReportKind = (typeof REPORT_KINDS)[number];

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
type Weekday = (typeof WEEKDAYS)[number];

/**
 * Which report to make: the request a stats or chart tool call takes, or a changelog of one
 * project's merged PRs or, with `allProjects`, of every factory project's.
 */
interface ReportRequest {
  kind: ReportKind;
  metric?: ChartMetric | undefined;
  window?: string | undefined;
  repo?: string | undefined;
  /** A changelog of every factory project; a changelog without it names its project in `repo`. */
  allProjects?: boolean | undefined;
}

/** The window a report covers when it names none: a day for a changelog, a week for the rest. */
function windowOf(request: ReportRequest): string {
  return request.window ?? (request.kind === "changelog" ? "24h" : "7d");
}

/** Days of the week, a time of day as HH:MM, and the IANA time zone that time is read in. */
interface ReportSchedule {
  days: Weekday[];
  time: string;
  timeZone: string;
}

/** Where a report posts: a chat on one platform, as `Messaging.sendTo` takes it. */
interface Conversation {
  platform: PlatformName;
  chat: string;
}

export interface ScheduledReport {
  id: number;
  conversation: Conversation;
  request: ReportRequest;
  schedule: ReportSchedule;
  nextRunAt: string;
  lastRunAt: string | null;
  lastError: string | null;
  createdAt: string;
}

/** Posts a message to a chat; with `attachments`, its `MEDIA:` lines attach files. */
type Send = (
  platform: PlatformName,
  chat: string,
  text: string,
  attachments: boolean,
) => Promise<void>;

/** A run this late, such as after Hephaestus was down, still posts; a later one waits for the next time. */
export const LATE_RUN_MS = 60 * 60_000;
/** The most reports one conversation may hold. */
export const MAX_REPORTS_PER_CONVERSATION = 20;
const MAX_ERROR = 300;

/** The time zone the Hephaestus host keeps, which a schedule with none named is read in. */
export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Reads a conversation address, `platform:chat`, as the chat gives it to the agent. */
export function parseConversation(address: string): Conversation {
  const text = address.trim();
  const colon = text.indexOf(":");
  const platform = text.slice(0, colon) as PlatformName;
  const chat = text.slice(colon + 1);
  if (colon < 0 || !PLATFORM_NAMES.includes(platform)) {
    throw new Error(
      `"${address}" is not a conversation address. Pass the address this conversation's context gives, such as slack:C0123ABCD.`,
    );
  }
  const shape = PLATFORMS[platform].chatShape ?? PLATFORMS[platform].idShape;
  if (!shape.test(chat)) {
    throw new Error(`"${address}" is not a ${PLATFORMS[platform].label} conversation address.`);
  }
  return { platform, chat };
}

/** The channel a conversation is in, which lists and deletes are scoped to: a Slack thread's channel, else the chat. */
function channelOf(conversation: Conversation): string {
  return conversation.platform === "slack"
    ? (conversation.chat.split(":")[0] ?? conversation.chat)
    : conversation.chat;
}

export function formatConversation(conversation: Conversation): string {
  return `${conversation.platform}:${conversation.chat}`;
}

/** Checks a schedule's parts and gives it in its stored form; refuses a time or zone it cannot read. */
export function makeSchedule(input: {
  days?: readonly Weekday[] | undefined;
  time: string;
  timeZone?: string | undefined;
}): ReportSchedule {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(input.time.trim());
  if (match === null) {
    throw new Error(
      `"${input.time}" is not a time of day. Give it as HH:MM on a 24-hour clock, such as 09:00 or 17:30.`,
    );
  }
  const timeZone = input.timeZone?.trim() || hostTimeZone();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(
      `"${timeZone}" is not a time zone. Give an IANA time zone such as Europe/Berlin or America/New_York, or leave it out for the Hephaestus host's.`,
    );
  }
  const given = new Set(
    input.days === undefined || input.days.length === 0 ? WEEKDAYS : input.days,
  );
  return {
    days: WEEKDAYS.filter((day) => given.has(day)),
    time: `${match[1]?.padStart(2, "0") ?? "00"}:${match[2] ?? "00"}`,
    // Intl names the zone the way it was given, so "utc" and "UTC" are one zone.
    timeZone: new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone,
  };
}

/** A zone's wall clock at an instant. */
function wallClock(
  ms: number,
  timeZone: string,
): { y: number; m: number; d: number; h: number; mi: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(ms);
  const part = (type: string): number => Number(parts.find((each) => each.type === type)?.value);
  return {
    y: part("year"),
    m: part("month") - 1,
    d: part("day"),
    h: part("hour"),
    mi: part("minute"),
  };
}

/** How far a zone's wall clock is ahead of UTC at an instant. */
function offset(ms: number, timeZone: string): number {
  const wall = wallClock(ms, timeZone);
  return Date.UTC(wall.y, wall.m, wall.d, wall.h, wall.mi) - Math.floor(ms / 60_000) * 60_000;
}

/**
 * The instant a zone's wall clock shows a date and time. A time the clock shows twice is its
 * first pass; a time a clock change skips runs that much later.
 */
function instantOf(
  y: number,
  m: number,
  d: number,
  h: number,
  mi: number,
  timeZone: string,
): number {
  const asUtc = Date.UTC(y, m, d, h, mi);
  // No zone changes its offset twice within two days, so these are the offsets on either side.
  const earlier = asUtc - offset(asUtc - 86_400_000, timeZone);
  const later = asUtc - offset(asUtc + 86_400_000, timeZone);
  const shows = (at: number): boolean => {
    const wall = wallClock(at, timeZone);
    return wall.y === y && wall.m === m && wall.d === d && wall.h === h && wall.mi === mi;
  };
  const matches = [earlier, later].filter(shows);
  return matches.length > 0 ? Math.min(...matches) : earlier;
}

/** The first time after `afterMs` that a schedule runs. */
export function nextRun(schedule: ReportSchedule, afterMs: number): number {
  const [hour = 0, minute = 0] = schedule.time.split(":").map(Number);
  const today = wallClock(afterMs, schedule.timeZone);
  for (let ahead = 0; ahead <= 8; ahead += 1) {
    const date = new Date(Date.UTC(today.y, today.m, today.d + ahead));
    const day = WEEKDAYS[date.getUTCDay()];
    if (day === undefined || !schedule.days.includes(day)) continue;
    const at = instantOf(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      hour,
      minute,
      schedule.timeZone,
    );
    if (at > afterMs) return at;
  }
  throw new Error("The schedule has no day to run on.");
}

const DAY_NAMES: Record<Weekday, string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

/** Names as "A", "A and B", or "A, B and C". */
function listed(names: string[]): string {
  return names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1] ?? ""}`;
}

/** When a schedule runs, without its time zone, such as "every weekday (Monday to Friday) at 09:00". */
export function describeWhen(schedule: ReportSchedule): string {
  const days = schedule.days.join(",");
  const when =
    days === WEEKDAYS.join(",")
      ? "every day"
      : days === "mon,tue,wed,thu,fri"
        ? "every weekday (Monday to Friday)"
        : days === "sun,sat"
          ? "every Saturday and Sunday"
          : `every ${listed(schedule.days.map((day) => DAY_NAMES[day]))}`;
  return `${when} at ${schedule.time}`;
}

/** A schedule in words, with its time zone, such as "every weekday (Monday to Friday) at 09:00, Europe/Berlin time". */
export function describeSchedule(schedule: ReportSchedule): string {
  return `${describeWhen(schedule)}, ${schedule.timeZone} time`;
}

/** What a report is, in words, such as "factory stats for the last 7d". */
export function describeRequest(request: ReportRequest): string {
  const what =
    request.kind === "factory_stats"
      ? "factory stats"
      : request.kind === "usage_stats"
        ? "usage and cost stats"
        : request.kind === "changelog"
          ? "a changelog of merged PRs"
          : `a ${request.metric ?? "chart"} chart`;
  const scope =
    request.repo !== undefined
      ? ` of ${request.repo}`
      : request.allProjects === true
        ? " of every factory project"
        : "";
  return `${what} for the last ${windowOf(request)}${scope}`;
}

/** The projects a report covers, for a changelog, which always names them. */
export function describeScope(request: ReportRequest): string | undefined {
  if (request.kind !== "changelog") return undefined;
  return request.repo ?? "every factory project";
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

function changelogEntry(pr: MergedPr): string {
  const issue = pr.issueNumber === null ? "" : `, issue #${String(pr.issueNumber)}`;
  return `- ${pr.reverted ? "Reverted: " : ""}${pr.title} (PR #${String(pr.prNumber)}${issue}) ${prUrl(pr.repo, pr.prNumber)}`;
}

/**
 * The PRs merged in a window as chat lines, grouped by project when it covers every project, or
 * null when nothing merged. A task done in the window with no recorded merge time is counted, not listed.
 */
function formatChangelog(
  merged: readonly MergedPr[],
  unrecorded: number,
  label: string,
  repo: string | null,
): string | null {
  if (merged.length === 0 && unrecorded === 0) return null;
  const where = repo === null ? "across every factory project" : `in ${repo}`;
  const lines = [
    merged.length === 0
      ? `No merge was recorded ${where} in the last ${label}.`
      : `${plural(merged.length, "PR")} merged ${where} in the last ${label}:`,
  ];
  if (repo === null) {
    for (const project of [...new Set(merged.map((pr) => pr.repo))].sort()) {
      lines.push(`${project}:`);
      lines.push(...merged.filter((pr) => pr.repo === project).map(changelogEntry));
    }
  } else {
    lines.push(...merged.map(changelogEntry));
  }
  if (unrecorded > 0) {
    lines.push(
      `${plural(unrecorded, "task")} reached Done in this window with no recorded merge time, so ${unrecorded === 1 ? "it is" : "they are"} left out.`,
    );
  }
  return lines.join("\n");
}

interface Row {
  id: number;
  platform: string;
  chat: string;
  request: string;
  schedule: string;
  next_run_at: string;
  last_run_at: string | null;
  last_error: string | null;
  created_at: string;
}

function fromRow(row: Row): ScheduledReport {
  return {
    id: row.id,
    conversation: { platform: row.platform as PlatformName, chat: row.chat },
    request: JSON.parse(row.request) as ReportRequest,
    schedule: JSON.parse(row.schedule) as ReportSchedule,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

interface ScheduledReportsOptions {
  db: Database;
  now?: () => Date;
  /** Where chart PNGs are written; defaults to the folder the chart tool uses. */
  chartDir?: string | undefined;
}

/**
 * Stats, chart, and changelog reports the chat agent or the dashboard schedules, each posted on its
 * schedule to the conversation it names. They are rows in the state database, so they outlast a
 * restart. A pass posts a run only after claiming it by the next run time it read, so an edit or
 * delete stops every run not yet claimed, though a run claimed before it still posts as it was.
 * A run's next run time is saved before it posts, so a run is never posted twice, but a run cut
 * off by a crash or restart while posting is lost.
 */
export class ScheduledReports {
  private readonly now: () => Date;
  private send: Send | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly options: ScheduledReportsOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Sets how reports are posted; until it is set, due reports wait. */
  setSender(send: Send): void {
    this.send = send;
  }

  /**
   * Makes a report from current data, as text ready to post. A chart's text carries its `MEDIA:`
   * line. A changelog with nothing merged gives null, so nothing is posted.
   */
  render(request: ReportRequest): { text: string; attachments: boolean } | null {
    const { db } = this.options;
    const now = this.now();
    const options = { window: request.window, repo: request.repo, now };
    if (request.kind === "changelog") {
      const window = parseWindow(windowOf(request), now);
      const repo = request.repo ?? null;
      const unrecorded = doneTasks(db, window, repo).filter((task) => task.mergedAt === null);
      const text = formatChangelog(
        mergedPrs(db, window, repo),
        unrecorded.length,
        window.label,
        repo,
      );
      return text === null ? null : { text, attachments: false };
    }
    if (request.kind === "factory_stats") {
      const stats = factoryStats(db, options);
      const byTarget: Record<string, number> = {};
      for (const [to, n] of Object.entries(stats.escalations.byTarget)) {
        const target = ROLE_WORDS.test(to) ? "factory" : to;
        byTarget[target] = (byTarget[target] ?? 0) + n;
      }
      const escalations = { ...stats.escalations, byTarget };
      return { text: formatFactoryStats({ ...stats, escalations }), attachments: false };
    }
    if (request.kind === "usage_stats") {
      return { text: formatUsageStats(usageStats(db, options)), attachments: false };
    }
    const chart = chartData(db, { ...options, metric: request.metric ?? CHART_METRICS[0] });
    if (chart.kind === "no-data") return { text: chart.message, attachments: false };
    const { report } = deliverChart(
      this.options.chartDir ?? CHART_DIR,
      request.metric ?? CHART_METRICS[0],
      barFigure(chart),
    );
    return { text: report, attachments: true };
  }

  /** Saves a report; its request is checked by making it once, so a bad window is refused now. */
  create(
    conversation: Conversation,
    request: ReportRequest,
    schedule: ReportSchedule,
  ): ScheduledReport {
    this.check(conversation, request);
    const now = this.now();
    const result = this.options.db
      .prepare(
        `INSERT INTO scheduled_reports (platform, chat, request, schedule, next_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        conversation.platform,
        conversation.chat,
        JSON.stringify(request),
        JSON.stringify(schedule),
        new Date(nextRun(schedule, now.getTime())).toISOString(),
        now.toISOString(),
      );
    return this.get(result.lastInsertRowid) as ScheduledReport;
  }

  /**
   * Replaces a report's destination, request, and schedule, checked as `create` checks them. Its
   * next run is worked out again from now, so it no longer runs at the time the old schedule gave,
   * and its last error is cleared, since it was about the report as it was.
   */
  update(
    id: number,
    conversation: Conversation,
    request: ReportRequest,
    schedule: ReportSchedule,
  ): ScheduledReport {
    if (this.get(id) === undefined) throw new Error(`There is no scheduled report ${String(id)}.`);
    this.check(conversation, request, id);
    this.options.db
      .prepare(
        `UPDATE scheduled_reports
         SET platform = ?, chat = ?, request = ?, schedule = ?, next_run_at = ?, last_error = NULL
         WHERE id = ?`,
      )
      .run(
        conversation.platform,
        conversation.chat,
        JSON.stringify(request),
        JSON.stringify(schedule),
        new Date(nextRun(schedule, this.now().getTime())).toISOString(),
        id,
      );
    return this.get(id) as ScheduledReport;
  }

  /** Refuses a request that cannot be made, or a channel that holds as many reports as it may, not counting `except`. */
  private check(conversation: Conversation, request: ReportRequest, except?: number): void {
    if (request.kind === "chart" && request.metric === undefined) {
      throw new Error(`A chart report needs a metric: one of ${CHART_METRICS.join(", ")}.`);
    }
    if (request.kind !== "chart" && request.metric !== undefined) {
      throw new Error("Only a chart report takes a metric.");
    }
    if (request.kind !== "changelog" && request.allProjects === true) {
      throw new Error(
        "Only a changelog report takes all_projects; the other reports cover every project without a repo.",
      );
    }
    if (
      request.kind === "changelog" &&
      (request.repo === undefined) !== (request.allProjects === true)
    ) {
      throw new Error(
        request.repo === undefined
          ? "A changelog report covers one project: pass its repo, or all_projects to cover every factory project."
          : "Pass a changelog report either a repo or all_projects, not both.",
      );
    }
    // Reading the report's data once checks its window now; a repo is not checked, as the stats tools do not check one.
    if (request.kind === "chart") {
      chartData(this.options.db, {
        ...request,
        metric: request.metric ?? CHART_METRICS[0],
        now: this.now(),
      });
    } else {
      this.render(request);
    }
    if (
      this.list(conversation).filter((report) => report.id !== except).length >=
      MAX_REPORTS_PER_CONVERSATION
    ) {
      throw new Error(
        `This channel already has ${String(MAX_REPORTS_PER_CONVERSATION)} scheduled reports. Delete one before adding another.`,
      );
    }
  }

  /** One report by its id, of any channel. */
  get(id: number): ScheduledReport | undefined {
    const row = this.options.db.prepare("SELECT * FROM scheduled_reports WHERE id = ?").get(id) as
      Row | undefined;
    return row === undefined ? undefined : fromRow(row);
  }

  /** Every report, of every channel, oldest first. */
  all(): ScheduledReport[] {
    return (
      this.options.db.prepare("SELECT * FROM scheduled_reports ORDER BY id").all() as Row[]
    ).map(fromRow);
  }

  /** The reports of a conversation's channel, oldest first; a Slack channel's threads share one list. */
  list(conversation: Conversation): ScheduledReport[] {
    return this.all().filter(
      (report) =>
        report.conversation.platform === conversation.platform &&
        channelOf(report.conversation) === channelOf(conversation),
    );
  }

  /**
   * Deletes a report. Given a conversation, only a report of its channel is found, so a chat
   * cannot delete another channel's report.
   */
  delete(id: number, conversation?: Conversation): ScheduledReport {
    const report = (conversation === undefined ? this.all() : this.list(conversation)).find(
      (each) => each.id === id,
    );
    if (report === undefined) {
      throw new Error(
        conversation === undefined
          ? `There is no scheduled report ${String(id)}.`
          : `There is no scheduled report ${String(id)} in this channel. list_reports gives this channel's reports.`,
      );
    }
    this.options.db.prepare("DELETE FROM scheduled_reports WHERE id = ?").run(id);
    return report;
  }

  /** Posts every due report, one pass at a time. A report that fails does not hold up the others. */
  tick(): Promise<void> {
    this.running ??= this.runDue().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runDue(): Promise<void> {
    const send = this.send;
    if (send === undefined) return;
    const now = this.now();
    const due = (
      this.options.db
        .prepare("SELECT * FROM scheduled_reports WHERE next_run_at <= ? ORDER BY next_run_at, id")
        .all(now.toISOString()) as Row[]
    ).map(fromRow);
    for (const report of due) {
      const next = new Date(nextRun(report.schedule, now.getTime())).toISOString();
      // Saved before posting, so a run is never posted twice. No change means the report was
      // deleted or run since this pass read it, so it is not posted.
      const claimed = this.options.db
        .prepare("UPDATE scheduled_reports SET next_run_at = ? WHERE id = ? AND next_run_at = ?")
        .run(next, report.id, report.nextRunAt);
      if (claimed.changes === 0) continue;
      if (now.getTime() - Date.parse(report.nextRunAt) > LATE_RUN_MS) continue;
      const error = await this.post(report, send, next);
      this.options.db
        .prepare("UPDATE scheduled_reports SET last_run_at = ?, last_error = ? WHERE id = ?")
        .run(now.toISOString(), error, report.id);
    }
  }

  /** Posts one run, or a short error in its place; gives the error, or null when the report posted. */
  private async post(report: ScheduledReport, send: Send, next: string): Promise<string | null> {
    const { platform, chat } = report.conversation;
    const heading = `Scheduled report ${String(report.id)}: ${describeRequest(report.request)}`;
    let body: { text: string; attachments: boolean } | null;
    try {
      body = this.render(report.request);
    } catch (error) {
      const reason = short(error);
      try {
        await send(
          platform,
          chat,
          withoutRoleNames(
            `${heading} failed: ${reason.replace(/\.?$/, ".")} It runs again at ${utcMinute(Date.parse(next))}.`,
          ),
          false,
        );
      } catch (sendError) {
        console.error(`Posting scheduled report ${String(report.id)}'s error failed`, sendError);
      }
      return reason;
    }
    if (body === null) return null;
    try {
      await send(platform, chat, withoutRoleNames(`${heading}\n${body.text}`), body.attachments);
      return null;
    } catch (error) {
      // The chat itself may be gone, so the failure is only recorded; list_reports shows it.
      console.error(`Posting scheduled report ${String(report.id)} failed`, error);
      return `Posting failed: ${short(error)}`;
    }
  }
}

/** The factory's role names, which posted text never shows. */
const ROLE_WORDS = /^(lead|communicator|improver)$/i;

/**
 * Text with each role name, which escalation reasons and errors can carry, said as "the factory".
 * A `MEDIA:` line is kept as is, since it is the attached file's path, and so are links and
 * owner/repo names, such as a changelog's, which only happen to contain a role's word.
 */
function withoutRoleNames(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line.startsWith("MEDIA:")
        ? line
        : line.replace(
            /(https?:\/\/\S+|[\w.-]+\/[\w.-]+)|\b(?:(the)\s+)?(lead|communicator|improver)\b/gi,
            (match, kept: string | undefined, the: string | undefined) =>
              kept !== undefined
                ? match
                : the?.startsWith("T") === true
                  ? "The factory"
                  : "the factory",
          ),
    )
    .join("\n");
}

function short(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR)}...` : text;
}
