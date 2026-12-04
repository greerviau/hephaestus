import { isRateLimited } from "./github.js";
import { trackingLine } from "../request-threads.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Database } from "../store.js";
import { z } from "zod";
import { ROLE_NAMES, type RoleName } from "../config/document.js";
import { shippedInstructions } from "../config/shipped.js";
import { MAX_TITLE_LENGTH, type ConfigStore } from "../config/store.js";
import { formatHostHealth, hostHealth, readServices, type HostHealth } from "../host-health.js";
import type { Environments } from "../t3/adapter.js";
import { ENDED_STATUSES, type ThreadEvents } from "../t3/events.js";
import { finalMessage } from "../workers/scripts.js";
import { factsSummary } from "../workers/facts.js";
import { readWorkers } from "../workers/manager.js";
import { totalRounds, type Task, type TaskStore } from "./tasks.js";
import { CHANGE_TOOLS, redactChangeArgs } from "./chat-change-tools.js";
import { CONTROL_TOOLS, Confirmations } from "./chat-control-tools.js";
import { chartData, CHART_METRICS } from "./chart.js";
import { barFigure, CHART_DIR, deliverChart, type DeliveredChart } from "./chart-image.js";
import {
  plotData,
  PLOT_AGGREGATES,
  PLOT_BUCKETS,
  PLOT_DATASET_ROWS,
  PLOT_DATASETS,
  PLOT_FIELDS,
  PLOT_FILTER_OPS,
  PLOT_MARKS,
} from "./plot.js";
import { ChatChanges, type Deploy } from "./chat-changes.js";
import type { Intake } from "./intake.js";
import { ISSUE_TOOLS, ProjectIssues, type IssueApi } from "./issue-tools.js";
import { PR_TOOLS, ProjectPulls, type PrApi } from "./pr-tools.js";
import { DEFAULT_PARK_HOURS, MAX_PARK_HOURS, type Pipeline } from "./pipeline.js";
import {
  factoryStats,
  formatFactoryStats,
  formatUsageStats,
  threadCosts,
  usageStats,
} from "./stats.js";
import { ProjectContext, type ProjectDocsSource } from "./project-context.js";
import { ProjectCode, type ProjectCodeSource } from "./project-code.js";
import { CODE_TOOLS } from "./chat-code-tools.js";
import { CHAT_TOOLS } from "./chat-context-tools.js";
import { MAX_CHAT_FILE_BYTES, readChatFile } from "./chat-files.js";
import { ChatSearch, type SearchPlatform } from "./chat-search.js";
import type { Fetch } from "../discord.js";
import { REPORT_TOOLS } from "./chat-report-tools.js";
import { ScheduledReports } from "./reports.js";
import { RESEARCH_TOOLS } from "./chat-research-tools.js";
import {
  WebResearch,
  redactCredentialsIn,
  type ResearchTransport,
  type ResearchLookup,
} from "./research.js";
import { researchSettings } from "../config/research.js";
import { SCREENER_TOOLS, Screener } from "./screener.js";
import { AUDIT_TOOLS, AuditRuns } from "./audit.js";
import { ChangeHotspots, type ChangeHistorySource } from "./hotspots.js";
import { SCRIPT_TOOLS, ScriptProposals } from "./script-proposals.js";
import { tool, type AnyTool, type ToolContext } from "./tool.js";

/** How long the health report waits for T3 to say which workers are online. */
const LINKS_WAIT_MS = 5_000;

interface FactoryMcpOptions {
  db: Database;
  tasks: TaskStore;
  intake: Intake;
  pipeline: Pipeline;
  store: ConfigStore;
  events: ThreadEvents;
  /** Publishes and deploys a config version, for changes agreed in chat. */
  deploy?: Deploy;
  /** The bearer token of each factory profile. */
  tokens: () => Partial<Record<RoleName, string>>;
  /** Where a role's chat gateway caches the files a requester sends; the only places attachments may come from. */
  attachmentRoots?: (role: RoleName) => readonly string[];
  /** Where chart PNGs are written; defaults to a folder in the system's temp folder. At most `MAX_CHARTS` stay. */
  chartDir?: string;
  now?: () => Date;
  /** Reads the host's health; defaults to the system's. Tests supply their own. */
  health?: (window: string | undefined) => HostHealth;
  /** T3's linked machines, which say whether each worker is online for the health report. */
  environments?: () => Promise<Environments>;
  /** Reads each project's README and docs from GitHub; without it, project context is unavailable. */
  projectDocs?: ProjectDocsSource;
  /** Reads and changes the issues of factory projects; without it, the issue tools fail. */
  issues?: IssueApi;
  /** Reads and comments on the pull requests of factory projects; without it, the pull request tools fail. */
  pulls?: PrApi;
  /** Reads each project's code from GitHub; without it, the code tools are unavailable. */
  projectCode?: ProjectCodeSource;
  /** Reads each project's commit history from GitHub; without it, the change hotspots are unavailable. */
  changeHistory?: ChangeHistorySource;
  /** The connected chat bot's token on a platform, for searching a chat's earlier messages. */
  chatTokens?: (platform: SearchPlatform) => string | undefined;
  /** Reaches Slack and Discord; defaults to the global fetch. Tests supply their own. */
  chatFetch?: Fetch;
  /** The largest file whose text the chat agent may read; `MAX_CHAT_FILE_BYTES` by default. */
  maxChatFileBytes?: number;
  /** The chat's scheduled reports; defaults to ones kept in `db`, which nothing posts. */
  reports?: ScheduledReports;
  /** Reaches the web for research; defaults to Node's HTTP client. Tests supply their own. */
  researchTransport?: ResearchTransport;
  /** Resolves a host's addresses for research; defaults to the system's resolver. */
  researchLookup?: ResearchLookup;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 60_000;
const DEFAULT_OPEN_FINDINGS = 20;
const MAX_OPEN_FINDINGS = 50;
// Each review's or item's text, so the whole reply stays within what one tool result carries.
const MAX_FINDINGS_TEXT = 2000;
const MAX_NOT_FIXED_ITEMS = 20;

function taskSummary(
  task: Task,
  mergedAt: string | null,
  queuePosition: number | null,
): Record<string, unknown> {
  return {
    task_id: task.id,
    repo: task.repo,
    issue: task.issueNumber,
    title: task.title,
    stage: task.stage,
    // 1 launches next.
    queue_position: queuePosition,
    // A lead's deferral ends when a task finishes; a parked task's at a time.
    deferred:
      task.deferReason === null
        ? null
        : {
            reason: task.deferReason,
            until_task_id: task.deferAfter,
            ...(task.deferUntil === null ? {} : { until: task.deferUntil }),
          },
    escalated_to: task.escalatedTo,
    reason: task.reason,
    // The PR waits for the owner's merge approval whatever the project's policy.
    hold_merge: task.holdMerge,
    waiting: task.waiting,
    pr: task.prNumber,
    // The recorded merge time; null when no merge is recorded, for example before merge times were kept.
    merged_at: mergedAt,
    head_sha: task.headSha,
    review_rounds: totalRounds(task),
    restarts: task.restarts,
    worker: task.workerEnv,
    implement_thread: task.implementThread,
    review_thread: task.reviewThread,
    updated_at: task.updatedAt,
  };
}

const timeWindow = z
  .string()
  .optional()
  .describe("a time window such as 24h, 7d, or 30d; default 7d");
const repo = z.string().describe("owner/repo of a factory project");

/** The tools for the factory's work, its stats, and its config. */
const FACTORY_TOOLS = [
  tool({
    name: "file_issue",
    description:
      "File a GitHub issue on a factory project. Hephaestus admits it and creates a task when it is filed. To hand files from the request to the engineer, such as an attached image, pass their absolute paths, as the chat gave them to you, in attachments: at most 10 files, 10 MB each, any type. Only files the requester sent in the chat can be attached, not other files on the host or URLs. Hephaestus stores each file in the project's repo and links it in the issue, and the engineer can commit it. If any file is missing, unreadable, or too large, no issue is filed and the error names the file. Set hold_merge only when the person asks that the work's PR wait for the owner's merge approval. Pass parent, the number of an issue of the same repo, to file the issue as its sub-issue; a parent that does not exist or is a pull request is refused before anything is filed.",
    shape: {
      repo,
      title: z.string().min(1),
      body: z.string(),
      attachments: z
        .array(z.string())
        .optional()
        .describe(
          "absolute paths of files the requester sent in the chat, as the chat gave them to you; at most 10 files of 10 MB each",
        ),
      hold_merge: z
        .boolean()
        .optional()
        .describe(
          "true only when the person asks that this work's PR wait for the owner to approve its merge; leave it out otherwise",
        ),
      parent: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("an issue of the same repo to file this one under as a sub-issue"),
    },
    roles: ["communicator", "lead"],
    readOnly: false,
    run: async (
      { repo, title, body, attachments, hold_merge, parent },
      { role, intake, pipeline, tasks, attachmentRoots },
    ) => {
      const issue = await intake.fileIssue(
        role,
        repo,
        title,
        body,
        attachments,
        attachmentRoots(),
        hold_merge === true,
        parent,
      );
      // A retried filing may return the issue an earlier filing without the hold created.
      const held =
        issue.taskId === null
          ? issue.holdMerge
          : hold_merge === true
            ? (await pipeline.setHoldMerge(issue.taskId, true)).holdMerge
            : tasks.get(issue.taskId).holdMerge;
      return {
        issue: issue.number,
        url: `https://github.com/${issue.repo}/issues/${String(issue.number)}`,
        state: issue.state,
        task_id: issue.taskId,
        ...(issue.linked === undefined
          ? {}
          : {
              parent,
              linked: issue.linked,
              ...(issue.linked
                ? {}
                : {
                    link_note: `The issue was filed, but GitHub did not put it under #${String(parent)} yet. Hephaestus tries again on each poll for a week; until then the parent's task is not abandoned.`,
                  }),
            }),
        // Hephaestus finds the request's thread by this line and posts the work's progress there.
        tracking: trackingLine(issue.repo, issue.number),
        hold_merge: held,
        reply: `If the request came in a chat, reply in its thread with the issue's link and the tracking line exactly as given.${
          hold_merge !== true
            ? ""
            : !held
              ? " Say that the hold was not set, because the issue has no task yet."
              : issue.taskId === null
                ? " Say that its PR will wait for the owner's merge approval once the issue is admitted."
                : " Say that its PR waits for the owner's merge approval, whatever the project's policy."
        }`,
      };
    },
  }),
  tool({
    name: "comment_issue",
    description:
      "Post a comment on an existing GitHub issue of a factory project and return the comment's URL. Use it only when a person asks in the conversation for a comment on an existing issue, and post what they asked for. It does not file an issue, create a task, or change the issue's labels or state, and it refuses a pull request's number. If the issue does not exist or the body is empty, nothing is posted and the error says why.",
    shape: {
      repo,
      issue_number: z.number().int().positive(),
      body: z.string().describe("the comment's text"),
    },
    roles: ["communicator"],
    readOnly: false,
    run: async ({ repo, issue_number, body }, { intake }) => ({
      url: await intake.commentOnIssue(repo, issue_number, body),
    }),
  }),
  tool({
    name: "start_work",
    description:
      "Restart a task escalated to you with a new brief for the engineer. The brief goes to the task's implement thread when it has one, so the engineer keeps its work. When that thread already finished the work, a brief that asks only for its result block moves the task on.",
    shape: { task_id: z.number().int(), brief: z.string().min(1) },
    roles: ["lead"],
    readOnly: false,
    run: async ({ task_id, brief }, { pipeline, summary }) =>
      summary(await pipeline.startWork(task_id, brief)),
  }),
  tool({
    name: "queue_work",
    description:
      "Put an admitted task in the work queue with a brief for the engineer, before another queued task or at the end. Queue a queued task again to move it or change its brief. Queued tasks start in queue order as slots free up.",
    shape: {
      task_id: z.number().int(),
      brief: z.string().min(1),
      before_task_id: z
        .number()
        .int()
        .optional()
        .describe("a queued task to put this one before; leave it out to queue at the end"),
    },
    roles: ["lead"],
    readOnly: false,
    run: async ({ task_id, brief, before_task_id }, { pipeline, summary }) =>
      summary(await pipeline.queue(task_id, brief, before_task_id)),
  }),
  tool({
    name: "defer_work",
    description:
      "Keep an admitted or queued task out of the queue, with the reason, until another task finishes. It comes back to you then.",
    shape: {
      task_id: z.number().int(),
      reason: z.string().min(1),
      after_task_id: z
        .number()
        .int()
        .optional()
        .describe(
          "the task whose finish brings this one back to you; leave it out to wait for any task to finish",
        ),
    },
    roles: ["lead"],
    readOnly: false,
    run: async ({ task_id, reason, after_task_id }, { pipeline, summary }) =>
      summary(await pipeline.defer(task_id, reason, after_task_id)),
  }),
  tool({
    name: "escalate",
    description:
      "Hand a task to the owner with the reason. Use it when the decision belongs to the owner.",
    shape: { task_id: z.number().int(), reason: z.string().min(1) },
    roles: ["lead"],
    readOnly: false,
    run: async ({ task_id, reason }, { pipeline, summary }) =>
      summary(await pipeline.escalateToOwner(task_id, reason)),
  }),
  tool({
    name: "park_task",
    description: `Set aside a task that waits on the owner's answer, only when the owner asks for it in the conversation. Its worker is freed and its branch and PR stay. The owner is alerted again after the hours given, ${String(DEFAULT_PARK_HOURS)} when none are, and the task waits on them again. A task that waits for a merge approval, or for a decision on a failed step, cannot be parked; relay the error as given.`,
    shape: {
      task_id: z.number().int(),
      hours: z
        .number()
        .int()
        .min(1)
        .max(MAX_PARK_HOURS)
        .optional()
        .describe(
          `hours until the owner is alerted again, 1 to ${String(MAX_PARK_HOURS)}; leave it out for ${String(DEFAULT_PARK_HOURS)}`,
        ),
      note: z.string().optional().describe("why the owner sets it aside, in their words"),
    },
    roles: ["communicator"],
    readOnly: false,
    run: async ({ task_id, hours, note }, { pipeline, summary }) =>
      summary(await pipeline.park(task_id, { hours, note })),
  }),
  tool({
    name: "unpark_task",
    description:
      "Take a parked task up again with the owner's answer, only when the owner gives it in the conversation; quote it as the answer. Work already started goes on from its branch and PR, and a task with no work started is queued again as new.",
    shape: {
      task_id: z.number().int(),
      answer: z
        .string()
        .min(1)
        .describe("the owner's answer, in their words, which the work goes on with"),
    },
    roles: ["communicator"],
    readOnly: false,
    run: async ({ task_id, answer }, { pipeline, summary }) =>
      summary(await pipeline.unpark(task_id, answer)),
  }),
  tool({
    name: "set_merge_hold",
    description:
      "Hold a task's PR for the owner's merge approval, or clear the hold so it merges under the project's policy, only when a person asks for it in the conversation. A held task never merges on its own and waits for the owner's approval on Home. Clearing the hold of a task that waits only because of it sends the task through the merge gate again. Reply with the change as given.",
    shape: {
      task_id: z.number().int(),
      hold: z
        .boolean()
        .describe(
          "true holds the task's PR for the owner's merge approval; false lets it merge under the project's policy",
        ),
    },
    roles: ["communicator"],
    readOnly: false,
    run: async ({ task_id, hold }, { tasks, pipeline, summary }) => {
      const before = tasks.get(task_id).holdMerge;
      const task = await pipeline.setHoldMerge(task_id, hold);
      const id = String(task.id);
      const change =
        before === hold
          ? `Task ${id} was already ${hold ? "held for the owner's merge approval" : "merging under the project's policy"}; nothing changed.`
          : hold
            ? `Task ${id}'s PR now waits for the owner's merge approval, whatever the project's policy.`
            : `Task ${id}'s PR merges under the project's policy again.${task.stage === "Merging" ? " It goes through the merge gate on the next pass." : ""}`;
      return { ...summary(task), changed: before !== hold, change };
    },
  }),
  tool({
    name: "get_status",
    description:
      "One task's stage, PR, and threads, or with no task_id a summary of every factory project and of each worker's machine: its OS, CPU architecture, toolchains, and the owner's labels. paused says whether the whole factory is paused, paused_projects names the projects paused on their own, and each project's paused says whether its tasks are held by either pause.",
    shape: { task_id: z.number().int().optional() },
    roles: ["communicator", "lead", "improver"],
    readOnly: true,
    run: ({ task_id }, { db, tasks, intake, pipeline, store, summary }) => {
      if (task_id !== undefined) {
        return { ...summary(tasks.get(task_id)), events: tasks.events(task_id).slice(-20) };
      }
      const config = store.deployed()?.document;
      const paused = pipeline.paused();
      const pausedProjects = pipeline.pausedProjects();
      const projects = Object.keys(config?.projects ?? {}).map((repo) => ({
        repo,
        paused: paused || pausedProjects.includes(repo),
        open_factory_issues_awaiting_work: intake.awaitingWork(repo),
        held_issues: intake.issues(["awaiting-owner"]).filter((issue) => issue.repo === repo)
          .length,
        tasks_by_stage: Object.fromEntries(
          [
            ...new Set(
              tasks
                .list()
                .filter((task) => task.repo === repo)
                .map((task) => task.stage),
            ),
          ].map((stage) => [
            stage,
            tasks.list([stage]).filter((task) => task.repo === repo).length,
          ]),
        ),
      }));
      const workers = readWorkers(db)
        .filter((worker) => worker.enabled)
        .map((worker) =>
          factsSummary(worker.environmentId, worker.label, worker.facts, worker.ownerLabels),
        );
      return { paused, paused_projects: pausedProjects, projects, workers };
    },
  }),
  tool({
    name: "list_tasks",
    description: "Tasks, newest first, optionally in one stage.",
    shape: { stage: z.string().optional() },
    roles: ["communicator", "lead", "improver"],
    readOnly: true,
    run: ({ stage }, { tasks, positions, summary }) => {
      const queue = positions();
      return tasks
        .list(stage === undefined ? undefined : [stage as Task["stage"]])
        .slice(0, 100)
        .map((task) => summary(task, queue));
    },
  }),
  tool({
    name: "list_threads",
    description:
      "Factory threads (implement and review) started in a window, oldest first, with their title, task, status, config version, minutes spent working (summed over the thread's runs, without the time it sat ended or waiting between them), tokens, and cost; the medians of each kind; and each task's threads, minutes, tokens, and cost summed over the window. A value is null when it was not recorded; T3 reports no token counts or cost, so those are null unless something else recorded them.",
    shape: {
      since: z
        .string()
        .describe("ISO 8601 date, or date and time with Z or an offset, the window starts at"),
      until: z
        .string()
        .optional()
        .describe(
          "ISO 8601 date, or date and time with Z or an offset, the window ends at; now when left out",
        ),
    },
    roles: ["improver"],
    readOnly: true,
    run: ({ since, until }, { db, now }) => {
      const at = now();
      return threadCosts(db, { since, until: until ?? at.toISOString() }, at);
    },
  }),
  tool({
    name: "list_open_findings",
    description:
      'Recent review findings that did not block a merge, and the "Found, not fixed" items engineers listed in their PR bodies, newest first, with the task each belongs to. Each list gives its first 20 items and counts the rest in more_items.',
    shape: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_OPEN_FINDINGS)
        .optional()
        .describe(
          `how many of each to return, at most ${String(MAX_OPEN_FINDINGS)}; ${String(DEFAULT_OPEN_FINDINGS)} when left out`,
        ),
    },
    roles: ["lead", "improver"],
    readOnly: true,
    run: ({ limit }, { tasks }) => {
      const notes = tasks.recentOpenNotes(limit ?? DEFAULT_OPEN_FINDINGS);
      return {
        advisory_findings: notes.advisory.map((note) => ({
          task_id: note.taskId,
          repo: note.repo,
          title: note.title,
          head_sha: note.headSha,
          findings: note.findings.slice(0, MAX_FINDINGS_TEXT),
          at: note.at,
        })),
        found_not_fixed: notes.notFixed.map((note) => ({
          task_id: note.taskId,
          repo: note.repo,
          title: note.title,
          head_sha: note.headSha,
          items: note.items
            .slice(0, MAX_NOT_FIXED_ITEMS)
            .map((item) => item.slice(0, MAX_FINDINGS_TEXT)),
          more_items: Math.max(0, note.items.length - MAX_NOT_FIXED_ITEMS),
          at: note.at,
        })),
      };
    },
  }),
  tool({
    name: "read_thread",
    description: "A factory thread's final message and its activity, as Hephaestus recorded it.",
    shape: {
      environment_id: z
        .string()
        .optional()
        .describe(
          "the thread's environment, which get_status and list_tasks give as a task's worker; needed only when two environments have a thread with this id",
        ),
      thread_id: z
        .string()
        .describe("the thread's id, as get_status, list_tasks, or list_threads give it"),
    },
    roles: ["communicator", "lead", "improver"],
    readOnly: true,
    run: ({ environment_id, thread_id }, { events }) => {
      const found = events
        .withId(thread_id)
        .filter(
          (thread) =>
            thread.kind !== "setup" &&
            (environment_id === undefined || thread.environmentId === environment_id),
        );
      const thread = found[0];
      if (thread === undefined) throw new Error("There is no such factory thread.");
      if (found.length > 1) {
        const environments = found.map((each) => each.environmentId).join(", ");
        throw new Error(
          `Threads in more than one environment have this id. Give environment_id, one of: ${environments}.`,
        );
      }
      const items = events.items(thread.environmentId, thread_id);
      let budget = MAX_TEXT;
      const activity = items.map((item) => {
        const part = item.text.slice(0, Math.max(0, Math.min(4000, budget)));
        budget -= part.length;
        return { type: item.type, status: item.status, text: part };
      });
      return {
        title: thread.title,
        kind: thread.kind,
        task_id: thread.taskId,
        status: thread.status,
        ended: ENDED_STATUSES.has(thread.status),
        final_message: finalMessage(items) ?? null,
        activity,
      };
    },
  }),
  // The stats tools only read. Each returns the numbers and a `report` of bullet lines to relay.
  tool({
    name: "get_factory_stats",
    description:
      "Read-only factory stats: tasks by stage, throughput, cycle time, review rounds, escalations with their reasons, and issues waiting for the owner, for a time window and optionally one project. The report field is ready to relay in a chat.",
    shape: {
      window: timeWindow,
      repo: z.string().optional().describe("owner/repo to limit the stats to one project"),
    },
    roles: ["communicator"],
    readOnly: true,
    run: ({ window, repo }, { db, now }) => {
      const stats = factoryStats(db, { window, repo, now: now() });
      return { ...stats, report: formatFactoryStats(stats) };
    },
  }),
  tool({
    name: "get_usage_stats",
    description:
      "Read-only token usage and cost of the engineer and reviewer threads, by role, model, and task, for a time window and optionally one project. Only recorded usage is counted; the report says when nothing was recorded.",
    shape: {
      window: timeWindow,
      repo: z.string().optional().describe("owner/repo to limit the stats to one project"),
    },
    roles: ["communicator"],
    readOnly: true,
    run: ({ window, repo }, { db, now }) => {
      const stats = usageStats(db, { window, repo, now: now() });
      return { ...stats, report: formatUsageStats(stats) };
    },
  }),
  tool({
    name: "get_factory_chart",
    description:
      "Draw a chart of recorded factory data as a PNG: merges_per_day, tasks_by_stage, or review_rounds, for a time window and optionally one project. Returns the PNG's path and a caption; attach the PNG to the reply with the MEDIA line in the report. When nothing is recorded in the window it returns no_data and no image.",
    shape: {
      metric: z
        .enum(CHART_METRICS)
        .describe(
          "merges_per_day, tasks_by_stage (tasks that entered each stage in the window), or review_rounds (per completed task)",
        ),
      window: timeWindow,
      repo: z.string().optional().describe("owner/repo to limit the chart to one project"),
    },
    roles: ["communicator"],
    readOnly: true,
    run: ({ metric, window, repo }, { db, now, chartDir }) => {
      const chart = chartData(db, { metric, window, repo, now: now() });
      if (chart.kind === "no-data") {
        return {
          no_data: true,
          report: `${chart.message} There is nothing to chart, so do not attach an image: tell the person this.`,
        };
      }
      const { path, report } = deliverChart(chartDir, metric, barFigure(chart));
      return { path, title: chart.title, caption: chart.caption, bars: chart.bars, report };
    },
  }),
  tool({
    name: "plot_factory_data",
    description:
      "Draw any chart of recorded factory data as a PNG, described as data, not code: pick a dataset of recorded rows (tasks, merges, threads, or stage_changes), an x field, and optionally a y field with an aggregate, time buckets or numeric bins for x, a series field, filters, and a bar, line, or point mark. That covers trends (merges by hour), histograms (cycle time in bins), comparisons (cost by project), and scatter plots (cost against cycle time). The rows are the records the stats and task tools read. Returns the PNG's path and a caption; attach the PNG to the reply with the MEDIA line in the report. When nothing is recorded in the window it returns no_data and no image; when the chart cannot be drawn it returns an error and no image.",
    shape: {
      dataset: z.enum(PLOT_DATASETS).describe(
        `the recorded rows to plot. ${PLOT_DATASETS.map(
          (dataset) =>
            `${dataset}: one row is ${PLOT_DATASET_ROWS[dataset]}; fields ${Object.entries(
              PLOT_FIELDS[dataset],
            )
              .map(([field, kind]) => `${field} (${kind})`)
              .join(", ")}`,
        ).join(". ")}`,
      ),
      x: z.string().describe("the field on the x axis"),
      y: z
        .string()
        .optional()
        .describe("a number field to aggregate or plot; leave it out to count rows"),
      aggregate: z
        .enum(PLOT_AGGREGATES)
        .optional()
        .describe(
          "how rows that share an x value combine: count (the default without y), sum (the default with y), mean, median, min, max, or none to plot each row as a point (a scatter, such as cost_usd against cycle_time_hours)",
        ),
      x_bucket: z
        .enum(PLOT_BUCKETS)
        .optional()
        .describe("for a time x field: group rows by UTC hour, day, week, or month"),
      x_bins: z
        .number()
        .int()
        .min(2)
        .max(50)
        .optional()
        .describe("for a number x field: group rows into this many equal bins, for a histogram"),
      series: z
        .string()
        .optional()
        .describe(
          "a category field to split into series, one color each, such as project or model",
        ),
      filters: z
        .array(
          z.object({
            field: z.string(),
            op: z.enum(PLOT_FILTER_OPS),
            value: z.union([z.string(), z.number()]),
          }),
        )
        .max(10)
        .optional()
        .describe("keep only rows that match every filter"),
      mark: z.enum(PLOT_MARKS).optional().describe("bar (the default), line, or point"),
      title: z
        .string()
        .max(80)
        .optional()
        .describe("a title; leave it out for one made from the spec"),
      window: timeWindow,
      repo: z.string().optional().describe("owner/repo to limit the plot to one project"),
    },
    roles: ["communicator"],
    readOnly: true,
    run: (spec, { db, now, chartDir }) => {
      const plot = plotData(db, { ...spec, now: now() });
      if (plot.kind === "no-data") {
        return {
          no_data: true,
          report: `${plot.message} There is nothing to plot, so do not attach an image: tell the person this.`,
        };
      }
      const { figure } = plot;
      let delivered: DeliveredChart;
      try {
        delivered = deliverChart(chartDir, `plot-${spec.dataset}`, figure);
      } catch (error) {
        throw new Error(
          `The chart could not be drawn, so there is no image: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      return {
        path: delivered.path,
        title: figure.title,
        caption: figure.caption,
        rows: plot.rows,
        x: figure.x,
        series: figure.series,
        report: delivered.report,
      };
    },
  }),
  tool({
    name: "get_host_health",
    description:
      "Read-only host health: CPU, memory, disk, uptime, the state of Hephaestus's services and workers, each worker's last reported load average, memory, and disk use, and recent errors.",
    shape: {
      window: z
        .string()
        .optional()
        .describe("how far back to look for recent errors, such as 24h or 7d; default 24h"),
    },
    roles: ["communicator"],
    readOnly: true,
    run: async ({ window }, { hostHealth }) => {
      const health = await hostHealth(window);
      return { ...health, report: formatHostHealth(health) };
    },
  }),
  tool({
    name: "get_project_context",
    description:
      "Read-only context about the factory's projects: each project's README, which says what the project is, its main parts, and its terms, and the list of its docs, read from the project's default branch. Leave repo out for every project; pass repo and a path from its docs list as doc to read that doc. It reads only, and cannot change a repo or run its code.",
    shape: {
      repo: z
        .string()
        .optional()
        .describe("owner/repo of one factory project; leave it out for every project"),
      doc: z
        .string()
        .optional()
        .describe(
          "a path from the project's docs list, such as docs/architecture.md, to read that doc",
        ),
    },
    roles: ["communicator", "lead", "screener", "auditor"],
    readOnly: true,
    run: async ({ repo, doc }, { projectContext }) => {
      if (projectContext === undefined) throw new Error("Project context is not available.");
      if (doc !== undefined) {
        if (repo === undefined) throw new Error("Pass repo with doc.");
        return projectContext.doc(repo, doc);
      }
      return { projects: await projectContext.summaries(repo) };
    },
  }),
  tool({
    name: "get_config",
    description:
      "The deployed config version, which a proposal edits, and each role's shipped instructions, which no proposal can change. A role's persona adds to its shipped instructions.",
    shape: {},
    roles: ["improver"],
    readOnly: true,
    run: (_args, { store }) => {
      const deployed = store.deployed();
      if (deployed === undefined) throw new Error("No config version is deployed.");
      return {
        version: deployed.id,
        config: deployed.document,
        shipped_instructions: Object.fromEntries(
          ROLE_NAMES.map((role) => [role, shippedInstructions(role)]),
        ),
      };
    },
  }),
  tool({
    name: "propose_version",
    description:
      "Propose a new config version: the whole config, edited, with the factory threads that motivated the change. Nothing changes until the owner approves it.",
    shape: {
      title: z
        .string()
        .trim()
        .min(1)
        .max(MAX_TITLE_LENGTH)
        .describe(
          `a short name for the change, at most ${String(MAX_TITLE_LENGTH)} characters, such as "Name the files in each brief"`,
        ),
      message: z
        .string()
        .min(1)
        .describe("what the change does and why: the problem and the threads that show it"),
      config: z
        .record(z.string(), z.unknown())
        .describe("the whole config, as get_config returns it, edited"),
      evidence: z
        .array(
          z.object({
            environment_id: z.string(),
            thread_id: z.string(),
            note: z.string().optional(),
          }),
        )
        .min(1),
    },
    roles: ["improver"],
    readOnly: false,
    run: ({ title, message, config, evidence }, { db, events, store }) => {
      for (const item of evidence) {
        const thread = events.thread(item.environment_id, item.thread_id);
        if (thread === undefined || thread.kind === "setup") {
          throw new Error(`Evidence ${item.thread_id} is not a factory thread.`);
        }
      }
      const deployed = store.deployed();
      if (deployed === undefined) throw new Error("No config version is deployed.");
      const unloaded = unloadedNewSkills(config, deployed.document);
      if (unloaded.length > 0) {
        throw new Error(
          `The proposal adds ${unloaded.length === 1 ? "skill" : "skills"} ${unloaded.join(", ")} but nothing loads ${unloaded.length === 1 ? "it" : "them"}. Load each new skill in the same proposal: add it to factory.threadSkills for every coding thread, to projects.<repo>.skills for the coding threads of one project, or to roles.<role>.skills for a role, and say in the message which loads it.`,
        );
      }
      const version = store.createVersion({
        document: config as never,
        author: "improver",
        title,
        message,
        parentId: deployed.id,
      });
      const insert = db.prepare(
        "INSERT INTO version_evidence (version_id, environment_id, thread_id, note) VALUES (?, ?, ?, ?)",
      );
      for (const item of evidence)
        insert.run(version.id, item.environment_id, item.thread_id, item.note ?? "");
      return {
        version: version.id,
        title: version.title,
        state: version.state,
        changes: store.diff(version.id).length,
      };
    },
  }),
];

/** Every tool the server has, in the order it offers them. */
export const TOOLS = [
  ...FACTORY_TOOLS,
  ...CHANGE_TOOLS,
  ...ISSUE_TOOLS,
  ...PR_TOOLS,
  ...CONTROL_TOOLS,
  ...CODE_TOOLS,
  ...CHAT_TOOLS,
  ...REPORT_TOOLS,
  ...RESEARCH_TOOLS,
  ...SCREENER_TOOLS,
  ...AUDIT_TOOLS,
  ...SCRIPT_TOOLS,
];

type Tool = (typeof TOOLS)[number]["name"];

const TOOL_BY_NAME = new Map<string, AnyTool>(TOOLS.map((each) => [each.name, each]));

function toolsOf(role: RoleName): readonly Tool[] {
  return TOOLS.filter((each) => each.roles.includes(role)).map((each) => each.name);
}

/** The tools each role may call, from each tool's roles. Factory threads never call this server. */
export const ROLE_TOOLS: Record<RoleName, readonly Tool[]> = {
  communicator: toolsOf("communicator"),
  lead: toolsOf("lead"),
  improver: toolsOf("improver"),
  screener: toolsOf("screener"),
  auditor: toolsOf("auditor"),
};

/** The tools a role changes things with: its tools that do more than read. */
export function changeTools(role: RoleName): readonly Tool[] {
  return ROLE_TOOLS[role].filter((name) => TOOL_BY_NAME.get(name)?.readOnly === false);
}

/**
 * Identifies the tools each role is offered and their arguments. Hermes lists a server's tools
 * once, when its gateway starts, and a stateless server cannot tell it the list changed, so a
 * sync restarts the gateway when this differs from the one it last started with.
 */
export function roleToolsDigest(tools: Record<RoleName, readonly Tool[]> = ROLE_TOOLS): string {
  const surface = ROLE_NAMES.map((role) => [
    role,
    [...tools[role]]
      .sort()
      .map((name) => [name, Object.keys(TOOL_BY_NAME.get(name)?.shape ?? {}).sort()]),
  ]);
  return createHash("sha256").update(JSON.stringify(surface)).digest("hex");
}

function text(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The MCP server the factory profiles use to act through Hephaestus, so the
 * caps, the record, and the gates apply to everything they do. Each profile
 * has its own bearer token, which names the caller, and every call is
 * recorded with that role.
 */
export class FactoryMcp {
  private readonly now: () => Date;
  private readonly changes: ChatChanges;
  private readonly projectContext: ProjectContext | undefined;
  private readonly issues: ProjectIssues;
  private readonly pulls: ProjectPulls;
  private readonly confirmations: Confirmations;
  private readonly projectCode: ProjectCode | undefined;
  private readonly hotspots: ChangeHotspots | undefined;
  private readonly chatSearch: ChatSearch;
  private readonly reports: ScheduledReports;
  private readonly research: WebResearch;
  private readonly screener: Screener;
  private readonly audits: AuditRuns;
  private readonly scripts: ScriptProposals;

  /** Whether T3 reaches each linked machine, or undefined when T3 is not given or does not answer in time. */
  private async workerLinks(): Promise<Map<string, boolean> | undefined> {
    const source = this.options.environments;
    if (source === undefined) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
      }, LINKS_WAIT_MS);
    });
    try {
      const found = await Promise.race([source(), late]);
      return found === undefined
        ? undefined
        : new Map(found.environments.map((each) => [each.environmentId, each.reachable]));
    } catch (error) {
      console.error("Reading T3's linked machines for host health failed", error);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  constructor(private readonly options: FactoryMcpOptions) {
    this.now = options.now ?? (() => new Date());
    this.screener = new Screener({
      db: options.db,
      tasks: options.tasks,
      intake: options.intake,
      now: this.now,
    });
    this.audits = new AuditRuns({ db: options.db, now: this.now });
    this.scripts = new ScriptProposals({ ...options, now: this.now });
    this.changes = new ChatChanges({ ...options, now: this.now });
    this.issues = new ProjectIssues(
      options.issues,
      () => options.store.deployed()?.document.projects,
    );
    this.pulls = new ProjectPulls(
      options.pulls,
      () => options.store.deployed()?.document.projects,
      (repo, number, headSha) => {
        // A task's revert PR is reviewed under the task too.
        const task = options.tasks
          .list()
          .find(
            (each) =>
              each.repo.toLowerCase() === repo.toLowerCase() &&
              (each.prNumber === number || each.revertPr === number),
          );
        if (task === undefined) return undefined;
        return {
          task: task.id,
          stage: task.stage,
          approvedAtHead: options.tasks.approvedAt(task.id, headSha),
        };
      },
    );
    this.confirmations = new Confirmations(this.now);
    this.reports =
      options.reports ??
      new ScheduledReports({ db: options.db, now: this.now, chartDir: options.chartDir });
    const projects = (): string[] => Object.keys(options.store.deployed()?.document.projects ?? {});
    // One reader for the server's life, so its short cache outlives each stateless request.
    this.projectContext =
      options.projectDocs === undefined
        ? undefined
        : new ProjectContext(options.projectDocs, projects, () => this.now().getTime());
    this.projectCode =
      options.projectCode === undefined
        ? undefined
        : new ProjectCode(options.projectCode, projects);
    this.hotspots =
      options.changeHistory === undefined
        ? undefined
        : new ChangeHotspots(options.changeHistory, this.now);
    const deployedConfig = () => options.store.deployed()?.document;
    this.research = new WebResearch({
      db: options.db,
      settings: () => researchSettings(deployedConfig()?.factory.research),
      privateText: () => ({
        repos: Object.keys(deployedConfig()?.projects ?? {}),
        // Issues held for the owner have no task, and pending filings have no issue yet.
        issues: options.db
          .prepare(
            `SELECT text FROM (
                 SELECT title AS text FROM tasks UNION ALL SELECT issue_title FROM tasks
                 UNION ALL SELECT issue_body FROM tasks UNION ALL SELECT github_title FROM tasks
                 UNION ALL SELECT github_body FROM tasks UNION ALL SELECT title FROM issues
                 UNION ALL SELECT title FROM pending_issues UNION ALL SELECT body FROM pending_issues
               ) WHERE text IS NOT NULL`,
          )
          .all()
          .map((row) => (row as { text: string }).text),
      }),
      now: this.now,
      ...(options.researchTransport === undefined ? {} : { transport: options.researchTransport }),
      ...(options.researchLookup === undefined ? {} : { lookup: options.researchLookup }),
    });
    this.chatSearch = new ChatSearch({
      token: (platform) => options.chatTokens?.(platform),
      ...(options.chatFetch === undefined ? {} : { fetcher: options.chatFetch }),
    });
  }

  /** The role a request's bearer token belongs to, or undefined. */
  roleFor(request: IncomingMessage): RoleName | undefined {
    const header = request.headers.authorization ?? "";
    const token = /^Bearer (.+)$/.exec(header)?.[1];
    if (token === undefined) return undefined;
    const tokens: Partial<Record<string, string>> = this.options.tokens();
    for (const [role, expected] of Object.entries(tokens)) {
      if (typeof expected === "string" && sameToken(token, expected)) return role as RoleName;
    }
    return undefined;
  }

  listen(port: number, host = "127.0.0.1"): Server {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        console.error("The factory MCP server failed a request", error);
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "internal error" }));
        }
      });
    });
    server.listen(port, host);
    return server;
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (new URL(request.url ?? "/", "http://localhost").pathname !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    const role = this.roleFor(request);
    if (role === undefined) {
      response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
      response.end(JSON.stringify({ error: "a factory profile token is required" }));
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "the body is not JSON" }));
      return;
    }
    // The Hermes board task a lead run is on, which the plugin adds to each call it makes.
    const kanbanTasks = new Map<string | number, string>();
    // A call the SDK refuses before any handler runs, such as a tool this role lacks, is recorded here.
    for (const message of Array.isArray(body) ? (body as unknown[]) : [body]) {
      const call = message as {
        id?: unknown;
        method?: unknown;
        params?: { name?: unknown; arguments?: unknown };
      };
      if (call.method !== "tools/call") continue;
      const kanbanTask = (call.params?.arguments as { kanban_task?: unknown } | undefined)
        ?.kanban_task;
      if (
        typeof kanbanTask === "string" &&
        (typeof call.id === "string" || typeof call.id === "number")
      ) {
        kanbanTasks.set(call.id, kanbanTask);
      }
      if (role === "screener") this.screener.charge();
      if (role === "auditor") this.audits.charge();
      const name = typeof call.params?.name === "string" ? call.params.name : "";
      if (!(ROLE_TOOLS[role] as readonly string[]).includes(name)) {
        this.record(role, name, call.params?.arguments ?? {}, false, {
          error: `${role} may not call ${name}`,
        });
        continue;
      }
      // The SDK refuses arguments that do not fit the tool's schema before the handler runs.
      const shape = TOOL_BY_NAME.get(name)?.shape ?? {};
      // Omitted arguments mean none; an explicit null is refused by the SDK and recorded here.
      const given =
        call.params === undefined || !("arguments" in call.params) ? {} : call.params.arguments;
      const parsed = z.object(shape).safeParse(given);
      if (!parsed.success) {
        this.record(role, name, call.params?.arguments ?? {}, false, {
          error: `invalid arguments: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        });
      }
    }
    // Stateless: a server and transport per request, so no session state outlives a call.
    const server = this.server(role, kanbanTasks);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  private record(role: RoleName, tool: string, args: unknown, ok: boolean, result: unknown): void {
    // A research URL may carry a user name and password, which the log must never keep.
    // Strings are redacted before JSON escapes them, so a quote in a password cannot split it.
    const clean = RESEARCH_TOOLS.some((each) => each.name === tool)
      ? redactCredentialsIn
      : (value: unknown) => value;
    this.options.db
      .prepare(
        "INSERT INTO mcp_calls (role, tool, arguments, ok, result, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        role,
        tool,
        JSON.stringify(clean(redactChangeArgs(tool, args))).slice(0, MAX_TEXT),
        ok ? 1 : 0,
        JSON.stringify(clean(result)).slice(0, MAX_TEXT),
        this.now().toISOString(),
      );
  }

  /** The threads an improver proposal cites as its reason, for the proposal page. */
  evidence(versionId: number): { environmentId: string; threadId: string; note: string }[] {
    return this.options.db
      .prepare(
        "SELECT environment_id AS environmentId, thread_id AS threadId, note FROM version_evidence WHERE version_id = ? ORDER BY rowid",
      )
      .all(versionId) as { environmentId: string; threadId: string; note: string }[];
  }

  /** Recent calls, newest first, for the Activity page. */
  /**
   * The newest tool calls. `role` keeps one role's calls. `repo` keeps the
   * calls about one project: those whose arguments name it as `repo`, or name
   * one of its tasks as `task_id`. `text` keeps the calls whose role, tool, or
   * raw arguments contain it, ignoring ASCII case.
   */
  calls(
    limit = 200,
    only: { role?: string; repo?: string; text?: string } = {},
  ): {
    id: number;
    role: string;
    tool: string;
    arguments: string;
    ok: boolean;
    result: string;
    at: string;
  }[] {
    return (
      this.options.db
        .prepare(
          `SELECT * FROM mcp_calls
           WHERE (@role IS NULL OR role = @role)
             AND (@repo IS NULL OR CASE
               WHEN NOT json_valid(arguments) THEN 0
               WHEN json_type(arguments, '$.repo') = 'text'
                 THEN json_extract(arguments, '$.repo') = @repo
               WHEN json_type(arguments, '$.task_id') IN ('integer', 'real')
                 THEN json_extract(arguments, '$.task_id') IN (SELECT id FROM tasks WHERE repo = @repo)
               ELSE 0 END)
             AND (@text IS NULL OR instr(lower(role || char(10) || tool || char(10) || arguments), lower(@text)) > 0)
           ORDER BY id DESC LIMIT @limit`,
        )
        .all({
          limit,
          role: only.role ?? null,
          repo: only.repo ?? null,
          text: only.text ?? null,
        }) as {
        id: number;
        role: string;
        tool: string;
        arguments: string;
        ok: number;
        result: string;
        at: string;
      }[]
    ).map((row) => ({ ...row, ok: row.ok === 1 }));
  }

  private server(role: RoleName, kanbanTasks: ReadonlyMap<string | number, string>): McpServer {
    const server = new McpServer({ name: "hephaestus", version: "1.0.0" });
    const context = this.context(role);
    for (const each of TOOLS as readonly AnyTool[]) {
      if (!each.roles.includes(role)) continue;
      const handler = async (
        args: Record<string, unknown>,
        extra: { requestId: string | number },
      ): Promise<ReturnType<typeof text> & { isError?: boolean }> => {
        // The tool's schema drops the board task, so the record gets it back from the request.
        const kanbanTask = kanbanTasks.get(extra.requestId);
        const recorded = kanbanTask === undefined ? args : { ...args, kanban_task: kanbanTask };
        try {
          // The screener and the auditor are answered only within their open run; see their scope.
          const scoped =
            role === "screener"
              ? this.screener.scope(args)
              : role === "auditor"
                ? this.audits.scope(args, each.name)
                : args;
          const result = await each.run(scoped, context);
          this.record(role, each.name, recorded, true, result);
          return text(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (role === "screener" && isRateLimited(error)) this.screener.markRateLimited();
          this.record(role, each.name, recorded, false, { error: message });
          return { ...text({ error: message }), isError: true };
        }
      };
      const description =
        typeof each.description === "string" ? each.description : each.description(context);
      server.registerTool(each.name, { description, inputSchema: each.shape }, handler);
    }
    return server;
  }

  /** What the tools act through for one request of `role`. */
  private context(role: RoleName): ToolContext {
    const { db, tasks, intake, pipeline, store, events } = this.options;
    const positions = (): Map<number, number> =>
      new Map(tasks.queue().map((queued, index) => [queued.id, index + 1]));
    const maxFileBytes = this.options.maxChatFileBytes ?? MAX_CHAT_FILE_BYTES;
    return {
      role,
      db,
      tasks,
      intake,
      pipeline,
      store,
      events,
      now: this.now,
      positions,
      summary: (task, queue = positions()) =>
        taskSummary(task, tasks.mergedAt(task.repo, task.prNumber), queue.get(task.id) ?? null),
      attachmentRoots: () => this.options.attachmentRoots?.(role),
      chartDir: this.options.chartDir ?? CHART_DIR,
      hostHealth: async (window) =>
        this.options.health?.(window) ??
        hostHealth(db, {
          path: homedir(),
          window,
          now: this.now(),
          services: await readServices(),
          links: await this.workerLinks(),
        }),
      projectContext: this.projectContext,
      projectCode: this.projectCode,
      hotspots: this.hotspots,
      changes: this.changes,
      issues: this.issues,
      pulls: this.pulls,
      confirmations: this.confirmations,
      chat: {
        readFile: (path) =>
          readChatFile(path, this.options.attachmentRoots?.(role) ?? [], maxFileBytes),
        search: (platform, chat, query) => this.chatSearch.search(platform, chat, query),
        maxFileBytes,
      },
      reports: this.reports,
      research: this.research,
      screener: this.screener,
      audits: this.audits,
      scripts: this.scripts,
    };
  }
}

/**
 * Skills a proposal adds that nothing in it loads. Only skills new to the proposal count, since the
 * owner may leave an existing skill unloaded on purpose.
 */
function unloadedNewSkills(proposed: unknown, deployed: unknown): string[] {
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const config = record(proposed);
  const existing = record(record(deployed).skills);
  const loaded = new Set([
    ...names(record(config.factory).threadSkills),
    ...Object.values(record(config.roles)).flatMap((role) => names(record(role).skills)),
    ...Object.values(record(config.projects)).flatMap((project) => names(record(project).skills)),
  ]);
  return Object.keys(record(config.skills)).filter(
    (name) => !Object.hasOwn(existing, name) && !loaded.has(name),
  );
}
