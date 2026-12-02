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
import {
  CHANGE_SHAPES,
  CHANGE_TOOLS,
  redactChangeArgs,
  registerChangeTools,
  type ChangeRegister,
  type ChangeTool,
} from "./chat-change-tools.js";
import {
  CONTROL_SHAPES,
  CONTROL_TOOLS,
  Confirmations,
  registerControlTools,
  type ControlRegister,
  type ControlTool,
} from "./chat-control-tools.js";
import { chartData, CHART_METRICS } from "./chart.js";
import { CHART_DIR, renderChart, renderPlot, writeChart } from "./chart-image.js";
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
import {
  ISSUE_SHAPES,
  ISSUE_TOOLS,
  ProjectIssues,
  registerIssueTools,
  type IssueApi,
  type IssueRegister,
  type IssueTool,
} from "./issue-tools.js";
import {
  PR_SHAPES,
  PR_TOOLS,
  ProjectPulls,
  registerPrTools,
  type PrApi,
  type PrRegister,
  type PrTool,
} from "./pr-tools.js";
import { DEFAULT_PARK_HOURS, MAX_PARK_HOURS, type Pipeline } from "./pipeline.js";
import { factoryStats, formatFactoryStats, formatUsageStats, usageStats } from "./stats.js";
import { ProjectContext, type ProjectDocsSource } from "./project-context.js";
import { ProjectCode, type ProjectCodeSource } from "./project-code.js";
import {
  CODE_SHAPES,
  CODE_TOOLS,
  registerCodeTools,
  type CodeRegister,
  type CodeTool,
} from "./chat-code-tools.js";
import {
  CHAT_SHAPES,
  CHAT_TOOLS,
  registerChatTools,
  type ChatRegister,
  type ChatTool,
} from "./chat-context-tools.js";
import { MAX_CHAT_FILE_BYTES, readChatFile } from "./chat-files.js";
import { ChatSearch, type SearchPlatform } from "./chat-search.js";
import type { Fetch } from "../discord.js";
import {
  REPORT_SHAPES,
  REPORT_TOOLS,
  registerReportTools,
  type ReportRegister,
  type ReportTool,
} from "./chat-report-tools.js";
import { ScheduledReports } from "./reports.js";
import {
  RESEARCH_SHAPES,
  RESEARCH_TOOLS,
  registerResearchTools,
  type ResearchRegister,
  type ResearchTool,
} from "./chat-research-tools.js";
import {
  WebResearch,
  redactCredentialsIn,
  type ResearchTransport,
  type ResearchLookup,
} from "./research.js";
import { researchSettings } from "../config/research.js";
import { SCREENER_SHAPES, Screener, type ScreenerTool } from "./screener.js";

/** How long the health report waits for T3 to say which workers are online. */
const LINKS_WAIT_MS = 5_000;

export interface FactoryMcpOptions {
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

type Tool =
  | "file_issue"
  | "comment_issue"
  | "queue_work"
  | "defer_work"
  | "start_work"
  | "get_status"
  | "escalate"
  | "park_task"
  | "unpark_task"
  | "set_merge_hold"
  | "propose_version"
  | "list_tasks"
  | "list_threads"
  | "read_thread"
  | "get_config"
  | ChangeTool
  | IssueTool
  | PrTool
  | ControlTool
  | "get_factory_stats"
  | "get_usage_stats"
  | "get_factory_chart"
  | "plot_factory_data"
  | "get_host_health"
  | "get_project_context"
  | CodeTool
  | ChatTool
  | ReportTool
  | ResearchTool
  | ScreenerTool;

/** Each tool's argument schema, shared by its handler and the check at the request boundary. */
const TOOL_SHAPES = {
  ...CHANGE_SHAPES,
  ...ISSUE_SHAPES,
  ...PR_SHAPES,
  ...CONTROL_SHAPES,
  ...CODE_SHAPES,
  ...CHAT_SHAPES,
  ...REPORT_SHAPES,
  ...RESEARCH_SHAPES,
  ...SCREENER_SHAPES,
  file_issue: {
    repo: z.string().describe("owner/repo of a factory project"),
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
  comment_issue: {
    repo: z.string().describe("owner/repo of a factory project"),
    issue_number: z.number().int().positive(),
    body: z.string().describe("the comment's text"),
  },
  queue_work: {
    task_id: z.number().int(),
    brief: z.string().min(1),
    before_task_id: z
      .number()
      .int()
      .optional()
      .describe("a queued task to put this one before; leave it out to queue at the end"),
  },
  defer_work: {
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
  start_work: { task_id: z.number().int(), brief: z.string().min(1) },
  escalate: { task_id: z.number().int(), reason: z.string().min(1) },
  park_task: {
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
  unpark_task: {
    task_id: z.number().int(),
    answer: z
      .string()
      .min(1)
      .describe("the owner's answer, in their words, which the work goes on with"),
  },
  set_merge_hold: {
    task_id: z.number().int(),
    hold: z
      .boolean()
      .describe(
        "true holds the task's PR for the owner's merge approval; false lets it merge under the project's policy",
      ),
  },
  get_status: { task_id: z.number().int().optional() },
  list_tasks: { stage: z.string().optional() },
  list_threads: { since: z.string().describe("ISO 8601 time") },
  read_thread: {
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
  get_config: {},
  get_factory_stats: {
    window: z.string().optional().describe("a time window such as 24h, 7d, or 30d; default 7d"),
    repo: z.string().optional().describe("owner/repo to limit the stats to one project"),
  },
  get_usage_stats: {
    window: z.string().optional().describe("a time window such as 24h, 7d, or 30d; default 7d"),
    repo: z.string().optional().describe("owner/repo to limit the stats to one project"),
  },
  get_factory_chart: {
    metric: z
      .enum(CHART_METRICS)
      .describe(
        "merges_per_day, tasks_by_stage (tasks that entered each stage in the window), or review_rounds (per completed task)",
      ),
    window: z.string().optional().describe("a time window such as 24h, 7d, or 30d; default 7d"),
    repo: z.string().optional().describe("owner/repo to limit the chart to one project"),
  },
  plot_factory_data: {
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
      .describe("a category field to split into series, one color each, such as project or model"),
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
    window: z.string().optional().describe("a time window such as 24h, 7d, or 30d; default 7d"),
    repo: z.string().optional().describe("owner/repo to limit the plot to one project"),
  },
  get_host_health: {
    window: z
      .string()
      .optional()
      .describe("how far back to look for recent errors, such as 24h or 7d; default 24h"),
  },
  get_project_context: {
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
  propose_version: {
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
} satisfies Record<Tool, z.ZodRawShape>;

/** The tools each role may call. Factory threads never call this server. */
export const ROLE_TOOLS: Record<RoleName, readonly Tool[]> = {
  communicator: [
    "file_issue",
    "comment_issue",
    ...ISSUE_TOOLS,
    ...PR_TOOLS,
    "park_task",
    "unpark_task",
    "set_merge_hold",
    "get_status",
    "list_tasks",
    "read_thread",
    "get_factory_stats",
    "get_usage_stats",
    "get_factory_chart",
    "plot_factory_data",
    "get_host_health",
    "get_project_context",
    ...CODE_TOOLS,
    ...CHAT_TOOLS,
    ...CHANGE_TOOLS,
    ...CONTROL_TOOLS,
    ...REPORT_TOOLS,
    ...RESEARCH_TOOLS,
  ],
  lead: [
    "queue_work",
    "defer_work",
    "start_work",
    "escalate",
    "file_issue",
    "get_status",
    "list_tasks",
    "read_thread",
    "list_issues",
    "read_issue",
    "get_project_context",
    ...CODE_TOOLS,
  ],
  improver: [
    "propose_version",
    "get_config",
    "get_status",
    "list_tasks",
    "list_threads",
    "read_thread",
  ],
  // The screener reads strangers' text, so it gets no tool that changes the factory, GitHub, or
  // the host: only reads, and a suggestion stored for the owner.
  screener: [
    "read_issue",
    "get_project_context",
    ...CODE_TOOLS,
    "list_project_work",
    "submit_suggestion",
  ],
};

/** Whether each tool only reads, so the config pages can list the tools a role changes things with. */
const READS_ONLY: Record<Tool, boolean> = {
  file_issue: false,
  comment_issue: false,
  queue_work: false,
  defer_work: false,
  start_work: false,
  get_status: true,
  escalate: false,
  park_task: false,
  unpark_task: false,
  set_merge_hold: false,
  propose_version: false,
  list_tasks: true,
  list_threads: true,
  read_thread: true,
  get_config: true,
  list_targets: true,
  read_target: true,
  propose_change: false,
  apply_change: false,
  decline_change: false,
  list_changes: true,
  revert_change: false,
  list_issues: true,
  read_issue: true,
  edit_issue: false,
  set_issue_state: false,
  label_issue: false,
  read_pull_request: true,
  read_pull_request_diff: true,
  list_pull_request_comments: true,
  comment_pull_request: false,
  pause_factory: false,
  resume_factory: false,
  retry_task: false,
  cancel_task: false,
  admit_issue: false,
  reject_issue: false,
  get_factory_stats: true,
  get_usage_stats: true,
  get_factory_chart: true,
  plot_factory_data: true,
  get_host_health: true,
  get_project_context: true,
  list_project_files: true,
  read_project_file: true,
  search_project_code: true,
  read_chat_file: true,
  search_chat_messages: true,
  schedule_report: false,
  list_reports: true,
  delete_report: false,
  web_search: true,
  fetch_url: true,
  list_project_work: true,
  submit_suggestion: false,
};

/** The tools a role changes things with: its tools that do more than read. */
export function changeTools(role: RoleName): readonly Tool[] {
  return ROLE_TOOLS[role].filter((tool) => !READS_ONLY[tool]);
}

/** Every tool the server has, as it registers them. */
export const TOOL_NAMES = Object.keys(TOOL_SHAPES) as readonly Tool[];

/**
 * Identifies the tools each role is offered and their arguments. Hermes lists a server's tools
 * once, when its gateway starts, and a stateless server cannot tell it the list changed, so a
 * sync restarts the gateway when this differs from the one it last started with.
 */
export function roleToolsDigest(tools: Record<RoleName, readonly Tool[]> = ROLE_TOOLS): string {
  const surface = ROLE_NAMES.map((role) => [
    role,
    [...tools[role]].sort().map((tool) => [tool, Object.keys(TOOL_SHAPES[tool]).sort()]),
  ]);
  return createHash("sha256").update(JSON.stringify(surface)).digest("hex");
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 60_000;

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
  private readonly chatSearch: ChatSearch;
  private readonly reports: ScheduledReports;
  private readonly research: WebResearch;
  private readonly screener: Screener;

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
    this.changes = new ChatChanges({ ...options, now: this.now });
    this.issues = new ProjectIssues(
      options.issues,
      () => options.store.list().find((version) => version.state === "deployed")?.document.projects,
    );
    this.pulls = new ProjectPulls(
      options.pulls,
      () => options.store.list().find((version) => version.state === "deployed")?.document.projects,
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
    const projects = (): string[] =>
      Object.keys(
        options.store.list().find((version) => version.state === "deployed")?.document.projects ??
          {},
      );
    // One reader for the server's life, so its short cache outlives each stateless request.
    this.projectContext =
      options.projectDocs === undefined
        ? undefined
        : new ProjectContext(options.projectDocs, projects, () => this.now().getTime());
    this.projectCode =
      options.projectCode === undefined
        ? undefined
        : new ProjectCode(options.projectCode, projects);
    const deployedConfig = () =>
      options.store.list().find((version) => version.state === "deployed")?.document;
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
    // A call the SDK refuses before any handler runs, such as a tool this role lacks, is recorded here.
    for (const message of Array.isArray(body) ? (body as unknown[]) : [body]) {
      const call = message as {
        method?: unknown;
        params?: { name?: unknown; arguments?: unknown };
      };
      if (call.method !== "tools/call") continue;
      if (role === "screener") this.screener.charge();
      const name = typeof call.params?.name === "string" ? call.params.name : "";
      if (!(ROLE_TOOLS[role] as readonly string[]).includes(name)) {
        this.record(role, name as Tool, call.params?.arguments ?? {}, false, {
          error: `${role} may not call ${name}`,
        });
        continue;
      }
      // The SDK refuses arguments that do not fit the tool's schema before the handler runs.
      const shape = TOOL_SHAPES[name as Tool];
      // Omitted arguments mean none; an explicit null is refused by the SDK and recorded here.
      const given =
        call.params === undefined || !("arguments" in call.params) ? {} : call.params.arguments;
      const parsed = z.object(shape).safeParse(given);
      if (!parsed.success) {
        this.record(role, name as Tool, call.params?.arguments ?? {}, false, {
          error: `invalid arguments: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        });
      }
    }
    // Stateless: a server and transport per request, so no session state outlives a call.
    const server = this.server(role);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  private record(role: RoleName, tool: Tool, args: unknown, ok: boolean, result: unknown): void {
    // A research URL may carry a user name and password, which the log must never keep.
    // Strings are redacted before JSON escapes them, so a quote in a password cannot split it.
    const clean = (RESEARCH_TOOLS as readonly string[]).includes(tool)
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

  private server(role: RoleName): McpServer {
    const server = new McpServer({ name: "hephaestus", version: "1.0.0" });
    const allowed = new Set(ROLE_TOOLS[role]);
    const { tasks, intake, pipeline, store, events } = this.options;
    const positions = (): Map<number, number> =>
      new Map(tasks.queue().map((queued, index) => [queued.id, index + 1]));
    const summary = (task: Task, queue = positions()): Record<string, unknown> =>
      taskSummary(task, tasks.mergedAt(task.repo, task.prNumber), queue.get(task.id) ?? null);
    const register = <T extends Tool>(
      tool: T,
      description: string,
      run: (args: z.infer<z.ZodObject<(typeof TOOL_SHAPES)[T]>>) => unknown,
    ): void => {
      const shape = TOOL_SHAPES[tool];
      if (!allowed.has(tool)) return;
      const handler = async (
        args: unknown,
      ): Promise<ReturnType<typeof text> & { isError?: boolean }> => {
        try {
          // The screener is answered only within its open run; see Screener.scope.
          const scoped = role === "screener" ? this.screener.scope(args as never) : args;
          const result = await run(scoped as z.infer<z.ZodObject<(typeof TOOL_SHAPES)[T]>>);
          this.record(role, tool, args, true, result);
          return text(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.record(role, tool, args, false, { error: message });
          return { ...text({ error: message }), isError: true };
        }
      };
      server.registerTool(tool, { description, inputSchema: shape }, handler as never);
    };

    register(
      "file_issue",
      "File a GitHub issue on a factory project. Hephaestus admits it and creates a task when it is filed. To hand files from the request to the engineer, such as an attached image, pass their absolute paths, as the chat gave them to you, in attachments: at most 10 files, 10 MB each, any type. Only files the requester sent in the chat can be attached, not other files on the host or URLs. Hephaestus stores each file in the project's repo and links it in the issue, and the engineer can commit it. If any file is missing, unreadable, or too large, no issue is filed and the error names the file. Set hold_merge only when the person asks that the work's PR wait for the owner's merge approval. Pass parent, the number of an issue of the same repo, to file the issue as its sub-issue; a parent that does not exist or is a pull request is refused before anything is filed.",
      async ({ repo, title, body, attachments, hold_merge, parent }) => {
        const issue = await intake.fileIssue(
          role,
          repo,
          title,
          body,
          attachments,
          this.options.attachmentRoots?.(role),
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
    );
    register(
      "comment_issue",
      "Post a comment on an existing GitHub issue of a factory project and return the comment's URL. Use it only when a person asks in the conversation for a comment on an existing issue, and post what they asked for. It does not file an issue, create a task, or change the issue's labels or state, and it refuses a pull request's number. If the issue does not exist or the body is empty, nothing is posted and the error says why.",
      async ({ repo, issue_number, body }) => ({
        url: await intake.commentOnIssue(repo, issue_number, body),
      }),
    );
    register(
      "start_work",
      "Restart a task escalated to you with a new brief for the engineer. The brief goes to the task's implement thread when it has one, so the engineer keeps its work. When that thread already finished the work, a brief that asks only for its result block moves the task on.",
      async ({ task_id, brief }) => summary(await pipeline.startWork(task_id, brief)),
    );
    register(
      "queue_work",
      "Put an admitted task in the work queue with a brief for the engineer, before another queued task or at the end. Queue a queued task again to move it or change its brief. Queued tasks start in queue order as slots free up.",
      async ({ task_id, brief, before_task_id }) =>
        summary(await pipeline.queue(task_id, brief, before_task_id)),
    );
    register(
      "defer_work",
      "Keep an admitted or queued task out of the queue, with the reason, until another task finishes. It comes back to you then.",
      async ({ task_id, reason, after_task_id }) =>
        summary(await pipeline.defer(task_id, reason, after_task_id)),
    );
    register(
      "escalate",
      "Hand a task to the owner with the reason. Use it when the decision belongs to the owner.",
      async ({ task_id, reason }) => summary(await pipeline.escalateToOwner(task_id, reason)),
    );
    register(
      "park_task",
      `Set aside a task that waits on the owner's answer, only when the owner asks for it in the conversation. Its worker is freed and its branch and PR stay. The owner is alerted again after the hours given, ${String(DEFAULT_PARK_HOURS)} when none are, and the task waits on them again. A task that waits for a merge approval, or for a decision on a failed step, cannot be parked; relay the error as given.`,
      async ({ task_id, hours, note }) => summary(await pipeline.park(task_id, { hours, note })),
    );
    register(
      "unpark_task",
      "Take a parked task up again with the owner's answer, only when the owner gives it in the conversation; quote it as the answer. Work already started goes on from its branch and PR, and a task with no work started is queued again as new.",
      async ({ task_id, answer }) => summary(await pipeline.unpark(task_id, answer)),
    );
    register(
      "set_merge_hold",
      "Hold a task's PR for the owner's merge approval, or clear the hold so it merges under the project's policy, only when a person asks for it in the conversation. A held task never merges on its own and waits for the owner's approval on Home. Clearing the hold of a task that waits only because of it sends the task through the merge gate again. Reply with the change as given.",
      async ({ task_id, hold }) => {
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
    );
    register(
      "get_status",
      "One task's stage, PR, and threads, or with no task_id a summary of every factory project and of each worker's machine: its OS, CPU architecture, toolchains, and the owner's labels.",
      ({ task_id }) => {
        if (task_id !== undefined) {
          return { ...summary(tasks.get(task_id)), events: tasks.events(task_id).slice(-20) };
        }
        const config = store.list().find((version) => version.state === "deployed")?.document;
        const projects = Object.keys(config?.projects ?? {}).map((repo) => ({
          repo,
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
        const workers = readWorkers(this.options.db)
          .filter((worker) => worker.enabled)
          .map((worker) =>
            factsSummary(worker.environmentId, worker.label, worker.facts, worker.ownerLabels),
          );
        return { paused: pipeline.paused(), projects, workers };
      },
    );
    register("list_tasks", "Tasks, newest first, optionally in one stage.", ({ stage }) => {
      const queue = positions();
      return tasks
        .list(stage === undefined ? undefined : [stage as Task["stage"]])
        .slice(0, 100)
        .map((task) => summary(task, queue));
    });
    register(
      "list_threads",
      "Factory threads (implement and review) started since a time, with their task and status.",
      ({ since }) =>
        this.options.db
          .prepare(
            `SELECT environment_id, thread_id, title, kind, task_id, status, config_version, created_at
             FROM factory_threads WHERE kind IN ('implement', 'review') AND created_at >= ? ORDER BY created_at`,
          )
          .all(since),
    );
    register(
      "read_thread",
      "A factory thread's final message and its activity, as Hephaestus recorded it.",
      ({ environment_id, thread_id }) => {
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
    );
    // The stats tools only read. Each returns the numbers and a `report` of bullet lines to relay.
    register(
      "get_factory_stats",
      "Read-only factory stats: tasks by stage, throughput, cycle time, review rounds, escalations with their reasons, and issues waiting for the owner, for a time window and optionally one project. The report field is ready to relay in a chat.",
      ({ window, repo }) => {
        const stats = factoryStats(this.options.db, { window, repo, now: this.now() });
        return { ...stats, report: formatFactoryStats(stats) };
      },
    );
    register(
      "get_usage_stats",
      "Read-only token usage and cost of the engineer and reviewer threads, by role, model, and task, for a time window and optionally one project. Only recorded usage is counted; the report says when nothing was recorded.",
      ({ window, repo }) => {
        const stats = usageStats(this.options.db, { window, repo, now: this.now() });
        return { ...stats, report: formatUsageStats(stats) };
      },
    );
    register(
      "get_factory_chart",
      "Draw a chart of recorded factory data as a PNG: merges_per_day, tasks_by_stage, or review_rounds, for a time window and optionally one project. Returns the PNG's path and a caption; attach the PNG to the reply with the MEDIA line in the report. When nothing is recorded in the window it returns no_data and no image.",
      ({ metric, window, repo }) => {
        const chart = chartData(this.options.db, { metric, window, repo, now: this.now() });
        if (chart.kind === "no-data") {
          return {
            no_data: true,
            report: `${chart.message} There is nothing to chart, so do not attach an image: tell the person this.`,
          };
        }
        const png = renderChart(chart);
        const path = writeChart(this.options.chartDir ?? CHART_DIR, metric, png);
        return {
          path,
          title: chart.title,
          caption: chart.caption,
          bars: chart.bars,
          report: `${chart.title}. ${chart.caption}\nMEDIA:${path}`,
        };
      },
    );
    register(
      "plot_factory_data",
      "Draw any chart of recorded factory data as a PNG, described as data, not code: pick a dataset of recorded rows (tasks, merges, threads, or stage_changes), an x field, and optionally a y field with an aggregate, time buckets or numeric bins for x, a series field, filters, and a bar, line, or point mark. That covers trends (merges by hour), histograms (cycle time in bins), comparisons (cost by project), and scatter plots (cost against cycle time). The rows are the records the stats and task tools read. Returns the PNG's path and a caption; attach the PNG to the reply with the MEDIA line in the report. When nothing is recorded in the window it returns no_data and no image; when the chart cannot be drawn it returns an error and no image.",
      (spec) => {
        const plot = plotData(this.options.db, { ...spec, now: this.now() });
        if (plot.kind === "no-data") {
          return {
            no_data: true,
            report: `${plot.message} There is nothing to plot, so do not attach an image: tell the person this.`,
          };
        }
        const { figure } = plot;
        let path: string;
        try {
          path = writeChart(
            this.options.chartDir ?? CHART_DIR,
            `plot-${spec.dataset}`,
            renderPlot(figure),
          );
        } catch (error) {
          throw new Error(
            `The chart could not be drawn, so there is no image: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        return {
          path,
          title: figure.title,
          caption: figure.caption,
          rows: plot.rows,
          x: figure.x,
          series: figure.series,
          report: `${figure.title}. ${figure.caption}\nMEDIA:${path}`,
        };
      },
    );
    register(
      "get_host_health",
      "Read-only host health: CPU, memory, disk, uptime, the state of Hephaestus's services and workers, each worker's last reported CPU load, memory, and disk use, and recent errors.",
      async ({ window }) => {
        const health =
          this.options.health?.(window) ??
          hostHealth(this.options.db, {
            path: homedir(),
            window,
            now: this.now(),
            services: await readServices(),
            links: await this.workerLinks(),
          });
        return { ...health, report: formatHostHealth(health) };
      },
    );
    register(
      "get_project_context",
      "Read-only context about the factory's projects: each project's README, which says what the project is, its main parts, and its terms, and the list of its docs, read from the project's default branch. Leave repo out for every project; pass repo and a path from its docs list as doc to read that doc. It reads only, and cannot change a repo or run its code.",
      async ({ repo, doc }) => {
        const context = this.projectContext;
        if (context === undefined) throw new Error("Project context is not available.");
        if (doc !== undefined) {
          if (repo === undefined) throw new Error("Pass repo with doc.");
          return context.doc(repo, doc);
        }
        return { projects: await context.summaries(repo) };
      },
    );
    register(
      "get_config",
      "The deployed config version, which a proposal edits, and each role's shipped instructions, which no proposal can change. A role's persona adds to its shipped instructions.",
      () => {
        const deployed = store.list().find((version) => version.state === "deployed");
        if (deployed === undefined) throw new Error("No config version is deployed.");
        return {
          version: deployed.id,
          config: deployed.document,
          shipped_instructions: Object.fromEntries(
            ROLE_NAMES.map((role) => [role, shippedInstructions(role)]),
          ),
        };
      },
    );
    register(
      "propose_version",
      "Propose a new config version: the whole config, edited, with the factory threads that motivated the change. Nothing changes until the owner approves it.",
      ({ title, message, config, evidence }) => {
        for (const item of evidence) {
          const thread = events.thread(item.environment_id, item.thread_id);
          if (thread === undefined || thread.kind === "setup") {
            throw new Error(`Evidence ${item.thread_id} is not a factory thread.`);
          }
        }
        const deployed = store.list().find((version) => version.state === "deployed");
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
        const insert = this.options.db.prepare(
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
    );
    registerChangeTools(register as ChangeRegister, this.changes);
    registerIssueTools(
      register as IssueRegister,
      this.issues,
      role === "screener",
      role === "screener" ? (repo, number) => this.screener.treeOf(repo, number) : undefined,
    );
    registerPrTools(register as PrRegister, this.pulls);
    registerControlTools(register as ControlRegister, {
      pipeline,
      intake,
      tasks,
      confirmations: this.confirmations,
      summary: (task) => summary(task),
    });
    registerCodeTools(register as CodeRegister, this.projectCode);
    const maxFileBytes = this.options.maxChatFileBytes ?? MAX_CHAT_FILE_BYTES;
    registerChatTools(register as ChatRegister, {
      readFile: (path) =>
        readChatFile(path, this.options.attachmentRoots?.(role) ?? [], maxFileBytes),
      search: (platform, chat, query) => this.chatSearch.search(platform, chat, query),
      maxFileBytes,
    });
    registerReportTools(register as ReportRegister, this.reports);
    registerResearchTools(register as ResearchRegister, this.research);
    register(
      "list_project_work",
      "Read-only list of the run's project's work: its open tasks, the tasks that finished in the last 30 days, and the outside issues that wait for the owner, each with its issue number. Use it to find work that already covers the issue, or is related to it.",
      () => this.screener.work(),
    );
    register(
      "submit_suggestion",
      "Store your suggestion for the run's issue for the owner, who decides: a verdict, its reason, a size, an urgency with its reason, related and duplicate issue numbers from list_project_work, a summary of the work, a question for the author when the verdict is ask, and whether the issue holds text addressed to an AI agent. It changes nothing on GitHub. A later call replaces the earlier suggestion. Numbers that are not other issues of the project are left out.",
      (input) => this.screener.submit(input),
    );
    return server;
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
