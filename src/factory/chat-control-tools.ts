import { randomBytes } from "node:crypto";
import { z } from "zod";
import { sameRepo } from "../config/document.js";
import type { Intake } from "./intake.js";
import { OWNER_ABANDONED } from "./pipeline.js";
import { TRANSITIONS, TransitionError, type Task } from "./tasks.js";
import { repo } from "./projects.js";
import { tool, type ToolContext } from "./tool.js";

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

/** How long a described action waits for the person's confirmation. */
export const CONFIRMATION_TTL_MS = 60 * 60 * 1000;

interface Pending {
  tool: string;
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

  ask(tool: string, action: string, version?: string): string {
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
  take(id: string, tool: string, action: string): string | undefined {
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

const NEXT =
  "Nothing was done yet. Tell the person this action in one line and ask them to confirm. Only after they confirm in this conversation, call this tool again with the same arguments, this confirmation_id, and their reply quoted as confirmation. If they decline or say nothing, do nothing.";

function issueLabel(intake: Intake, repo: string, number: number): string {
  const title = intake.issue(repo, number)?.title;
  return `${repo}#${String(number)}${title === undefined ? "" : ` "${title}"`}`;
}

/** Describes the action on a first call; runs it on a confirmed second call. */
async function confirmed(
  confirmations: Confirmations,
  name: string,
  args: { confirmation_id?: string | undefined; confirmation?: string | undefined },
  action: string,
  run: (version: string | undefined) => Promise<unknown>,
  version?: string,
): Promise<unknown> {
  if (args.confirmation_id === undefined) {
    const id = confirmations.ask(name, action, version);
    return { done: false, action, confirmation_id: id, next: NEXT };
  }
  if (args.confirmation === undefined) {
    throw new Error(
      "Quote the person's message confirming the action as confirmation. Nothing was done.",
    );
  }
  const described = confirmations.take(args.confirmation_id, name, action);
  return { done: true, action, result: await run(described) };
}

const taskLabel = (task: Task): string =>
  `task ${String(task.id)} "${task.title}" (${task.repo}#${String(task.issueNumber)}, now ${task.stage})`;

const COMMUNICATOR = ["communicator"] as const;

const PAUSE_REPO =
  "owner/repo of one factory project to pause or resume alone; leave it out for the whole factory";

/** Pauses or resumes the factory, or one project when `repo` is given, after the confirmation. */
function pauseAction(
  {
    confirmations,
    pipeline,
    projects,
  }: Pick<ToolContext, "confirmations" | "pipeline" | "projects">,
  args: {
    repo?: string | undefined;
    confirmation_id?: string | undefined;
    confirmation?: string | undefined;
  },
  pause: boolean,
): Promise<unknown> {
  const name = pause ? "pause_factory" : "resume_factory";
  const result = () => ({
    paused: pipeline.pause.paused(),
    paused_projects: pipeline.pause.pausedProjects(),
  });
  if (args.repo === undefined) {
    return confirmed(
      confirmations,
      name,
      args,
      pause
        ? "Pause the factory: no factory thread starts or resumes, and no task planning, scheduled audit, Triage suggestion, self-improvement run, or worker check starts, until it is resumed. Running work finishes."
        : "Resume the factory: tasks start and resume as caps allow, and task planning, audits, Triage suggestions, self-improvement runs, and worker checks run again. A project paused on its own stays paused.",
      () => {
        pipeline.pause.setPaused(pause);
        return Promise.resolve(result());
      },
    );
  }
  // Refused before the person is asked, so an unknown repo changes nothing.
  const project = projects.resolve(args.repo);
  return confirmed(
    confirmations,
    name,
    args,
    pause
      ? `Pause the project ${project}: no factory thread starts or resumes for its tasks, and none of its task planning, scheduled audits, or Triage suggestions start, until it is resumed. Running work finishes, and other projects keep running.`
      : `Resume the project ${project}: its tasks start and resume as caps allow, and its task planning, audits, and Triage suggestions run again.`,
    () => {
      pipeline.pause.setProjectPaused(project, pause);
      return Promise.resolve(result());
    },
  );
}

/**
 * The tools that control the factory and its work from a chat, as the owner's dashboard buttons
 * do. Each acts only on its second call, after the person confirms. Each runs the dashboard's own
 * action, so the same rules refuse the same requests, and its error is the reason to relay.
 */
export const CONTROL_TOOLS = [
  tool({
    name: "pause_factory",
    description:
      "Pause the factory, or with repo only that project, only when the owner asks for it: no factory thread starts or resumes for its tasks, and no task planning, scheduled audit, Triage suggestion, self-improvement run, or worker check starts, until it is resumed, and running work finishes. A paused project's tasks, task planning, audits, and Triage suggestions wait while other projects keep running. The first call only describes the action; confirm it with the person, then call again with the confirmation. get_status shows whether the factory and each project are paused.",
    shape: { repo: repo.optional().describe(PAUSE_REPO), ...CONFIRM },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, context) => pauseAction(context, args, true),
  }),
  tool({
    name: "resume_factory",
    description:
      "Resume the paused factory, or with repo only that paused project, only when the owner asks for it: tasks start and resume as caps allow. Resuming the factory leaves a project paused on its own paused; resume it by its repo. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    shape: { repo: repo.optional().describe(PAUSE_REPO), ...CONFIRM },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, context) => pauseAction(context, args, false),
  }),
  tool({
    name: "retry_task",
    description:
      "Retry a task that waits on the owner, only when the owner asks for it: the factory restarts the work from the owner's note, and the task keeps its branch and PR. A task that does not wait on the owner, or that reverts a merge, cannot be retried; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    shape: {
      task_id: z.number().int(),
      note: z
        .string()
        .min(1)
        .describe("the owner's note on how to go on, in their words, which the restart works from"),
      ...CONFIRM,
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, { confirmations, pipeline, tasks, summary }) => {
      const task = tasks.get(args.task_id);
      return confirmed(
        confirmations,
        "retry_task",
        args,
        `Retry ${taskLabel(task)}, restarting the work with the note: ${args.note}`,
        // The version the person was shown, so a task changed since is refused as the dashboard refuses a stale form.
        async (version) => summary(await pipeline.sendToLead(task.id, args.note, version)),
        String(task.version),
      );
    },
  }),
  tool({
    name: "cancel_task",
    description:
      "Cancel a task, only when the owner asks for it: it is abandoned and no more threads start for it. A task that is done, already abandoned, or validating or reverting a merge cannot be cancelled; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    shape: {
      task_id: z.number().int(),
      reason: z.string().min(1).describe("why the owner cancels it, in their words"),
      ...CONFIRM,
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, { confirmations, pipeline, tasks, summary }) => {
      const task = tasks.get(args.task_id);
      // Refused before the person is asked, by the same rule the abandon itself applies.
      if (!TRANSITIONS[task.stage].includes("Abandoned")) {
        throw new TransitionError(task, "Abandoned");
      }
      return confirmed(
        confirmations,
        "cancel_task",
        args,
        `Cancel ${taskLabel(task)}: it is abandoned and no more threads start for it. Reason: ${args.reason}`,
        async (version) =>
          summary(await pipeline.abandon(task.id, `${OWNER_ABANDONED}${args.reason}`, version)),
        String(task.version),
      );
    },
  }),
  tool({
    name: "admit_issue",
    description:
      "Admit an issue that waits for the owner, by its number, only when the owner asks for it: it gets a task and the factory works on it. An issue with sub-issues gets no task itself: each issue under it that waits for the owner in a factory project is admitted, and each one without sub-issues gets a task. get_status counts each project's held issues. A closed or rejected issue cannot be admitted; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    shape: { repo, issue_number: z.number().int().positive(), ...CONFIRM },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, { confirmations, intake, summary }) =>
      confirmed(
        confirmations,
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
            sameRepo(task.repo, args.repo)
          ) {
            return summary(task);
          }
          // A container issue gets no task of its own; each leaf issue under it gets one.
          return {
            repo: args.repo,
            issue: args.issue_number,
            state: "admitted",
            container_issue: true,
            tasks: tasks.map((each) => summary(each)),
          };
        },
      ),
  }),
  tool({
    name: "reject_issue",
    description:
      "Reject (release) an issue that waits for the owner, by its number, only when the owner asks for it: the factory will not work on it, and the issue stays open on GitHub. Only an issue that waits for the owner can be rejected; relay the error as given. The first call only describes the action; confirm it with the person, then call again with the confirmation.",
    shape: { repo, issue_number: z.number().int().positive(), ...CONFIRM },
    roles: COMMUNICATOR,
    readOnly: false,
    run: (args, { confirmations, intake }) =>
      confirmed(
        confirmations,
        "reject_issue",
        args,
        `Reject ${issueLabel(intake, args.repo, args.issue_number)}: the factory will not work on it.`,
        async () => {
          await intake.reject(args.repo, args.issue_number);
          return { repo: args.repo, issue: args.issue_number, state: "rejected" };
        },
      ),
  }),
];
