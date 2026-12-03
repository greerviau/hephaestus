import type { ConfigVersion } from "../config/store.js";
import type { TrackedIssue } from "../factory/intake.js";
import type { Task, TaskStore } from "../factory/tasks.js";
import type { WorkerView } from "../workers/manager.js";
import { read, workerNeedsOwner, type FactoryPages, type Read } from "./factory.js";
import type { ShellCounts } from "./html.js";
import type { StoreReads } from "./http.js";
import { waitsOnTriage, treeTops } from "../factory/intake.js";

type Notification = ReturnType<TaskStore["notifications"]>[number];

/** The reads that what needs the owner comes from, narrowed to a project where they belong to one. */
export interface OwnerSources {
  /** The project's escalated tasks. */
  tasks: Read<Task[]>;
  issues: Read<TrackedIssue[]>;
  proposals: Read<ConfigVersion[]>;
  /** Notifications about no task or about one of the project's tasks. */
  notifications: Read<Notification[]>;
  /** Every worker, not only those whose next step is the owner's. */
  workers: Read<WorkerView[]>;
}

/** What waits for the owner. A part whose read failed is empty. */
export interface OwnerItems {
  tasks: Task[];
  /** Factory-filed issues that wait because their project was removed. */
  issues: TrackedIssue[];
  /** The top issue of each waiting issue tree, which Triage lists and Home sums up in one row. */
  outside: TrackedIssue[];
  proposals: ConfigVersion[];
  workers: WorkerView[];
  notifications: Notification[];
}

/**
 * Reads the sources for `project`, or for every project when it is
 * undefined. Proposals and workers belong to the whole factory, so a project
 * leaves them as they are.
 */
export function ownerSources(
  factory: Pick<FactoryPages, "tasks" | "intake" | "store" | "workers">,
  project: string | undefined,
  reads: Pick<StoreReads, "read"> = { read },
): OwnerSources {
  const inProject = (repo: string): boolean => project === undefined || repo === project;
  return {
    tasks: reads.read("tasks", () =>
      factory.tasks.list(["Escalated"]).filter((item) => inProject(item.repo)),
    ),
    issues: reads.read("issues", () =>
      factory.intake.issues(["awaiting-owner"]).filter((issue) => inProject(issue.repo)),
    ),
    proposals: reads.read("proposals", () => factory.store.draftProposals()),
    notifications: reads.read("notifications", () => factory.tasks.notifications(project)),
    workers: reads.read("workers", () => factory.workers?.views() ?? []),
  };
}

/**
 * Picks out of the sources what needs the owner. Home lists these, and the
 * sidebar counts them, so the two agree for any project. T3 links about to
 * expire are not here: only Home reads T3, because every page would have to
 * wait on it to count them.
 */
export function ownerItems(sources: OwnerSources): OwnerItems {
  const tasks = sources.tasks.ok ? sources.tasks.value : [];
  const issues = sources.issues.ok ? sources.issues.value : [];
  return {
    tasks: tasks.filter((item) => item.stage === "Escalated" && item.escalatedTo === "owner"),
    issues: issues.filter((issue) => !waitsOnTriage(issue)),
    outside: treeTops(issues.filter(waitsOnTriage)),
    proposals: sources.proposals.ok ? sources.proposals.value : [],
    workers: sources.workers.ok ? sources.workers.value.filter(workerNeedsOwner) : [],
    // An escalation is listed from its task's state; its notification stays in Activity.
    notifications: (sources.notifications.ok ? sources.notifications.value : []).filter(
      (item) => item.kind !== "escalation",
    ),
  };
}

/**
 * The sidebar's badges from what `ownerItems` finds. Home's badge is the sum
 * of Work's, Settings', and Machines', so nothing is counted twice; the issues
 * that wait on Triage have Triage's badge alone, and notices count toward
 * nothing.
 */
export function ownerCounts(items: OwnerItems): ShellCounts {
  const work = items.tasks.length + items.issues.length;
  const settings = items.proposals.length;
  const machines = items.workers.length;
  return {
    home: work + settings + machines,
    work,
    triage: items.outside.length,
    settings,
    machines,
  };
}
