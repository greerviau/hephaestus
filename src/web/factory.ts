import type { NewCommit } from "../version-check.js";
import type { UsageMonitor } from "../factory/usage.js";
import type { HostReadings, ServiceStates } from "../host-health.js";
import type { MetricHistory } from "./history.js";
import type { SelfUpdate } from "../self-update.js";
import type { FactoryModel } from "../hermes/factory-model.js";
import type { Messaging } from "../messaging.js";
import type { ConfigStore } from "../config/store.js";
import type { Analytics, Bucket } from "../factory/analytics.js";
import type { PlotResult, PlotSpec } from "../factory/plot.js";
import type { Task, TaskStore } from "../factory/tasks.js";
import type { FactoryMcp } from "../factory/mcp.js";
import type { PullRequestEvidence } from "../factory/pr-evidence.js";
import type { Intake, TrackedIssue } from "../factory/intake.js";
import type { Suggestions } from "../factory/suggestions.js";
import type { Audits } from "../factory/audit.js";
import type { ScheduledReports } from "../factory/reports.js";
import type { ScriptProposals } from "../factory/script-proposals.js";
import { PAST_CHECKS } from "../factory/gate.js";
import {
  MergeSettledError,
  checksPassedAtGate,
  parkRefusal,
  type Pipeline,
} from "../factory/pipeline.js";
import type { Stage } from "../hermes/board.js";
import { ENDED_STATUSES, type StoredThread, type ThreadEvents } from "../t3/events.js";
import type { WorkerManager, WorkerView } from "../workers/manager.js";
import type { EnvironmentSource } from "./workers.js";
import {
  backTo,
  buttonLink,
  callout,
  escapeHtml,
  externalLink,
  lookup,
  menu,
  postButton,
  statusText,
  when,
  type MenuItem,
  type Row,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import type { BackgroundDeploys } from "./deploys.js";
import { setTimeout as delay } from "node:timers/promises";
import { ADMIT_WAIT_MS, admissionsFor, type AdmissionState } from "./admissions.js";
import type { HandoffState } from "./handoffs.js";
import type { UpdateBranchSetting } from "../update-branch.js";

/** What the factory pages read and act on. */
export interface FactoryPages {
  /** The commit the service runs and the command that updates it, when the checkout can be read. */
  version?: () =>
    | {
        commit: string;
        /** The update branch on origin; main when absent. */
        branch?: string;
        behind?: number;
        upToDate?: boolean;
        missing?: boolean;
        /** The branch's commit on origin at the last check that worked. */
        tip?: string;
        /** When the last check that worked ended, as ISO 8601. */
        checkedAt?: string;
        commits?: readonly NewCommit[];
        command: string;
      }
    | undefined;
  /**
   * Fetches the update branch and compares it with the running commit, for the Update page's
   * Check for updates. Rejects with why when the check failed, keeping the last result.
   */
  checkForUpdates?: () => Promise<void>;
  /** The branch the update page checks and updates to, and how to change it. */
  updateBranch?: Pick<UpdateBranchSetting, "current" | "save">;
  /** Runs `update` for the update page; absent in tests that leave the page out. */
  updater?: Pick<SelfUpdate, "start" | "status">;
  /** Whether an update holds the update lock now. Cheap enough to ask on every page. */
  updating?: () => boolean;
  tasks: TaskStore;
  intake: Pick<
    Intake,
    | "issue"
    | "waiting"
    | "issues"
    | "approve"
    | "reject"
    | "fileIssue"
    | "commentOnIssue"
    | "tree"
    | "leaves"
    | "ancestors"
  >;
  /** The suggestion of each issue that waits on Triage, for Triage and Home; absent where the factory has none. */
  suggestions?: Pick<Suggestions, "enabled" | "state" | "suggestAgain" | "recordQuestion">;
  /** Where each project's audits stand, and Run now; absent where nothing runs audits. */
  audits?: Pick<Audits, "status" | "recent" | "request">;
  /** The project scripts proposed for the owner's approval; absent where nothing proposes them. */
  scripts?: Pick<ScriptProposals, "find" | "waiting" | "evidence" | "issue" | "approve" | "reject">;
  pipeline: Pick<
    Pipeline,
    | "paused"
    | "setPaused"
    | "pausedProjects"
    | "setProjectPaused"
    | "approveMerge"
    | "setHoldMerge"
    | "sendToLead"
    | "park"
    | "unpark"
    | "abandon"
    | "startsHaltedBecause"
    | "runningThreads"
  >;
  /** The shared accounts' latest usage reads and the reserve holds they put on new threads. */
  usage?: Pick<UsageMonitor, "usage" | "instances" | "holds" | "reserves">;
  events: ThreadEvents;
  mcp: Pick<FactoryMcp, "calls" | "evidence">;
  store: ConfigStore;
  analytics: (options: {
    repo?: string;
    days: number | "all";
    bucket: Bucket;
    zone: string;
  }) => Analytics;
  /** A chart builder's chart over the dashboard's period. */
  plot: (spec: PlotSpec & { days: number | "all" }) => PlotResult;
  workers?: Pick<WorkerManager, "views">;
  environments: EnvironmentSource;
  /** Deploys versions to every worker in the background; an approval starts one. */
  deploys?: BackgroundDeploys;
  /** The chat Hephaestus talks to the owner in; absent without the factory's Hermes. */
  messaging?: Pick<
    Messaging,
    | "ready"
    | "states"
    | "connect"
    | "disconnect"
    | "send"
    | "alertsOn"
    | "setAlerts"
    | "restart"
    | "setChannels"
  >;
  /** The scheduled reports, which the Reports tab lists and changes; absent, the tab has none. */
  reports?: Pick<ScheduledReports, "all" | "get" | "create" | "update" | "delete"> | undefined;
  /** Sets the factory Hermes's provider and model; absent without the factory's Hermes. */
  model?: Pick<
    FactoryModel,
    "ready" | "catalog" | "addKey" | "setModel" | "startDeviceLogin" | "deviceLogin"
  >;
  /** The config repo named on Config, as `owner/name`. */
  configRepo?: () => string | undefined;
  /** Names the config repo; without it the Config page shows the repo but cannot change it. */
  setConfigRepo?: (slug: string) => void;
  /** The factory Hermes root's default model, when one is set, for the setup checklist. */
  hermesModel?: () => string | undefined;
  /** GitHub reads for the Projects page: repo suggestions, and a check that a new repo is readable. */
  github?: { repos(): Promise<string[]>; canonicalName(repo: string): Promise<string> };
  /** The screenshots and evidence links on a task's PR, for the Proof section; absent in tests that leave it out. */
  evidence?: Pick<PullRequestEvidence, "list" | "image">;
  /** The host's numbers, for its row on Machines and its history page; absent, the host is not listed. */
  host?: () => HostReadings;
  /** What systemd says of Hephaestus's services, for the host's row. */
  services?: () => Promise<ServiceStates>;
  /** The host's and workers' resource samples, for the charts on Machines and the history pages. */
  metrics: MetricHistory;
  now?: () => number;
  /** How long a page waits for T3 before it shows that section as loading. */
  t3WaitMs?: number;
  /** How long Admit waits for the admission before it answers and lets it finish in the background. */
  admitWaitMs?: number;
  /** How long Send to lead waits for the handoff before it answers and lets it finish in the background. */
  sendWaitMs?: number;
}

/** Stages in the order work moves through them. */
export const ACTIVE_STAGES: readonly Stage[] = [
  "Admitted",
  "Queued",
  "Implementing",
  "Reviewing",
  "Merging",
  "Validating",
  "Reverting",
];
/**
 * A task with work under way, as Home and the Work page's In progress tab both list it: started,
 * not finished, not parked, and not waiting on the owner.
 */
export function underWay(item: Task): boolean {
  switch (item.stage) {
    case "Admitted":
    case "Queued":
    case "Parked":
    case "Done":
    case "Abandoned":
      return false;
    case "Escalated":
      return item.escalatedTo !== "owner";
    default:
      return true;
  }
}

/** Task stages the owner can abandon from, as the stage diagram allows. */
const ABANDONABLE: readonly Stage[] = [
  "Admitted",
  "Queued",
  "Implementing",
  "Reviewing",
  "Merging",
  "Escalated",
  "Parked",
];

export type Read<T> = { ok: true; value: T } | { ok: false };

/**
 * Runs a read against the store. A failure is logged and reported as
 * unreadable, so the page shows the error banner instead of the error text.
 */
export function read<T>(what: string, run: () => T): Read<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    console.error(`Reading ${what} for the dashboard failed`, error);
    return { ok: false };
  }
}

export const STORE_ERROR = callout(
  "err",
  "Hephaestus could not read its store",
  "Part of this page could not be loaded, so its actions are off. The service log has the error. Reload to try again.",
);

export function t3Error(reason: string): string {
  return callout(
    "err",
    "T3 could not be reached",
    escapeHtml(
      `Link expiry and worker state are unknown until T3 answers (${reason}). Reload to try again.`,
    ),
  );
}

/** Whether the worker's next step is the owner's: a sign-in, a failed deploy, a missing instance. */
export function workerNeedsOwner(view: WorkerView): boolean {
  return view.ownerStep;
}

export function shortSha(sha: string | null): string {
  return sha === null ? "" : sha.slice(0, 7);
}

/**
 * The name the pages give an internal stage. The merge gate is Testing until
 * the head commit's checks no longer hold the merge back, which only a task at
 * the gate can say; an event that records the move there is always Testing.
 */
export function stageName(stage: string, pastChecks = false): string {
  if (stage === "Merging") return pastChecks ? "Merging" : "Testing";
  return stage === "Validating" ? "Verifying" : stage;
}

/** The stage a task in progress is at, by the name the task page's tracker gives it. */
function taskStage(task: Task): string {
  return stageName(task.stage, checksPassedAtGate(task.waiting));
}

/**
 * What an escalated task's status says, named for what happens to it and
 * whether the owner must act, not for who holds it.
 */
export const NEEDS_DECISION = "Needs your decision";
export const REPLANNING = "Replanning";

/** The task's stage as status text. */
export function stagePill(task: Task): string {
  switch (task.stage) {
    case "Done":
      return statusText("done", "Done");
    case "Abandoned":
      return statusText("off", "Abandoned");
    case "Escalated":
      return task.escalatedTo === "owner"
        ? statusText("you", NEEDS_DECISION)
        : statusText("wait", REPLANNING);
    case "Reverting":
      return statusText("bad", "Reverting");
    case "Parked":
      return statusText("wait", "Parked");
    case "Admitted":
      return statusText("wait", task.deferReason === null ? "Admitted" : "Deferred");
    case "Queued":
      return statusText("wait", "Queued");
    default:
      return statusText(task.waiting === null ? "run" : "wait", taskStage(task));
  }
}

/** The dot between the parts of a row's second line, which a screen reader skips. */
export const DOT = ' <span aria-hidden="true">&middot;</span> ';

/**
 * The start of a task row's second line as safe HTML: "task N", the id briefs and deferral
 * notes use, then the repo. A task with no issue already shows its id in its title.
 */
export function taskHead(task: Task): string {
  const repo = escapeHtml(task.repo);
  return task.issueNumber === null ? repo : `task ${String(task.id)}${DOT}${repo}`;
}

export function taskLabel(task: Task): string {
  return `${task.issueNumber === null ? `Task ${String(task.id)}` : `#${String(task.issueNumber)}`} ${task.title}`;
}

export function issueUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/issues/${String(number)}`;
}

export function threadHref(thread: { environmentId: string; threadId: string }): string {
  return `/threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`;
}

export function isRunning(thread: StoredThread): boolean {
  return !ENDED_STATUSES.has(thread.status);
}

export function providerName(providerInstanceId: string): string {
  if (providerInstanceId === "hephaestus-claude") return "Claude";
  if (providerInstanceId === "hephaestus-codex") return "Codex";
  return providerInstanceId;
}

/** What the owner can do to a task in its current stage. */
interface TaskActions {
  approveMerge: boolean;
  sendToLead: boolean;
  /** Set aside until a re-alert time; only for a task that waits on the owner's answer. */
  park: boolean;
  /** Taken up again with the owner's answer. */
  unpark: boolean;
  abandon: boolean;
}

export function taskActions(task: Task): TaskActions {
  const withOwner = task.stage === "Escalated" && task.escalatedTo === "owner";
  return {
    approveMerge: withOwner && task.ownerAction !== null && task.headSha !== null,
    // A rollback stays with the owner; the lead's restart would rebuild the reverted work.
    sendToLead: withOwner && !task.reverting,
    park: parkRefusal(task) === undefined,
    unpark: task.stage === "Parked",
    abandon: ABANDONABLE.includes(task.stage),
  };
}

/** A page of its own that holds a form, with the place it returns to in its address. */
export function formHref(path: string, back: string): string {
  return `${path}?back=${encodeURIComponent(back)}`;
}

/** The button that approves the merge a task waits on, named for the PR it merges. Nothing when it waits on none. */
export function mergeButton(task: Task, back: string): string {
  if (!taskActions(task).approveMerge || task.headSha === null || task.ownerAction === null) {
    return "";
  }
  const revert = task.ownerAction === "revert-merge";
  return postButton(
    `/work/${String(task.id)}/approve-merge`,
    `Merge ${revert ? "revert PR" : "PR"} #${String(revert ? task.revertPr : task.prNumber)} at ${shortSha(task.headSha)}`,
    { fields: { headSha: task.headSha, action: task.ownerAction, back }, variant: "primary" },
  );
}

const CAUSES: readonly [prefix: string, cause: (rest: string) => string][] = [
  [
    PAST_CHECKS.escalationPath,
    (rest) => `Escalation path touched: ${rest} waits for your approval.`,
  ],
  [PAST_CHECKS.deployRequirements, (rest) => `Deploy requirements to approve: ${rest}.`],
  [PAST_CHECKS.deployUnparseable, (rest) => `Deploy requirements unreadable: ${rest}.`],
];

/** The short cause a merge the gate gives the owner names in the task page's callout title. */
const MERGE_CAUSES: readonly [prefix: string, cause: string][] = [
  [PAST_CHECKS.escalationPath, "escalation path touched"],
  [PAST_CHECKS.deployRequirements, "deploy requirements to approve"],
  [PAST_CHECKS.deployMissing, "no deploy requirements section"],
  [PAST_CHECKS.deployUnparseable, "deploy requirements unreadable"],
  [PAST_CHECKS.filesIncomplete, "file list incomplete"],
  [PAST_CHECKS.held, "you held it"],
  [PAST_CHECKS.ownerApproves, "the policy asks you"],
];

/** What a task that waits for the owner waits on, as the task page's callout names it. */
export function decisionTitle(task: Task): string {
  if (task.ownerQuestion) return "The lead has a question";
  if (task.ownerAction === null) return NEEDS_DECISION;
  const reason = task.reason ?? "";
  const cause = MERGE_CAUSES.find(([prefix]) => reason.startsWith(prefix))?.[1];
  return `${task.ownerAction === "revert-merge" ? "Revert" : "Merge"} waits for you${cause === undefined ? "" : `: ${cause}`}`;
}

/**
 * Why a task waits for the owner, cause first: the fact the owner decides on,
 * then what it waits for. A reason the gate words otherwise reads as it is.
 */
function causeLine(task: Task): string {
  const reason = (task.reason ?? "").trim();
  if (reason === "") return "Escalated to you.";
  if (task.ownerQuestion) return `Question from the lead: ${reason}`;
  for (const [prefix, cause] of CAUSES) {
    if (reason.startsWith(`${prefix}: `)) return cause(reason.slice(prefix.length + 2));
  }
  return asSentence(reason);
}

/** Text the pipeline recorded, as a sentence: capitalized, and ending in a stop. */
export function asSentence(text: string): string {
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return sentence === "" || /[.?!]$/.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * A task that waits for the owner, as Home and Work's Needs you list it: its
 * id, repo, and cause on one clamped line, and its owner actions.
 */
export function ownerTaskRow(item: Task, back: string, handoff?: HandoffState): Row {
  const failed = handoffFailedText(handoff);
  return {
    title: taskLabel(item),
    href: `/work/${String(item.id)}`,
    sub: `task ${String(item.id)} &middot; ${escapeHtml(item.repo)} &middot; ${escapeHtml(causeLine(item))}${failed === "" ? "" : `<br>${failed}`}`,
    clamp: true,
    aside: escalationActions(item, back, handoff),
  };
}

/** Tasks that wait for the owner in the order lists show them: a merge holds finished work back, so it leads. */
export function ownerTaskOrder(tasks: readonly Task[]): Task[] {
  return [...tasks].sort((a, b) => Number(b.ownerAction !== null) - Number(a.ownerAction !== null));
}

/** The line that says a Send to lead the owner pressed failed, for under the task's reason. */
export function handoffFailedText(handoff: HandoffState | undefined): string {
  return handoff === "failed"
    ? `${statusText("bad", "Sending to the lead failed")} The service log has the error.`
    : "";
}

/**
 * Owner actions for a task escalated to the owner, as shown in lists: one
 * button, and the rest in a menu. The actions that need typed text are links
 * to their own pages, because a list page reloads and would drop the text.
 * None while a Send to lead runs, so nothing acts on the task meanwhile.
 */
function escalationActions(item: Task, back: string, handoff?: HandoffState): string {
  if (handoff === "sending") return statusText("run", "Sending to lead");
  const actions = taskActions(item);
  const id = String(item.id);
  const lead = { label: "Send to lead", href: formHref(`/work/${id}/lead`, back) };
  const abandon = { label: "Abandon", href: formHref(`/work/${id}/abandon`, back) };
  const rest: MenuItem[] = [];
  if (actions.park) rest.push({ label: "Park", href: formHref(`/work/${id}/park`, back) });
  let primary = mergeButton(item, back);
  if (primary !== "") {
    if (actions.sendToLead) rest.push(lead);
    if (actions.abandon) rest.push(abandon);
  } else if (actions.sendToLead) {
    // Merge is the one primary in a list; sending back to the lead is not the default answer.
    primary = buttonLink(lead.href, lead.label);
    if (actions.abandon) rest.push(abandon);
  } else if (actions.abandon) {
    primary = buttonLink(abandon.href, abandon.label, { variant: "danger" });
  }
  return primary + menu(rest);
}

/**
 * A factory-filed issue whose project was removed, as a list row: its number and title link to
 * GitHub, with its repo, who filed it and when underneath. Adding the project back does not admit
 * it, so Admit stays beside Reject. `admission` is where an Admit the owner sent stands.
 */
export function heldIssueRow(
  issue: TrackedIssue,
  back: string,
  now: number,
  admission?: AdmissionState,
): Row {
  const label = `#${String(issue.number)} ${issue.title}`;
  const failed =
    admission === "failed"
      ? `<br>${statusText("bad", `Admitting #${String(issue.number)} failed`)} The service log has the error.`
      : "";
  const filed = issue.filedBy === "owner" ? "requested by you" : "filed by the factory";
  return {
    title: label,
    titleHtml: externalLink(issueUrl(issue.repo, issue.number), label),
    sub: `${escapeHtml(issue.repo)} &middot; ${filed} ${when(issue.createdAt, now)} &middot; project removed, <a href="/projects">add it back</a>${failed}`,
    aside: issueActions(issue, back, admission),
  };
}

/** The buttons that admit or reject an issue that waits for the owner; none while an admission runs. */
function issueActions(issue: TrackedIssue, back: string, admission?: AdmissionState): string {
  if (admission === "admitting") return statusText("run", `Admitting #${String(issue.number)}`);
  const fields = { repo: issue.repo, number: String(issue.number), back };
  return (
    postButton("/work/issues/admit", "Admit", { fields, variant: "primary" }) +
    postButton("/work/issues/reject", "Reject", { fields })
  );
}

/** What each running thread of a task is: its job, worker, and provider. */
export function runningThreads(threads: StoredThread[], labels: Map<string, string>): string[] {
  return threads
    .filter(isRunning)
    .map(
      (thread) =>
        `${thread.kind === "review" ? "Review" : "Implement"} on ${labels.get(thread.environmentId) ?? thread.environmentId}, ${providerName(thread.providerInstanceId)}`,
    );
}

/** Results of owner actions, shown as a banner on the page the action returns to. */
const NOTICES: Record<string, { kind: "err" | "info"; title: string; text: string }> = {
  paused: {
    kind: "info",
    title: "The factory is paused",
    text: "No factory thread starts or resumes until you resume it. Running threads finish.",
  },
  resumed: {
    kind: "info",
    title: "The factory is running",
    text: "Tasks start and resume as caps allow. A project paused on its own stays paused.",
  },
  "project-paused": {
    kind: "info",
    title: "The project is paused",
    text: "No factory thread starts or resumes for its tasks until you resume it. Running threads finish, and other projects keep running.",
  },
  "project-resumed": {
    kind: "info",
    title: "The project is running",
    text: "Its tasks start and resume as caps allow.",
  },
  "project-pause-failed": {
    kind: "err",
    title: "Nothing was paused or resumed",
    text: "That repo is not a factory project, or Hephaestus could not record the change.",
  },
  "merge-approved": {
    kind: "info",
    title: "Merge approved",
    text: "The task goes back through the merge gate at the commit you approved.",
  },
  "merge-refused": {
    kind: "err",
    title: "The merge was not approved",
    text: "The task is no longer waiting for your approval of that commit. The page shows its current state.",
  },
  "sent-to-lead": {
    kind: "info",
    title: "Sent to the lead",
    text: "The lead picks the task up with your note.",
  },
  "sending-to-lead": {
    kind: "info",
    title: "Sending the task to the lead",
    text: "The lead gets your note in a moment. Until then the page shows the task as sending.",
  },
  "send-failed": {
    kind: "err",
    title: "The task was not sent to the lead",
    text: "It is no longer escalated, or the Hermes board could not be updated. The service log has the error.",
  },
  abandoned: { kind: "info", title: "Task abandoned", text: "No more threads start for it." },
  parked: {
    kind: "info",
    title: "Task parked",
    text: "It waits under Parked, with its branch and PR kept, and comes back to you when its time is up.",
  },
  "park-failed": {
    kind: "err",
    title: "The task was not parked",
    text: "It no longer waits on your answer. The page shows its current state.",
  },
  unparked: {
    kind: "info",
    title: "Task resumed",
    text: "The work goes on with your answer.",
  },
  "unpark-failed": {
    kind: "err",
    title: "The task was not resumed",
    text: "It is no longer parked, or a step failed. The service log has the error.",
  },
  "merge-validating": {
    kind: "info",
    title: "The PR has already merged",
    text: "Hephaestus made the merge, whose reply was lost. The task was not sent back; the merge step will validate the merge.",
  },
  "merge-foreign": {
    kind: "info",
    title: "The PR has already merged",
    text: "Someone merged it outside Hephaestus, so the task is done and was not sent back.",
  },
  "merge-unclear": {
    kind: "err",
    title: "The PR has already merged",
    text: "Hephaestus could not yet read whose merge it was, so the task was not sent back. Try again shortly.",
  },
  "abandon-failed": {
    kind: "err",
    title: "The task was not abandoned",
    text: "Its stage no longer allows it. The page shows its current state.",
  },
  admitted: { kind: "info", title: "Issue admitted", text: "It has a task now." },
  "merge-held": {
    kind: "info",
    title: "Merge held for your approval",
    text: "The task's PR waits for you on Home before it merges, whatever the project's policy.",
  },
  "merge-hold-cleared": {
    kind: "info",
    title: "Merge hold cleared",
    text: "The task's PR merges under the project's policy again.",
  },
  "merge-hold-failed": {
    kind: "err",
    title: "The merge hold was not changed",
    text: "The task is done or abandoned. The page shows its current state.",
  },
  "issue-text-accepted": {
    kind: "info",
    title: "New issue text accepted",
    text: "Threads that start from now on get the issue's text as the page showed it.",
  },
  "issue-text-refused": {
    kind: "err",
    title: "The new issue text was not accepted",
    text: "The issue changed again, or the task's kept text already matches it. The page shows its current state.",
  },
  admitting: {
    kind: "info",
    title: "Admitting the issue",
    text: "It gets a task in a moment. Until then the page shows it as admitting.",
  },
  "admit-failed": {
    kind: "err",
    title: "The issue was not admitted",
    text: "GitHub could not confirm that the issue is still open. The service log has the error.",
  },
  rejected: { kind: "info", title: "Issue rejected", text: "The factory will not work on it." },
  "rejected-several": {
    kind: "info",
    title: "Issues rejected",
    text: "The factory will not work on them.",
  },
  "rejected-some": {
    kind: "err",
    title: "Some issues were not rejected",
    text: "They no longer wait for you, or Hephaestus could not record the change; the service log has the error. The others are rejected.",
  },
  "reject-failed": {
    kind: "err",
    title: "The issue was not rejected",
    text: "It no longer waits for you, or Hephaestus could not record the change. The service log has the error.",
  },
  "admitted-some": {
    kind: "err",
    title: "Some issues were not admitted",
    text: "The page marks each one whose admission failed, and the service log has the error. The others have tasks, or get them in a moment.",
  },
  "admitted-several": { kind: "info", title: "Issues admitted", text: "Each has a task now." },
  "admitting-several": {
    kind: "info",
    title: "Admitting the issues",
    text: "They get tasks in a moment. Until then the page shows them as admitting.",
  },
  "suggesting-again": {
    kind: "info",
    title: "Suggesting again",
    text: "Hephaestus reads the issue and its comments again. The page shows the new suggestion when it is ready.",
  },
  "suggestions-off": {
    kind: "err",
    title: "Suggestions are off",
    text: "Turn them on in Settings, on the Factory tab, to get a suggestion for each issue.",
  },
  asked: {
    kind: "info",
    title: "Question posted",
    text: "It is a comment on the issue now. The issue stays here, marked Asked, until someone answers.",
  },
  "ask-empty": {
    kind: "err",
    title: "Nothing was posted",
    text: "The question was empty. Write the question, then post it.",
  },
  "ask-failed": {
    kind: "err",
    title: "The question may not be posted",
    text: "GitHub refused the comment or did not answer. Check the issue on GitHub before you post it again. The service log has the error.",
  },
  "ask-stale": {
    kind: "err",
    title: "Nothing was posted",
    text: "The question was already posted, or the suggestion changed since the page showed it. Read the issue again before you ask.",
  },
  "ask-too-long": {
    kind: "err",
    title: "Nothing was posted",
    text: "The question is longer than GitHub takes in one comment. Shorten it, then post it.",
  },
  "triage-none": {
    kind: "err",
    title: "No issue was chosen",
    text: "None of the issues chosen still waits for you. Select the issues to admit or reject.",
  },
  "issue-filed": {
    kind: "info",
    title: "Issue filed and admitted",
    text: "It has a task. The lead queues it or defers it, and it starts when its turn in the queue comes.",
  },
  "issue-waiting": {
    kind: "info",
    title: "Issue filed, and waiting for you",
    text: "The project was removed while the issue was filed, so it was not admitted. Add the project back on Projects to work on it, or reject the issue.",
  },
  dismissed: { kind: "info", title: "Notice dismissed", text: "Activity keeps it as a record." },
  "dismissed-all": {
    kind: "info",
    title: "Notices dismissed",
    text: "Activity keeps them as a record.",
  },
  "audit-queued": {
    kind: "info",
    title: "Run queued",
    text: "The audit runs within a minute, or after the run in progress ends. Its schedule stays as it is.",
  },
  "audit-already-queued": {
    kind: "info",
    title: "Already queued",
    text: "A run of this audit already waits for its turn, so nothing was added.",
  },
  "audit-running": {
    kind: "info",
    title: "Already running",
    text: "A run of this audit is in progress, so nothing was added.",
  },
  "audit-unknown": {
    kind: "err",
    title: "Nothing was queued",
    text: "The config in force has no such audit. Save and deploy the audit, then run it.",
  },
  "action-failed": {
    kind: "err",
    title: "That did not work",
    text: "Hephaestus could not record the change. The service log has the error.",
  },
};

/** The banner for `?notice=` after an action, or nothing. */
export function notice(url: URL): string {
  const found = lookup(NOTICES, url.searchParams.get("notice"));
  return found === undefined ? "" : callout(found.kind, found.title, escapeHtml(found.text));
}

/** One notice by its key, for a page rendered straight from a post. */
export function noticeFor(key: NoticeKey): string {
  const found = lookup(NOTICES, key);
  return found === undefined ? "" : callout(found.kind, found.title, escapeHtml(found.text));
}

export type NoticeKey = keyof typeof NOTICES;

export function withNotice(path: string, key: NoticeKey): string {
  return `${path}${path.includes("?") ? "&" : "?"}notice=${key}`;
}

/** The current page path with its query, for forms that return here. */
export function here(url: URL): string {
  const query = new URLSearchParams(url.searchParams);
  query.delete("notice");
  const rest = query.toString();
  return rest === "" ? url.pathname : `${url.pathname}?${rest}`;
}

/**
 * The notice for an owner action that threw. A merge that settled meanwhile
 * says where the task went, which is not a failure of the action's own work;
 * anything else is logged and shown as `failed`, never as its text.
 */
export function failureNotice(error: unknown, failed: NoticeKey): NoticeKey {
  if (error instanceof MergeSettledError) {
    return error.stage === "Merging"
      ? "merge-validating"
      : error.stage === "Done"
        ? "merge-foreign"
        : "merge-unclear";
  }
  console.error("A dashboard action failed", error);
  return failed;
}

/**
 * Runs an owner action and returns to the page it came from with a notice.
 * Errors are logged and shown as a fixed notice, never as their text.
 */
async function act(
  context: RouteContext,
  fallback: string,
  run: (fields: URLSearchParams) => Promise<unknown>,
  done: NoticeKey,
  failed: NoticeKey,
): Promise<void> {
  const fields = await context.form();
  if (fields === undefined) return;
  const back = backTo(fields.get("back"), fallback);
  try {
    await run(fields);
  } catch (error) {
    redirect(context.response, withNotice(back, failureNotice(error, failed)));
    return;
  }
  redirect(context.response, withNotice(back, done));
}

function issueFields(fields: URLSearchParams): { repo: string; number: number } {
  const repo = text(fields, "repo");
  const number = Number(text(fields, "number"));
  if (!Number.isInteger(number)) throw new Error("The issue number is not a number.");
  return { repo, number };
}

/**
 * Admits an issue for the owner. Admission reads GitHub and the Hermes board,
 * so the request waits only a moment for it: one that ends by then says how,
 * and a slower one goes on in the background while the pages show the issue
 * as admitting. An issue that no longer waits for the owner is refused at once.
 */
async function admitIssue(context: RouteContext, factory: FactoryPages): Promise<void> {
  const fields = await context.form();
  if (fields === undefined) return;
  const back = backTo(fields.get("back"), "/work");
  let notice: NoticeKey;
  try {
    const { repo, number } = issueFields(fields);
    const issue = factory.intake.issue(repo, number);
    if (issue === undefined || issue.state === "rejected") {
      throw new Error(`${repo}#${String(number)} is not waiting for you.`);
    }
    const admissions = admissionsFor(factory.intake);
    const ended = await Promise.race([
      admissions.start(repo, number),
      delay(factory.admitWaitMs ?? ADMIT_WAIT_MS),
    ]);
    // A failure the notice reports needs no second word on the row.
    if (ended === false) admissions.forget(repo, number);
    notice = ended === undefined ? "admitting" : ended ? "admitted" : "admit-failed";
  } catch (error) {
    notice = failureNotice(error, "admit-failed");
  }
  redirect(context.response, withNotice(back, notice));
}

function text(fields: URLSearchParams, name: string): string {
  const value = fields.get(name)?.trim() ?? "";
  if (value === "") throw new Error(`The ${name} is empty.`);
  return value;
}

/**
 * Owner actions on the factory that need no typed input, shared by every page
 * that offers them. The ones with a form of their own are in `work.ts`.
 */
export function factoryActionRoutes(factory: FactoryPages): Route[] {
  const { pipeline, intake, tasks } = factory;
  return [
    {
      method: "POST",
      path: /^\/factory\/(pause|resume)$/,
      handle: (context) => {
        const pause = context.params[0] === "pause";
        return act(
          context,
          "/",
          () => {
            pipeline.setPaused(pause);
            return Promise.resolve();
          },
          pause ? "paused" : "resumed",
          "action-failed",
        );
      },
    },
    {
      method: "POST",
      path: /^\/factory\/project\/(pause|resume)$/,
      handle: (context) => {
        const pause = context.params[0] === "pause";
        return act(
          context,
          "/projects",
          (fields) => {
            pipeline.setProjectPaused(text(fields, "repo"), pause);
            return Promise.resolve();
          },
          pause ? "project-paused" : "project-resumed",
          "project-pause-failed",
        );
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/approve-merge$/,
      handle: (context) => {
        const id = Number(context.params[0]);
        return act(
          context,
          `/work/${String(id)}`,
          (fields) => {
            const action = text(fields, "action");
            if (action !== "merge" && action !== "revert-merge") {
              throw new Error("Unknown merge action.");
            }
            return pipeline.approveMerge(id, text(fields, "headSha"), action);
          },
          "merge-approved",
          "merge-refused",
        );
      },
    },
    {
      method: "POST",
      path: /^\/work\/issues\/admit$/,
      handle: (context) => admitIssue(context, factory),
    },
    {
      method: "POST",
      path: /^\/work\/issues\/reject$/,
      handle: (context) =>
        act(
          context,
          "/work",
          async (fields) => {
            const { repo, number } = issueFields(fields);
            await intake.reject(repo, number);
          },
          "rejected",
          "action-failed",
        ),
    },
    {
      method: "POST",
      path: /^\/notifications\/(\d+)\/dismiss$/,
      handle: (context) => {
        const id = Number(context.params[0]);
        return act(
          context,
          "/",
          () => {
            tasks.dismissNotification(id);
            return Promise.resolve();
          },
          "dismissed",
          "action-failed",
        );
      },
    },
    {
      method: "POST",
      path: /^\/notifications\/dismiss-all$/,
      handle: (context) =>
        act(
          context,
          "/",
          (fields) => {
            // Only the notices the page showed: one that arrived since stays.
            for (const id of fields.getAll("id")) {
              if (/^\d+$/.test(id)) tasks.dismissNotification(Number(id));
            }
            return Promise.resolve();
          },
          "dismissed-all",
          "action-failed",
        ),
    },
  ];
}
