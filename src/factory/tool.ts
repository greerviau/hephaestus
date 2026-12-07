import type { z } from "zod";
import type { RoleName } from "../config/document.js";
import type { HostHealth } from "../host-health.js";
import type { ChatReaders } from "./chat-context-tools.js";
import type { ToolServices } from "./services.js";
import type { Task } from "./tasks.js";

/** What a tool's handler acts through, built for each request of one role. */
export interface ToolContext extends ToolServices {
  /** The role that calls the tool. */
  role: RoleName;
  /** A task as the tools give it; pass `queue` to read the queue once for a list of tasks. */
  summary: (task: Task, queue?: Map<number, number>) => Record<string, unknown>;
  /** The folders the role's chat files may come from. */
  attachmentRoots: () => readonly string[] | undefined;
  hostHealth: (window: string | undefined) => Promise<HostHealth>;
  chat: ChatReaders;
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
