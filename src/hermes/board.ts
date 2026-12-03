import { lastJsonLine, type FactoryHermes } from "./cli.js";

export const STAGES = [
  "Admitted",
  "Queued",
  "Implementing",
  "Reviewing",
  "Merging",
  "Validating",
  "Reverting",
  "Escalated",
  "Parked",
  "Done",
  "Abandoned",
] as const;
export type Stage = (typeof STAGES)[number];

export type KanbanState = "ready" | "scheduled" | "done" | "archived";

/**
 * Where each task stage sits on the board. `running` belongs to a live Hermes
 * worker, so the long stages, whose work runs in T3 threads, park the task as
 * `scheduled`, which no worker claims. Hephaestus's store holds the stage
 * itself, mirrored in a comment.
 *
 * Parking a task with `block` instead would feed Hermes's unblock-loop
 * breaker: a task blocked again for the same kind after an unblock goes to
 * `triage`, and the count resets only when the task completes. Every task the
 * lead takes back a second time would then land in `triage`, where nothing
 * picks it up.
 */
export function kanbanStateFor(stage: Stage): KanbanState {
  switch (stage) {
    case "Admitted":
      return "ready";
    case "Done":
      return "done";
    case "Abandoned":
      return "archived";
    default:
      return "scheduled";
  }
}

/**
 * The newest of these events is what Hermes itself reads to tell why a task last changed state.
 * Of them, these park a task where the lead's queue never reaches it.
 */
const LIFECYCLE_EVENTS = new Set([
  "blocked",
  "block_loop_detected",
  "dependency_wait",
  "gave_up",
  "unblocked",
  "changes_requested",
  "review_reopened",
  "status",
  "reclaimed",
  "stale",
  "timed_out",
  "crashed",
  "spawn_failed",
  "rate_limited",
]);
const PARKING_EVENTS = new Set(["blocked", "block_loop_detected", "gave_up"]);
/** Statuses in which the lead's queue has the task, or the lead is running on it. */
const IN_LEAD_QUEUE = new Set(["ready", "todo", "running"]);

interface KanbanEvent {
  kind: string;
  reason: string | undefined;
  /** The last failure's error, which Hermes gives when it gives up on a task. */
  error: string | undefined;
}

/** Why a task is parked where the lead's queue never reaches it. */
export interface BoardHold {
  reason: string;
  /** Whether Hermes parked it after its runs failed, rather than a block with a reason. */
  gaveUp: boolean;
}

function kanbanEvents(events: unknown): KanbanEvent[] {
  return (Array.isArray(events) ? (events as unknown[]) : []).map((event) => {
    const record = event as {
      kind?: unknown;
      payload?: { reason?: unknown; error?: unknown } | null;
    };
    const text = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() !== "" ? value : undefined;
    return {
      kind: typeof record.kind === "string" ? record.kind : "",
      reason: text(record.payload?.reason),
      error: text(record.payload?.error),
    };
  });
}

/** Why a task is parked where the lead's queue never reaches it, as `show` gave it. */
function heldBy(shown: { status: unknown; events: KanbanEvent[] }): BoardHold | undefined {
  if (shown.status !== "blocked" && shown.status !== "triage") return undefined;
  const cause = shown.events.findLast((event) => LIFECYCLE_EVENTS.has(event.kind));
  if (cause === undefined || !PARKING_EVENTS.has(cause.kind)) return undefined;
  return { reason: holdReason(cause), gaveUp: cause.kind === "gave_up" };
}

/** The reason a parking event gives, or what it means when it gives none. */
function holdReason(event: KanbanEvent): string {
  if (event.reason !== undefined) return event.reason;
  if (event.kind !== "gave_up") return "No reason was given.";
  const gaveUp = "Hermes stopped retrying the task after repeated failures.";
  return event.error === undefined ? gaveUp : `${gaveUp} The last one: ${event.error}`;
}

export interface NewTask {
  title: string;
  body: string;
  /** Retrying with the same key returns the existing task. */
  idempotencyKey: string;
  /** The lead picks up admitted tasks. */
  assignee?: string;
}

function parseJson(output: string): unknown {
  const start = output.indexOf("{");
  if (start < 0) throw new Error(`hermes printed no JSON: ${output.slice(0, 200)}`);
  return JSON.parse(output.slice(start)) as unknown;
}

function taskOf(value: unknown): { id?: unknown; status?: unknown } {
  const record = value as { task?: unknown; id?: unknown; status?: unknown };
  return record.task ?? record;
}

/**
 * The factory kanban board in the factory Hermes root, driven through
 * `hermes kanban`. Option values use `--option=value` and free text comes
 * after `--`, so text that starts with a dash is never read as a flag.
 */
export class FactoryBoard {
  constructor(
    private readonly hermes: FactoryHermes,
    readonly slug = "factory",
  ) {}

  /** Creates the board; Hermes answers "already exists" and succeeds when it is there. */
  async ensure(): Promise<void> {
    await this.hermes.run(["kanban", "boards", "create", `--name=Factory`, "--", this.slug]);
  }

  async createTask(task: NewTask): Promise<string> {
    const output = await this.kanban(
      "create",
      `--body=${task.body}`,
      `--assignee=${task.assignee ?? "lead"}`,
      `--idempotency-key=${task.idempotencyKey}`,
      "--json",
      "--",
      task.title,
    );
    const id = taskOf(parseJson(output)).id;
    if (typeof id !== "string") throw new Error(`hermes kanban create returned no id: ${output}`);
    return id;
  }

  async status(id: string): Promise<string> {
    const status = taskOf(parseJson(await this.kanban("show", "--json", "--", id))).status;
    return typeof status === "string" ? status : "unknown";
  }

  /**
   * Why each of these tasks is parked where the lead's queue never reaches it, read in one
   * process: `blocked` or in `triage`, which Hephaestus never parks its own tasks as, so the
   * lead's own block tool or Hermes did. A task that is not parked, or not on the board, has no
   * entry. Hermes reads a task's status and its events apart, so an unblock can land between
   * them; a newest lifecycle event that parks nothing counts as not parked. The plugin's `show`
   * changes nothing, unlike `kanban list`, which first promotes tasks.
   */
  async outsideBlocks(ids: string[]): Promise<Map<string, BoardHold>> {
    const held = new Map<string, BoardHold>();
    if (ids.length === 0) return held;
    const result = await this.plugin(`Reading tasks ${ids.join(", ")}`, "show", "--", ...ids);
    const tasks = (result.tasks ?? {}) as Record<string, unknown>;
    for (const id of ids) {
      const shown = tasks[id] as { status?: unknown; events?: unknown } | null | undefined;
      if (shown === null || shown === undefined) continue;
      const hold = heldBy({ status: shown.status, events: kanbanEvents(shown.events) });
      if (hold !== undefined) held.set(id, hold);
    }
    return held;
  }

  /**
   * Moves a task to the kanban state for `stage`, checks that it got there,
   * and only then records the stage in a comment. A task already in that state
   * is neither moved nor read again.
   */
  async setStage(id: string, stage: Stage, threadId?: string): Promise<void> {
    const target = kanbanStateFor(stage);
    const note = threadId === undefined ? `stage=${stage}` : `stage=${stage} thread=${threadId}`;
    // Most stages map to the state the task is already in; then one process notes the stage.
    const noted = await this.plugin(
      `Recording stage ${stage} on task ${id}`,
      "set-stage",
      `--state=${target}`,
      "--",
      id,
      note,
    );
    if (noted.recorded === true) return;
    const current = typeof noted.status === "string" ? noted.status : "unknown";
    if (target === "scheduled") {
      await this.schedule(id, current, `stage=${stage}`);
    } else if (target === "done") {
      // Hermes completes nothing from scheduled or triage; blocked, unlike ready, is never claimed meanwhile.
      if (current === "scheduled" || current === "triage") await this.moveTask(id, "blocked");
      if (current !== "done")
        await this.kanban("complete", "--result=Validated and merged.", "--", id);
    } else if (target === "archived") {
      if (current !== "archived") await this.kanban("archive", "--", id);
    } else if (current !== "ready" && !(await this.release(id, current))) {
      throw new Error(`Task ${id} is ${current}; it cannot move back to ready.`);
    }
    const reached = await this.status(id);
    if (reached !== target) {
      throw new Error(`Task ${id} is still ${reached}; expected ${target} for ${stage}.`);
    }
    await this.comment(id, note);
  }

  /**
   * Puts an escalated task back in the lead's ready queue with a note saying why.
   * A task whose parent the lead linked is still unfinished waits in `todo`,
   * and Hermes readies it when the parent is done.
   */
  async handBack(id: string, note: string): Promise<void> {
    const current = await this.status(id);
    // The note first: it is there whenever the lead looks, and a task whose note failed has not
    // moved, so it never reaches the lead's queue while Hephaestus still holds it for the owner.
    await this.comment(id, note);
    if (!IN_LEAD_QUEUE.has(current)) await this.release(id, current);
    // Read back, since a move can report success for a task changed meanwhile, such as archived.
    const reached = await this.status(id);
    if (!IN_LEAD_QUEUE.has(reached)) {
      throw new Error(
        `Task ${id} is ${reached} on the Hermes board; it did not go back to the lead.`,
      );
    }
  }

  /**
   * Parks an admitted task the lead deferred as `scheduled`, which no worker
   * claims, so the lead is not given it again until Hephaestus hands it back.
   */
  async park(id: string, note: string): Promise<void> {
    await this.schedule(id, await this.status(id), "deferred");
    const reached = await this.status(id);
    if (reached !== "scheduled") {
      throw new Error(`Task ${id} is still ${reached}; expected scheduled.`);
    }
    try {
      await this.comment(id, note);
    } catch (error) {
      // The task is parked, which is what the deferral needs; the note only tells the lead why.
      console.error(`Adding the deferral note to task ${id} failed`, error);
    }
  }

  private async schedule(id: string, current: string, reason: string): Promise<void> {
    if (current === "triage") await this.moveTask(id, "scheduled");
    else if (current !== "scheduled") await this.kanban("schedule", "--", id, reason);
  }

  /** Moves a parked task toward the lead's ready queue; false when its status has no way back. */
  private async release(id: string, current: string): Promise<boolean> {
    if (current === "blocked" || current === "scheduled") {
      await this.kanban("unblock", "--", id);
      return true;
    }
    if (current === "triage") {
      await this.moveTask(id, "ready");
      return true;
    }
    return false;
  }

  /**
   * Makes a move Hermes's CLI has no command for: out of `triage` without
   * running a model, or from `scheduled` to `blocked`. The Hephaestus plugin
   * moves the task the way a drag on Hermes's dashboard does.
   */
  private async moveTask(id: string, to: "ready" | "scheduled" | "blocked"): Promise<void> {
    await this.plugin(`Moving task ${id} to ${to}`, "move-task", `--to=${to}`, "--", id);
  }

  /** Runs an action of the Hephaestus plugin on this board and returns its result. */
  private async plugin(
    what: string,
    action: string,
    ...args: string[]
  ): Promise<Record<string, unknown>> {
    const output = await this.hermes.run(["hephaestus", action, `--board=${this.slug}`, ...args]);
    const result = lastJsonLine(output) as Record<string, unknown> | undefined;
    if (result?.ok === true) return result;
    const reason =
      typeof result?.refused === "string"
        ? result.refused
        : typeof result?.outdated === "string"
          ? `Hermes code the plugin calls is missing (${result.outdated})`
          : output.trim().slice(-200);
    throw new Error(`${what} failed: ${reason}`);
  }

  async comment(id: string, text: string): Promise<void> {
    await this.kanban("comment", "--author=hephaestus", "--", id, text);
  }

  private kanban(...args: string[]): Promise<string> {
    return this.hermes.run(["kanban", "--board", this.slug, ...args]);
  }
}
