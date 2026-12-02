import type { T3Connection } from "./connection.js";

export interface Environment {
  environmentId: string;
  label: string;
  reachable: boolean;
  status: string;
  access: string;
  expiresAt: string;
  /** Whether T3's last call over this link failed. T3's message is not kept: it can name private addresses. */
  lastCallFailed: boolean;
}

export interface Environments {
  localEnvironmentId: string;
  environments: Environment[];
}

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type Workspace =
  | { type: "root" }
  | { type: "worktree"; baseRef: string; branch?: string }
  | { type: "existing_worktree"; worktreePath: string };

export interface LaunchOptions {
  environmentId: string;
  /** The project to work in. Without one, T3 makes a new scratch folder and `workspace` is ignored. */
  projectId?: string;
  title: string;
  providerInstanceId: string;
  model: string;
  options?: { id: string; value: string | boolean }[];
  runtimeMode: RuntimeMode;
  workspace?: Workspace;
  /** The first prompt. Content for the agent goes here inline: T3 cannot send attachments to a linked environment. */
  message: string;
  /** Makes the launch idempotent: a retry with the same id returns the same thread. */
  clientRequestId: string;
}

export interface ThreadItem {
  itemId: string;
  position: number;
  type: string;
  status: string;
  text: string;
  /** The T3 run that wrote the item, when T3 reports one. */
  runId?: string | null;
}

export interface ThreadPage {
  status: string;
  /** The thread's latest run, as T3 reports it with the page. */
  latestRunId: string | null;
  items: ThreadItem[];
  nextPosition: number;
  hasMore: boolean;
}

export interface ThreadState {
  status: string;
  latestRunId: string | null;
  snoozedUntil: string | null;
}

export interface RunWait {
  status: string;
  timedOut: boolean;
}

interface RawItem {
  itemId: string;
  position: number;
  type: string;
  status?: string | null;
  text?: string | null;
  title?: string | null;
  textTruncated?: boolean;
  nextTextOffset?: number | null;
  runId?: string | null;
}

/** What T3 says about a thread with each read. */
interface RawThread {
  status: string;
  latestRunId?: string | null;
  snoozedUntil?: string | null;
  activeRunId?: string | null;
  pendingBackgroundTasks?: unknown[];
}

/**
 * T3's status for the thread, except that a thread T3 reports as waiting with no active run
 * and its own background work pending counts as running. T3 gives that status to a thread
 * whose turn ended on t3_background_wait, and resumes it when the work ends. A run that waits
 * on a question is an active run, so it stays waiting.
 */
function threadStatus(thread: RawThread): string {
  const background = thread.pendingBackgroundTasks ?? [];
  return thread.status === "waiting" && thread.activeRunId === null && background.length > 0
    ? "running"
    : thread.status;
}

/** Stored for an item whose text could not be read to the end; not final, so it is read again. */
export const TEXT_INCOMPLETE = "text-incomplete";

/** Typed calls to the T3 tools Hephaestus uses. */
export class T3Adapter {
  constructor(private readonly connection: T3Connection) {}

  async environments(): Promise<Environments> {
    const result = (await this.connection.call("t3_environment_links", {})) as {
      environmentId: string;
      links: (Omit<Environment, "reachable" | "lastCallFailed"> & { lastError: string | null })[];
    };
    return {
      localEnvironmentId: result.environmentId,
      environments: result.links.map((link) => ({
        environmentId: link.environmentId,
        label: link.label,
        reachable: link.status === "reachable",
        status: link.status,
        access: link.access,
        expiresAt: link.expiresAt,
        lastCallFailed: link.lastError !== null,
      })),
    };
  }

  async launchThread(
    options: LaunchOptions,
  ): Promise<{ threadId: string; runId: string | null; projectId: string }> {
    const workspace = options.workspace ?? { type: "root" };
    const workspaceStrategy =
      workspace.type === "worktree" ? { ...workspace, startFromOrigin: true } : workspace;
    const target =
      options.projectId === undefined
        ? { scratch: true }
        : { projectId: options.projectId, workspaceStrategy };
    const result = await this.connection.call("t3_thread_launch", {
      environmentId: options.environmentId,
      ...target,
      title: options.title,
      modelSelection: {
        instanceId: options.providerInstanceId,
        model: options.model,
        ...(options.options === undefined ? {} : { options: options.options }),
      },
      runtimeMode: options.runtimeMode,
      message: options.message,
      clientRequestId: options.clientRequestId,
    });
    return {
      threadId: String(result.threadId),
      runId: typeof result.runId === "string" ? result.runId : null,
      projectId: String(result.projectId),
    };
  }

  async send(
    environmentId: string,
    threadId: string,
    message: string,
    clientRequestId: string,
  ): Promise<void> {
    await this.connection.call("t3_thread_send", {
      environmentId,
      threadId,
      message,
      mode: "auto",
      clientRequestId,
    });
  }

  /**
   * Moves a thread to another provider instance and model. Its next run, such as the one a
   * message starts, runs there with the thread's history.
   */
  async configure(
    environmentId: string,
    threadId: string,
    selection: Pick<LaunchOptions, "providerInstanceId" | "model" | "options">,
  ): Promise<void> {
    await this.connection.call("t3_thread_configure", {
      environmentId,
      threadId,
      modelSelection: {
        instanceId: selection.providerInstanceId,
        model: selection.model,
        ...(selection.options === undefined ? {} : { options: selection.options }),
      },
    });
  }

  /** The provider instance and model a thread runs on now, as T3 reports them. */
  async selection(
    environmentId: string,
    threadId: string,
  ): Promise<Pick<LaunchOptions, "providerInstanceId" | "model" | "options">> {
    const result = (await this.connection.call("t3_thread_configure", {
      environmentId,
      threadId,
    })) as {
      modelSelection: {
        instanceId: string;
        model: string;
        options?: { id: string; value: string | boolean }[];
      };
    };
    const { instanceId, model, options } = result.modelSelection;
    return {
      providerInstanceId: instanceId,
      model,
      ...(options === undefined ? {} : { options }),
    };
  }

  /** Activity items after `afterPosition`, oldest first, each with its whole text. */
  async read(environmentId: string, threadId: string, afterPosition: number): Promise<ThreadPage> {
    const result = (await this.connection.call("t3_thread_read", {
      environmentId,
      threadId,
      view: "activity",
      afterPosition,
      limit: 100,
      maxCharsPerItem: 20000,
    })) as {
      thread: RawThread;
      items: RawItem[];
      nextPosition: number;
      hasMore: boolean;
    };
    const items: ThreadItem[] = [];
    for (const item of result.items) {
      let text = item.text ?? item.title ?? "";
      let next = item.textTruncated === true ? item.nextTextOffset : null;
      let offset = -1;
      // Read until T3 reports the end; stop if an offset fails to move forward.
      while (typeof next === "number" && next > offset) {
        offset = next;
        const rest = (await this.connection.call("t3_thread_read", {
          environmentId,
          threadId,
          view: "activity",
          itemId: item.itemId,
          textOffset: next,
          maxCharsPerItem: 20000,
        })) as { items: RawItem[] };
        const part = rest.items.find((candidate) => candidate.itemId === item.itemId);
        if (part === undefined) break;
        text += part.text ?? "";
        next = part.textTruncated === true ? part.nextTextOffset : null;
      }
      const complete = typeof next !== "number";
      items.push({
        itemId: item.itemId,
        position: item.position,
        type: item.type,
        status: complete ? (item.status ?? "completed") : TEXT_INCOMPLETE,
        text,
        runId: typeof item.runId === "string" ? item.runId : null,
      });
    }
    return {
      status: threadStatus(result.thread),
      latestRunId: result.thread.latestRunId ?? null,
      items,
      nextPosition: result.nextPosition,
      hasMore: result.hasMore,
    };
  }

  /**
   * The thread's status as T3 reports it now, its latest run, and when T3 wakes it from a
   * snooze: T3 snoozes a thread that hit a usage limit until the limit resets, when its
   * settings ask for that.
   */
  async threadState(environmentId: string, threadId: string): Promise<ThreadState> {
    const result = (await this.connection.call("t3_thread_read", {
      environmentId,
      threadId,
      view: "messages",
      limit: 1,
    })) as { thread: RawThread };
    return {
      status: threadStatus(result.thread),
      latestRunId: result.thread.latestRunId ?? null,
      snoozedUntil: result.thread.snoozedUntil ?? null,
    };
  }

  /** Waits up to `timeoutMs` for the thread's latest run to finish. */
  async wait(environmentId: string, threadId: string, timeoutMs: number): Promise<RunWait> {
    const result = await this.connection.call("t3_thread_wait", {
      environmentId,
      threadId,
      timeoutMs,
    });
    return { status: String(result.status), timedOut: result.timedOut === true };
  }

  /** Clones `owner/repo` from GitHub into `destinationPath` and registers it as a project titled `title`. */
  async cloneProject(
    environmentId: string,
    repo: string,
    destinationPath: string,
    title: string,
  ): Promise<string> {
    await this.connection.call("t3_project_clone", {
      environmentId,
      remoteUrl: `https://github.com/${repo}.git`,
      destinationPath,
      protocol: "https",
    });
    const project = await this.connection.call("t3_project_create", {
      environmentId,
      title,
      workspaceRoot: destinationPath,
    });
    return String(project.id);
  }

  /**
   * The provider instances on an environment with what T3 says stops each
   * from running, or undefined when T3 does not offer this tool here.
   */
  async instances(
    environmentId: string,
  ): Promise<{ providerInstanceId: string; constraints: string[] }[] | undefined> {
    let result: { providers?: { providerInstanceId?: string; constraints?: string[] }[] };
    try {
      result = await this.connection.call("orchestrator_capabilities", {
        environmentId,
      });
    } catch (error) {
      if (/unknown tool|not found|tool_not_found|method not found/i.test(String(error))) {
        return undefined;
      }
      throw error;
    }
    return (result.providers ?? []).flatMap((provider) =>
      provider.providerInstanceId === undefined
        ? []
        : [
            {
              providerInstanceId: provider.providerInstanceId,
              constraints: provider.constraints ?? [],
            },
          ],
    );
  }

  /** Threads on an environment whose title contains `title` and that have not ended, as T3 lists them. */
  async activeThreads(environmentId: string, title: string): Promise<string[]> {
    const result = (await this.connection.call("t3_thread_list", {
      environmentId,
      allProjects: true,
      titleContains: title,
      statuses: ["preparing", "queued", "starting", "running", "waiting"],
      limit: 100,
    })) as { threads?: { threadId?: string }[] };
    return (result.threads ?? []).flatMap((thread) =>
      thread.threadId === undefined ? [] : [thread.threadId],
    );
  }

  /**
   * Threads on an environment titled exactly `title`, in any status, newest first. T3 only
   * filters by a substring, so "Task 2" would also find "Task 25"; the exact match is ours.
   */
  async threadsTitled(environmentId: string, title: string): Promise<string[]> {
    const found: string[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = (await this.connection.call("t3_thread_list", {
        environmentId,
        allProjects: true,
        titleContains: title,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })) as { threads?: { threadId?: string; title?: string }[]; nextCursor?: number | null };
      for (const thread of result.threads ?? []) {
        if (thread.threadId !== undefined && thread.title === title) found.push(thread.threadId);
      }
      if (typeof result.nextCursor !== "number") break;
      cursor = result.nextCursor;
    }
    return found;
  }

  /** Projects on an environment with their workspace folders. */
  async projects(environmentId: string): Promise<{ projectId: string; workspaceRoot: string }[]> {
    const result = (await this.connection.call("t3_project_list", { environmentId })) as {
      projects?: { projectId?: string; id?: string; workspaceRoot?: string }[];
    };
    return (result.projects ?? []).flatMap((project) => {
      const projectId = project.projectId ?? project.id;
      return projectId === undefined || project.workspaceRoot === undefined
        ? []
        : [{ projectId, workspaceRoot: project.workspaceRoot }];
    });
  }

  /** Settles a thread, which moves it out of the active list in T3; its history stays readable. */
  async settle(environmentId: string, threadId: string): Promise<void> {
    await this.connection.call("t3_thread_organize", {
      environmentId,
      threadId,
      action: "settle",
    });
  }

  async archive(environmentId: string, threadId: string): Promise<void> {
    await this.connection.call("t3_thread_organize", {
      environmentId,
      threadId,
      action: "archive",
    });
  }
}
