import type { z } from "zod";
import type { RoleName } from "../config/document.js";
import type { ConfigStore } from "../config/store.js";
import type { HostHealth } from "../host-health.js";
import type { Database } from "../store.js";
import type { ThreadEvents } from "../t3/events.js";
import type { ChatChanges } from "./chat-changes.js";
import type { Confirmations } from "./chat-control-tools.js";
import type { ChatReaders } from "./chat-context-tools.js";
import type { ChangeHotspots } from "./hotspots.js";
import type { Intake } from "./intake.js";
import type { ProjectIssues } from "./issue-tools.js";
import type { FactoryProjects } from "./projects.js";
import type { Pipeline } from "./pipeline.js";
import type { ProjectPulls } from "./pr-tools.js";
import type { ProjectCode } from "./project-code.js";
import type { ProjectContext } from "./project-context.js";
import type { ScheduledReports } from "./reports.js";
import type { WebResearch } from "./research.js";
import type { ScriptProposals } from "./script-proposals.js";
import type { Screener } from "./screener.js";
import type { AuditRuns } from "./audit.js";
import type { Task, TaskStore } from "./tasks.js";

/** What a tool's handler acts through, built for each request of one role. */
export interface ToolContext {
  /** The role that calls the tool. */
  role: RoleName;
  db: Database;
  tasks: TaskStore;
  intake: Intake;
  pipeline: Pipeline;
  store: ConfigStore;
  events: ThreadEvents;
  now: () => Date;
  /** The work queue's positions, 1 first, by task id. */
  positions: () => Map<number, number>;
  /** A task as the tools give it; pass `queue` to read the queue once for a list of tasks. */
  summary: (task: Task, queue?: Map<number, number>) => Record<string, unknown>;
  /** The folders the role's chat files may come from. */
  attachmentRoots: () => readonly string[] | undefined;
  /** Where chart PNGs are written. */
  chartDir: string;
  hostHealth: (window: string | undefined) => Promise<HostHealth>;
  projects: FactoryProjects;
  /** Undefined when Hephaestus cannot read projects' docs. */
  projectContext: ProjectContext | undefined;
  /** Undefined when Hephaestus cannot read projects' code. */
  projectCode: ProjectCode | undefined;
  /** Undefined when Hephaestus cannot read projects' commit history. */
  hotspots: ChangeHotspots | undefined;
  changes: ChatChanges;
  issues: ProjectIssues;
  pulls: ProjectPulls;
  confirmations: Confirmations;
  chat: ChatReaders;
  reports: ScheduledReports;
  research: WebResearch;
  screener: Screener;
  audits: AuditRuns;
  scripts: ScriptProposals;
}

/** One MCP tool: everything the server, the role lists, and the config pages know of it. */
interface ToolDefinition<Name extends string, Shape extends z.ZodRawShape> {
  name: Name;
  /** What the agent reads to decide when to call the tool; a function when it names a setting. */
  description: string | ((context: ToolContext) => string);
  /** The arguments, checked before the handler runs. */
  shape: Shape;
  /**
   * The roles that may call it. The screener reads strangers' text, so it gets only tools that
   * read, and submit_suggestion; the auditor gets only tools that read, file_finding, and
   * submit_summary.
   */
  roles: readonly RoleName[];
  /** Whether it only reads, so the config pages can list the tools a role changes things with. */
  readOnly: boolean;
  // A method, so a list of tools with different shapes is one type.
  run(args: z.infer<z.ZodObject<Shape>>, context: ToolContext): unknown;
}

/** Any tool, for code that handles every tool alike. */
export type AnyTool = ToolDefinition<string, z.ZodRawShape>;

/** Declares a tool, typing its handler's arguments from its shape. */
export function tool<const Name extends string, Shape extends z.ZodRawShape>(
  definition: ToolDefinition<Name, Shape>,
): ToolDefinition<Name, Shape> {
  return definition;
}

/**
 * Tool text goes into a model's context, so a long text is bounded there, and the note tells the
 * model that it did not see all of it.
 */
export function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[cut: ${String(text.length - limit)} more characters]`;
}
