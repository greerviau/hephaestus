import type { RoleName } from "../config/document.js";
import { researchSettings } from "../config/research.js";
import type { ConfigStore } from "../config/store.js";
import type { Fetch } from "../discord.js";
import type { Database } from "../store.js";
import type { ThreadEvents } from "../t3/events.js";
import { AuditRuns } from "./audit.js";
import { ChatChanges, type Deploy } from "./chat-changes.js";
import type { ChatReaders } from "./chat-context-tools.js";
import { Confirmations } from "./chat-control-tools.js";
import { CHART_DIR } from "./chart-image.js";
import { MAX_CHAT_FILE_BYTES, readChatFile } from "./chat-files.js";
import { ChatSearch, type SearchPlatform } from "./chat-search.js";
import { isRateLimited } from "./github.js";
import { ChangeHotspots, type ChangeHistorySource } from "./hotspots.js";
import type { Intake } from "./intake.js";
import { ProjectIssues, type IssueApi } from "./issue-tools.js";
import type { Pipeline } from "./pipeline.js";
import { ProjectPulls, type PrApi } from "./pr-tools.js";
import { ProjectCode, type ProjectCodeSource } from "./project-code.js";
import { ProjectContext, type ProjectDocsSource } from "./project-context.js";
import { FactoryProjects } from "./projects.js";
import { ScheduledReports } from "./reports.js";
import { WebResearch, type ResearchLookup, type ResearchTransport } from "./research.js";
import { Screener } from "./screener.js";
import { ScriptProposals } from "./script-proposals.js";
import type { TaskStore } from "./tasks.js";

/** What the factory's tool services are built from. */
export interface FactoryServicesOptions {
  db: Database;
  tasks: TaskStore;
  intake: Intake;
  pipeline: Pipeline;
  store: ConfigStore;
  events: ThreadEvents;
  /** Publishes and deploys a config version, for changes agreed in chat. */
  deploy?: Deploy;
  /** Where chart PNGs are written; defaults to a folder in the system's temp folder. At most MAX_CHARTS stay. */
  chartDir?: string;
  now?: () => Date;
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
  /** The largest file whose text the chat agent may read; MAX_CHAT_FILE_BYTES by default. */
  maxChatFileBytes?: number;
  /** The chat's scheduled reports; defaults to ones kept in the database, which nothing posts. */
  reports?: ScheduledReports;
  /** Reaches the web for research; defaults to Node's HTTP client. Tests supply their own. */
  researchTransport?: ResearchTransport;
  /** Resolves a host's addresses for research; defaults to the system's resolver. */
  researchLookup?: ResearchLookup;
}

/** The services that exist only when their source is given. */
interface OptionalServices {
  projectContext: ProjectContext;
  projectCode: ProjectCode;
  hotspots: ChangeHotspots;
}

type OptionalService = keyof OptionalServices;

/** What a tool says it cannot reach when a service's source is not given. */
const UNAVAILABLE: Record<OptionalService, string> = {
  projectContext: "Project context is not available.",
  projectCode: "Project code is not available.",
  hotspots: "Change history is not available.",
};

/** The services every tool may act through, the same for every request. */
export interface ToolServices {
  db: Database;
  tasks: TaskStore;
  intake: Intake;
  pipeline: Pipeline;
  store: ConfigStore;
  events: ThreadEvents;
  now: () => Date;
  /** The work queue's positions, 1 first, by task id. */
  positions: () => Map<number, number>;
  /** Where chart PNGs are written. */
  chartDir: string;
  projects: FactoryProjects;
  changes: ChatChanges;
  issues: ProjectIssues;
  pulls: ProjectPulls;
  confirmations: Confirmations;
  reports: ScheduledReports;
  research: WebResearch;
  screener: Screener;
  audits: AuditRuns;
  scripts: ScriptProposals;
  /** A service that needs a source, or an error saying it is not available. */
  require: <Name extends OptionalService>(name: Name) => OptionalServices[Name];
}

/** What a role's every call goes through, around the tool's own handler. */
interface RoleGuard {
  /** Counts a call before anything checks it, so a refused call counts too. */
  charge(): void;
  /** The arguments to run the call with, or an error refusing it. */
  scope(args: Record<string, unknown>, tool: string): Record<string, unknown>;
  /** Notes a call that failed. */
  onError(error: unknown): void;
}

const UNGUARDED: RoleGuard = {
  charge: () => undefined,
  scope: (args) => args,
  onError: () => undefined,
};

/**
 * The factory's tool services, built once for the MCP server's life so their caches outlive each
 * stateless request, and the guard each role's calls go through.
 */
export class FactoryServices {
  readonly tools: ToolServices;
  private readonly chatSearch: ChatSearch;
  private readonly maxChatFileBytes: number;
  private readonly guards: Partial<Record<RoleName, RoleGuard>>;

  constructor(options: FactoryServicesOptions) {
    const now = options.now ?? (() => new Date());
    const { db, tasks } = options;
    const projects = new FactoryProjects(
      () => options.store.settings.deployed()?.document.projects,
    );
    const screener = new Screener({ db, tasks, intake: options.intake, now });
    const audits = new AuditRuns({ db, now });
    const optional: { [Name in OptionalService]: OptionalServices[Name] | undefined } = {
      projectContext:
        options.projectDocs === undefined
          ? undefined
          : new ProjectContext(options.projectDocs, projects, () => now().getTime()),
      projectCode:
        options.projectCode === undefined
          ? undefined
          : new ProjectCode(options.projectCode, projects),
      hotspots:
        options.changeHistory === undefined
          ? undefined
          : new ChangeHotspots(options.changeHistory, now),
    };
    const deployedConfig = () => options.store.settings.deployed()?.document;
    this.tools = {
      db,
      tasks,
      intake: options.intake,
      pipeline: options.pipeline,
      store: options.store,
      events: options.events,
      now,
      positions: () => new Map(tasks.queue().map((queued, index) => [queued.id, index + 1])),
      chartDir: options.chartDir ?? CHART_DIR,
      projects,
      changes: new ChatChanges({ ...options, now }),
      issues: new ProjectIssues(options.issues, projects),
      pulls: new ProjectPulls(options.pulls, projects, (repo, number, headSha) => {
        // A task's revert PR is reviewed under the task too.
        const task = tasks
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
          approvedAtHead: tasks.approvedAt(task.id, headSha),
        };
      }),
      confirmations: new Confirmations(now),
      reports: options.reports ?? new ScheduledReports({ db, now, chartDir: options.chartDir }),
      research: new WebResearch({
        db,
        settings: () => researchSettings(deployedConfig()?.factory.research),
        privateText: () => ({
          repos: Object.keys(deployedConfig()?.projects ?? {}),
          // Issues held for the owner have no task, and pending filings have no issue yet.
          issues: db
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
        now,
        ...(options.researchTransport === undefined
          ? {}
          : { transport: options.researchTransport }),
        ...(options.researchLookup === undefined ? {} : { lookup: options.researchLookup }),
      }),
      screener,
      audits,
      scripts: new ScriptProposals({ ...options, now }),
      require: (name) => {
        const found = optional[name];
        if (found === undefined) throw new Error(UNAVAILABLE[name]);
        return found;
      },
    };
    this.chatSearch = new ChatSearch({
      token: (platform) => options.chatTokens?.(platform),
      ...(options.chatFetch === undefined ? {} : { fetcher: options.chatFetch }),
    });
    this.maxChatFileBytes = options.maxChatFileBytes ?? MAX_CHAT_FILE_BYTES;
    // The screener and the auditor are answered only within their open run; see their scope.
    this.guards = {
      screener: {
        charge: () => {
          screener.charge();
        },
        scope: (args) => screener.scope(args),
        onError: (error) => {
          if (isRateLimited(error)) screener.markRateLimited();
        },
      },
      auditor: {
        charge: () => {
          audits.charge();
        },
        scope: (args, tool) => audits.scope(args, tool),
        onError: () => undefined,
      },
    };
  }

  /** The guard every call of the role goes through. */
  guard(role: RoleName): RoleGuard {
    return this.guards[role] ?? UNGUARDED;
  }

  /** The chat reads of a role whose chat files may come only from the given folders. */
  chat(roots: readonly string[]): ChatReaders {
    return {
      readFile: (path) => readChatFile(path, roots, this.maxChatFileBytes),
      search: (platform, chat, query) => this.chatSearch.search(platform, chat, query),
      maxFileBytes: this.maxChatFileBytes,
    };
  }
}
