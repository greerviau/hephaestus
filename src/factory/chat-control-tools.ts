import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Intake } from "./intake.js";
import type { Pipeline } from "./pipeline.js";
import { TRANSITIONS, TransitionError, type Task, type TaskStore } from "./tasks.js";

/**
 * The tools that control the factory and its work from a chat, as the owner's
 * dashboard buttons do. Each acts only on its second call, after the person confirms.
 */
export const CONTROL_TOOLS = [
  "pause_factory",
  "resume_factory",
  "retry_task",
  "cancel_task",
  "admit_issue",
  "reject_issue",
] as const;

export type ControlTool = (typeof CONTROL_TOOLS)[number];

const CONFIRM = {
  confirmation_id: z
    .string()
    .optional()
    .describe(
      "the confirmation_id the first call returned; leave it out on the first call, which only describes the action",
    ),
  confirmation: z
    .string()
    .min(1)
    .optional()
    .describe("the person's message confirming the action, quoted; give it with confirmation_id"),
};

export const CONTROL_SHAPES = {
  pause_factory: { ...CONFIRM },
  resume_factory: { ...CONFIRM },
  retry_task: {
    task_id: z.number().int(),
    note: z
      .string()
      .min(1)
      .describe("the owner's note on how to go on, in their words, which the restart works from"),
    ...CONFIRM,
  },
  cancel_task: {
    task_id: z.number().int(),
    reason: z.string().min(1).describe("why the owner cancels it, in their words"),
    ...CONFIRM,
  },
  admit_issue: {
    repo: z.string().describe("owner/repo of a factory project"),
    issue_number: z.number().int().positive(),
    ...CONFIRM,
  },
  reject_issue: {
    repo: z.string().describe("owner/repo of a factory project"),
    issue_number: z.number().int().positive(),
    ...CONFIRM,
  },
} satisfies Record<ControlTool, z.ZodRawShape>;

export type ControlRegister = <T extends ControlTool>(
  tool: T,
  description: string,
  run: (args: z.infer<z.ZodObject<(typeof CONTROL_SHAPES)[T]>>) => unknown,
) => void;

/** How long a described action waits for the person's confirmation. */
export const CONFIRMATION_TTL_MS = 60 * 60 * 1000;

interface Pending {
  tool: ControlTool;
  action: string;
  /** The task's version when the action was described, for a task action. */
  version: string | undefined;
  expires: number;
}

/**
 * The actions described and not yet confirmed. They are kept here, outside the
 * stateless request, so a confirmation can only run the exact action the person was shown.
 */
export class Confirmations {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly now: () => Date) {}

  ask(tool: ControlTool, action: string, version?: string): string {
    const at = this.now().getTime();
    for (const [id, entry] of this.pending) if (entry.expires <= at) this.pending.delete(id);
    const id = randomBytes(8).toString("hex");
    this.pending.set(id, { tool, action, version, expires: at + CONFIRMATION_TTL_MS });
    return id;
  }

  /**
   * Uses up a confirmation and returns the task version it was described at; throws unless it
   * is for this very action and still fresh.
   */
  take(id: string, tool: ControlTool, action: string): string | undefined {
    const entry = this.pending.get(id);
    this.pending.delete(id);
    if (
      entry === undefined ||
      entry.tool !== tool ||
      entry.action !== action ||
      entry.expires <= this.now().getTime()
    ) {
      throw new Error(
        "That confirmation is not for this action, was used already, or expired. Nothing was done. Call again without confirmation_id, and ask the person again.",
      );
    }
    return entry.version;
  }
}

export interface ControlDeps {
  pipeline: Pipeline;
  intake: Intake;
  tasks: TaskStore;
  confirmations: Confirmations;
  summary: (task: Task) => Record<string, unknown>;
}

const NEXT =
  "Nothing was done yet. Tell the person this action in one line and ask them to confirm. Only after they confirm in this conversation, call this tool again with the same arguments, this confirmation_id, and their reply quoted as confirmation. If they decline or say nothing, do nothing.";

function issueLabel(intake: Intake, repo: string, number: number): string {
  const title = intake.issue(repo, number)?.title;
  return `${repo}#${String(number)}${title === undefined ? "" : ` "${title}"`}`;
}

/**
 * Registers the control tools. Each runs the dashboard's own action, so the same
 * rules refuse the same requests, and its error is the reason to relay.
 */
export function registerControlTools(register: ControlRegister, deps: ControlDeps): void {
  const { pipeline, intake, tasks, confirmations, summary } = deps;

  /** Describes the action on a first call; runs it on a confirmed second call. */
  const confirmed = async (
    tool: ControlTool,
    args: { confirmation_id?: string | undefined; confirmation?: string | undefined },
    action: string,
    run: (version: string | undefined) => Promise<unknown>,
    version?: string,
  ): Promise<unknown> => {
    if (args.confirmation_id === undefined) {
      const id = confirmations.ask(tool, action, version);
      return { done: false, action, confirmation_id: id, next: NEXT };
    }
    if (args.confirmation === undefined) {
      throw new Error(
        "Quote the person's message confirming the action as confirmation. Nothing was done.",
      );
    }
    const described = confirmations.take(args.confirmation_id, tool, action);
    return { done: true, action, result: await run(described) };
  };

  const taskLabel = (task: Task): string =>
    `task ${String(task.id)} "${task.title}" (${task.repo}#${String(task.issueNumber)}, now ${task.stage})`;

  register(
    "pause_factory",
    "Pause the factory, only when the owner asks for it: no factory thread starts or resumes until it is resumed, and running threads finish. The first call only describes the action; confirm it with the person, then call again with the confirmation. get_status shows whether the factory is paused.",
    (args) =>
      confirmed(
        "pause_factory",
        args,
        "Pause the factory: no factory thread starts or resumes until it is resumed. Running threads finish.",
        () => {
          pipeline.setPaused(true);
          return Promise.resolve({ paused: pipeline.paused() });
        },
      ),
  );
  register(
    "resume_factory",
    "Resume a paused factory, only when the owner asks for it: tasks start and resume as caps allow. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    (args) =>
      confirmed(
        "resume_factory",
        args,
        "Resume the factory: tasks start and resume as caps allow.",
        () => {
          pipeline.setPaused(false);
          return Promise.resolve({ paused: pipeline.paused() });
        },
      ),
  );
  register(
    "retry_task",
    "Retry a task that waits on the owner, only when the owner asks for it: the factory restarts the work from the owner's note, and the task keeps its branch and PR. A task that does not wait on the owner, or that reverts a merge, cannot be retried; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    (args) => {
      const task = tasks.get(args.task_id);
      return confirmed(
        "retry_task",
        args,
        `Retry ${taskLabel(task)}, restarting the work with the note: ${args.note}`,
        // The version the person was shown, so a task changed since is refused as the dashboard refuses a stale form.
        async (version) => summary(await pipeline.sendToLead(task.id, args.note, version)),
        String(task.version),
      );
    },
  );
  register(
    "cancel_task",
    "Cancel a task, only when the owner asks for it: it is abandoned and no more threads start for it. A task that is done, already abandoned, or validating or reverting a merge cannot be cancelled; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    (args) => {
      const task = tasks.get(args.task_id);
      // Refused before the person is asked, by the same rule the abandon itself applies.
      if (!TRANSITIONS[task.stage].includes("Abandoned")) {
        throw new TransitionError(task, "Abandoned");
      }
      return confirmed(
        "cancel_task",
        args,
        `Cancel ${taskLabel(task)}: it is abandoned and no more threads start for it. Reason: ${args.reason}`,
        async (version) =>
          summary(
            await pipeline.abandon(task.id, `The owner abandoned it: ${args.reason}`, version),
          ),
        String(task.version),
      );
    },
  );
  register(
    "admit_issue",
    "Admit an issue that waits for the owner, by its number, only when the owner asks for it: it gets a task and the factory works on it. An issue with sub-issues gets no task itself: each issue under it that waits for the owner in a factory project is admitted, and each one without sub-issues gets a task. get_status counts each project's held issues. A closed or rejected issue cannot be admitted; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    (args) =>
      confirmed(
        "admit_issue",
        args,
        intake.issue(args.repo, args.issue_number)?.container === true
          ? `Admit ${issueLabel(intake, args.repo, args.issue_number)}: it has sub-issues, so it gets no task of its own. Each issue under it that waits for you in a factory project is admitted, and each one without sub-issues gets a task, now and when one is added later.`
          : `Admit ${issueLabel(intake, args.repo, args.issue_number)}: it gets a task and the factory works on it.`,
        async () => {
          const tasks = await intake.approve(args.repo, args.issue_number);
          const [task] = tasks;
          if (
            tasks.length === 1 &&
            task?.issueNumber === args.issue_number &&
            task.repo.toLowerCase() === args.repo.toLowerCase()
          ) {
            return summary(task);
          }
          // A container issue gets no task of its own; each leaf issue under it gets one.
          return {
            repo: args.repo,
            issue: args.issue_number,
            state: "admitted",
            container_issue: true,
            tasks: tasks.map(summary),
          };
        },
      ),
  );
  register(
    "reject_issue",
    "Reject (release) an issue that waits for the owner, by its number, only when the owner asks for it: the factory will not work on it, and the issue stays open on GitHub. Only an issue that waits for the owner can be rejected; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    (args) =>
      confirmed(
        "reject_issue",
        args,
        `Reject ${issueLabel(intake, args.repo, args.issue_number)}: the factory will not work on it.`,
        async () => {
          await intake.reject(args.repo, args.issue_number);
          return { repo: args.repo, issue: args.issue_number, state: "rejected" };
        },
      ),
  );
}
