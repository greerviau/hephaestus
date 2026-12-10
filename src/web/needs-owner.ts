import type { ConfigVersion } from "../config/store.js";
import type { Environment } from "../t3/adapter.js";
import type { TrackedIssue } from "../factory/intake.js";
import type { ScriptProposal } from "../factory/script-proposals.js";
import type { Task, TaskStore } from "../factory/tasks.js";
import type { WorkerView } from "../workers/manager.js";
import { read, workerNeedsOwner, type FactoryPages, type Read } from "./factory.js";
import type { ShellCounts } from "./html.js";
import type { StoreReads } from "./http.js";
import { expiresIn, expiringSoon } from "./workers.js";
import { waitsOnTriage, treeTops } from "../factory/intake.js";

type Notification = ReturnType<TaskStore["notifications"]>[number];

/** The reads that what needs the owner comes from, narrowed to a project where they belong to one. */
interface OwnerSources {
  /** The project's escalated tasks. */
  tasks: Read<Task[]>;
  /** The project's factory-filed issues that wait for the owner outside Triage. */
  issues: Read<TrackedIssue[]>;
  /** The project's issues that wait on Triage. */
  outside: Read<TrackedIssue[]>;
  proposals: Read<ConfigVersion[]>;
  /** The project's script proposals that wait for the owner. */
  scripts: Read<ScriptProposal[]>;
  /** Notifications about no task or about one of the project's tasks. */
  notifications: Read<Notification[]>;
  /** Every worker, not only those whose next step is the owner's. */
  workers: Read<WorkerView[]>;
  /** T3's linked machines as last read, or none while T3 has not answered or cannot be reached. */
  environments: readonly Environment[];
}

/** A machine that needs the owner, with its problems, most severe first. */
export interface MachineProblem {
  id: string;
  label: string;
  lines: string[];
}

/** What waits for the owner. A part whose read failed is empty. */
export interface OwnerItems {
  tasks: Task[];
  /** Factory-filed issues that wait because their project was removed. */
  issues: TrackedIssue[];
  /** The top issue of each waiting issue tree, which Triage lists and Home sums up in one row. */
  outside: TrackedIssue[];
  proposals: ConfigVersion[];
  scripts: ScriptProposal[];
  machines: MachineProblem[];
  notifications: Notification[];
}

/**
 * Reads the sources for `project`, or for every project when it is
 * undefined. Config proposals and workers belong to the whole factory, so a
 * project leaves them as they are; a script proposal belongs to its project.
 */
export function ownerSources(
  factory: Pick<FactoryPages, "tasks" | "intake" | "store" | "scripts" | "workers">,
  project: string | undefined,
  environments: readonly Environment[],
  reads: Pick<StoreReads, "read"> = { read },
): OwnerSources {
  const inProject = (repo: string): boolean => project === undefined || repo === project;
  return {
    tasks: reads.read("tasks", () =>
      factory.tasks.list(["Escalated"]).filter((item) => inProject(item.repo)),
    ),
    issues: reads.read("issues", () =>
      factory.intake
        .issues(["awaiting-owner"])
        .filter((issue) => inProject(issue.repo) && !waitsOnTriage(issue)),
    ),
    outside: reads.read("issues", () =>
      factory.intake.waiting().filter((issue) => inProject(issue.repo)),
    ),
    proposals: reads.read("proposals", () => factory.store.draftProposals()),
    scripts: reads.read("script proposals", () =>
      (factory.scripts?.waiting() ?? []).filter((proposal) => inProject(proposal.repo)),
    ),
    notifications: reads.read("notifications", () => factory.tasks.notifications(project)),
    workers: reads.read("workers", () => factory.workers?.views() ?? []),
    environments,
  };
}

/** What the owner does next for a worker whose next step is theirs, as its row on Machines says it. */
function workerStep(view: WorkerView): string {
  if (view.tasks["claude-sign-in"]?.status === "running") {
    return `Paste the Claude setup token into the thread "Hephaestus: sign in Claude" on ${view.label} in T3.`;
  }
  if (view.tasks["codex-sign-in"]?.status === "running") {
    return "Approve the Codex sign-in code shown on the Machines page.";
  }
  // A missing sign-in reads as the worker's row on Machines names it.
  const missing = /^Sign in (Claude|Codex)\.$/.exec(view.blocker ?? "");
  return missing === null ? (view.blocker ?? "") : `${missing[1] ?? ""}: sign in.`;
}

/**
 * Each machine that needs the owner, once, with its problems most severe
 * first: an unreachable worker, then a T3 link about to expire, then the
 * worker's own step.
 */
function machineProblems(
  workers: readonly WorkerView[],
  environments: readonly Environment[],
  now: number,
): MachineProblem[] {
  const problems = new Map<string, MachineProblem>();
  const add = (id: string, label: string, line: string): void => {
    const entry = problems.get(id) ?? { id, label, lines: [] };
    entry.lines.push(line);
    problems.set(id, entry);
  };
  const enabled = new Set(workers.filter((view) => view.enabled).map((view) => view.environmentId));
  for (const environment of environments) {
    if (enabled.has(environment.environmentId) && !environment.reachable) {
      add(environment.environmentId, environment.label, "Unreachable.");
    }
  }
  for (const environment of environments) {
    if (!expiringSoon(environment, now)) continue;
    const left = expiresIn(environment, now);
    add(
      environment.environmentId,
      environment.label,
      left === "expired" ? "The T3 link expired." : `The T3 link ${left}.`,
    );
  }
  for (const view of workers.filter(workerNeedsOwner)) {
    const step = workerStep(view);
    if (step !== "") add(view.environmentId, view.label, step);
  }
  return [...problems.values()];
}

/**
 * Picks out of the sources what needs the owner. Home lists these, and the
 * sidebar counts them, so the two agree for any project. Machines T3 reports
 * on come from the same snapshot of T3's answer on both.
 */
export function ownerItems(sources: OwnerSources, now: number): OwnerItems {
  const tasks = sources.tasks.ok ? sources.tasks.value : [];
  return {
    tasks: tasks.filter((item) => item.stage === "Escalated" && item.escalatedTo === "owner"),
    issues: sources.issues.ok ? sources.issues.value : [],
    outside: treeTops(sources.outside.ok ? sources.outside.value : []),
    proposals: sources.proposals.ok ? sources.proposals.value : [],
    scripts: sources.scripts.ok ? sources.scripts.value : [],
    machines: machineProblems(
      sources.workers.ok ? sources.workers.value : [],
      sources.environments,
      now,
    ),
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
  const settings = items.proposals.length + items.scripts.length;
  const machines = items.machines.length;
  return {
    home: work + settings + machines,
    work,
    triage: items.outside.length,
    settings,
    machines,
  };
}
