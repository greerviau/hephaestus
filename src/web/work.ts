import {
  CHANGES_REQUESTED_DETAIL,
  MERGE_CONFLICT_DETAIL,
  ROUNDS_RAN_OUT,
  changedIssueText,
  issueTextDigest,
  type AdvisoryFindings,
  type NotFixed,
  type ReviewResult,
  type Task,
  type TaskEvent,
} from "../factory/tasks.js";
import { treeTops, waitsOnTriage, type TreeLeaf } from "../factory/intake.js";
import {
  DEFAULT_PARK_HOURS,
  VALIDATION_FAILED,
  checksPassedAtGate,
  MergeSettledError,
  escalationReason,
  OWNER_ABANDONED,
  parkRefusal,
} from "../factory/pipeline.js";
import type { Stage } from "../hermes/board.js";
import type { StoredThread } from "../t3/events.js";
import {
  STORE_ERROR,
  asSentence,
  decisionTitle,
  taskActions,
  taskLabel,
  failureNotice,
  handoffFailedText,
  formHref,
  heldIssueRow,
  here,
  isRunning,
  issueUrl,
  mergeButton,
  notice,
  ownerTaskOrder,
  ownerTaskRow,
  providerName,
  read,
  runningThreads,
  shortSha,
  stageName,
  stagePill,
  threadHref,
  withNotice,
  underWay,
  type FactoryPages,
  NEEDS_DECISION,
  REPLANNING,
  type NoticeKey,
  type Read,
} from "./factory.js";
import { prUrl } from "../factory/github.js";
import { ADMITTING_RELOAD_SECONDS, admissionsFor } from "./admissions.js";
import {
  SEND_WAIT_MS,
  SENDING_RELOAD_SECONDS,
  handoffsFor,
  type HandoffState,
} from "./handoffs.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  backTo,
  buttonLink,
  callout,
  calloutHtml,
  empty,
  escapeHtml,
  externalLink,
  fold,
  gridRowList,
  icon,
  input,
  lookup,
  menu,
  postButton,
  rowList,
  rowTitle,
  saveBar,
  section,
  select,
  statusText,
  tabSelect,
  tabs,
  textarea,
  when,
  wrapAtSpaces,
  type Crumb,
  type GridColumn,
  type Row,
} from "./html.js";
import { dayIn } from "../time.js";
import { zoneOf } from "./times.js";
import { holdStrips } from "./usage.js";
import { evidenceRoutes, evidenceRow, evidenceScript } from "./evidence.js";
import { redirect, type Route, type RouteContext } from "./http.js";

/** How often Work, the task page, and the transcript reload, so they follow the factory. */
const RELOAD_SECONDS = 10;
const MAX_TITLE = 256;
const MAX_DETAILS = 10_000;
/** The longest note for the lead, and the longest reason to abandon. */
const MAX_NOTE = 2000;
const DOT = ' <span aria-hidden="true">&middot;</span> ';

function threadStatus(thread: StoredThread): string {
  if (isRunning(thread)) {
    return statusText("run", thread.status === "starting" ? "Starting" : "Running");
  }
  if (thread.status === "completed") return statusText("done", "Completed");
  if (thread.status === "unavailable") return statusText("off", "Unavailable");
  return statusText("bad", thread.status.replace("_", " "));
}

/** The details the pipeline records when it sends a task back to Implementing as one more round. */
const SENT_BACK: Record<string, string> = {
  [CHANGES_REQUESTED_DETAIL]: "Changes requested",
  [MERGE_CONFLICT_DETAIL]: "Merge conflict",
};

function isSentBack(event: TaskEvent): boolean {
  return event.kind === "stage:Implementing" && lookup(SENT_BACK, event.detail) !== undefined;
}

const EVENT_TITLES: Record<string, string> = {
  "escalated:lead": "Sent for replanning",
  "escalated:owner": NEEDS_DECISION,
  held: "Put on hold on the Hermes board",
  "lead-run:failed": "Planning run failed",
  answered: "Your answer",
  admitted: "Admitted",
  deferred: "Deferred by the lead",
  undeferred: "No longer deferred",
  "queue:moved": "Moved in the queue",
  error: "Error",
  waiting: "Waiting",
  "thread:implement": "Implement thread started",
  "thread:resume": "Implement thread resumed",
  "thread:followed": "Thread read from T3 again",
  "thread:review": "Review thread started",
  "issue-text": "Accepted the issue's new text",
  "limit:resumed": "Thread resumed after the usage limit",
  "limit:continued": "Thread continued after the usage limit",
  "limit:switched": "Thread moved to another model after the usage limit",
  "merge-refused": "GitHub refused the merge",
  "foreign-merge": "Merged outside Hephaestus",
};

export function eventTitle(event: TaskEvent): string {
  if (isSentBack(event)) return "Sent back to Implementing";
  if (event.kind === "hold-merge") {
    return event.detail === "on" ? "Merge held for your approval" : "Merge hold cleared";
  }
  if (event.kind === "stage:Escalated") {
    return event.detail.startsWith("to the owner: ") ? NEEDS_DECISION : "Sent for replanning";
  }
  if (event.kind.startsWith("stage:")) {
    return `Moved to ${stageName(event.kind.slice("stage:".length))}`;
  }
  return lookup(EVENT_TITLES, event.kind) ?? event.kind;
}

export function isBad(event: TaskEvent): boolean {
  return (
    event.kind === "error" ||
    event.kind === "stage:Escalated" ||
    event.kind === "stage:Reverting" ||
    event.kind === "escalated:owner" ||
    event.kind === "lead-run:failed" ||
    isSentBack(event)
  );
}

/** What an event says on a page. An error's stored text can carry upstream output, so it is not shown. */
export function eventDetail(event: TaskEvent): string {
  if (event.kind === "error") return "A step failed; the service log has the error.";
  // The title already says where the escalation went.
  return event.kind === "stage:Escalated" ? escalationReason(event.detail) : event.detail;
}

function sha(value: string): string {
  return `<code title="${escapeHtml(value)}">${shortSha(value)}</code>`;
}

/** Text the pipeline recorded, as HTML, with each full commit SHA in the short form the page uses. */
function withShortShas(text: string): string {
  return escapeHtml(text).replace(/\b[0-9a-f]{40}\b/g, sha);
}

/** What a History line names an event: the stage it moved to, or what happened, and its tone. */
function historyWhat(event: TaskEvent): { what: string; tone: string } {
  if (isSentBack(event)) return { what: "Sent back", tone: "bad" };
  if (event.kind === "stage:Escalated") {
    return event.detail.startsWith("to the owner: ")
      ? { what: "Needs you", tone: "you" }
      : { what: REPLANNING, tone: "" };
  }
  if (event.kind.startsWith("stage:")) {
    const stage = event.kind.slice("stage:".length);
    const tone =
      stage === "Reverting" ? "bad" : stage === "Abandoned" || stage === "Parked" ? "off" : "";
    return { what: stageName(stage), tone };
  }
  if (event.kind === "escalated:owner") return { what: "Needs you", tone: "you" };
  return { what: eventTitle(event), tone: isBad(event) ? "bad" : "" };
}

/**
 * A task's events, newest first, one line each. When any falls on another day
 * than today in the viewer's zone, the time column is wide enough for dates.
 */
function history(events: TaskEvent[], now: number, zone: string): string {
  const today = dayIn(now, zone);
  const dated = events.some((event) => dayIn(event.at, zone) !== today);
  return `<ul class="hist${dated ? " dated" : ""}">${[...events]
    .reverse()
    .map((event) => {
      const { what, tone } = historyWhat(event);
      const note = eventDetail(event);
      return `<li><span class="tm">${when(event.at, now)}</span><span><span class="what${tone === "" ? "" : ` t-${tone}`}">${escapeHtml(what)}</span>${note === "" ? "" : `<span class="note">${withShortShas(note)}</span>`}</span></li>`;
    })
    .join("")}</ul>`;
}

function isFinished(item: Task): boolean {
  return item.stage === "Done" || item.stage === "Abandoned";
}

function needsOwner(item: Task): boolean {
  return item.stage === "Escalated" && item.escalatedTo === "owner";
}

function isParked(item: Task): boolean {
  return item.stage === "Parked";
}

/** When a parked task comes back to the owner, in the viewer's zone, and why it waits on them. */
function parkHtml(item: Task, now: number): string {
  const until =
    item.deferUntil === null
      ? "comes back to you on the next pass"
      : `comes back to you ${when(item.deferUntil, now)}`;
  return item.reason === null ? until : `${until}. ${escapeHtml(item.reason)}`;
}

/** The re-alert times the park form offers, in hours, with a day first chosen. */
const PARK_HOURS: readonly (readonly [string, string])[] = [
  ["1", "In 1 hour"],
  ["4", "In 4 hours"],
  [String(DEFAULT_PARK_HOURS), "In 1 day"],
  ["72", "In 3 days"],
  ["168", "In 1 week"],
];

/** Admitted or queued: no thread has started for it yet. */
function waitingToStart(item: Task): boolean {
  return item.stage === "Admitted" || item.stage === "Queued";
}

/** 1st, 2nd, 3rd, 4th, ..., 11th, 12th, 13th, 21st. */
function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
  return `${String(n)}${suffix}`;
}

/** Why a deferred task waits, as the lead gave it. */
function deferText(item: Task): string {
  const until =
    item.deferAfter === null
      ? "Until a task finishes"
      : `Until task ${String(item.deferAfter)} is finished`;
  return `${until}: ${item.deferReason ?? ""}`;
}

/** Each queued task's place in the queue, 1 first. */
function queuePlaces(factory: FactoryPages): Map<number, number> {
  return new Map(factory.tasks.queue().map((item, index) => [item.id, index + 1]));
}

function times(count: number): string {
  return `${String(count)} ${count === 1 ? "time" : "times"}`;
}

type TabName = "needs" | "queue" | "active" | "parked" | "finished" | "all";

const TAB_NAMES: readonly TabName[] = ["needs", "queue", "active", "parked", "finished", "all"];

const TAB_LABELS: Record<TabName, string> = {
  needs: "Needs you",
  queue: "Queue",
  active: "In progress",
  parked: "Parked",
  finished: "Finished",
  all: "All",
};

function tabHref(tab: TabName): string {
  return tab === "active" ? "/work" : `/work?tab=${tab}`;
}

/** Finished and All show this many rows, and this many more each time the owner asks. */
const PAGE_ROWS = 25;

/** Parts of a row's second line, as safe HTML, without the empty ones. */
function subline(...parts: string[]): string {
  return parts.filter((part) => part !== "").join(DOT);
}

/** The task id briefs and deferral notes call "task N"; a task with no issue already shows it in its title. */
function taskId(item: Task): string {
  return item.issueNumber === null ? "" : `task ${String(item.id)}`;
}

/** What a phone adds to a row's second line, since it has no PR or time column. */
function phoneExtras(item: Task, now: number): string {
  const pr = item.prNumber === null ? "" : `PR #${String(item.prNumber)}`;
  return `<span class="show-m-i at-spaces">${DOT}${subline(pr, when(item.updatedAt, now))}</span>`;
}

/** The lines under a row's title: its id and repo, then what it says about the task. */
function rowSub(item: Task, why: string, now: number): string {
  const head = subline(escapeHtml(taskId(item)), escapeHtml(item.repo));
  const extras = phoneExtras(item, now);
  return why === "" ? head + extras : `${head}<span class="line">${why}${extras}</span>`;
}

interface TaskGrid {
  /** The headers after Task, which is first, and their template. */
  stage: string;
  time: string;
  /** Safe HTML after "Task" in its header. */
  taskHead?: string;
  /** Safe HTML of what a row says after its id and repo. */
  why: (item: Task) => string;
  /** The stage cell; the task's stage when absent. */
  pill?: (item: Task) => string;
}

/** Tasks in columns, each row a link to its task: Task, its stage or outcome, PR, and a time. */
function taskGrid(items: readonly Task[], grid: TaskGrid, now: number): string {
  return gridRowList(
    [
      {
        label: "Task",
        ...(grid.taskHead === undefined
          ? {}
          : { labelHtml: `Task <span class="muted">&middot; ${grid.taskHead}</span>` }),
      },
      { label: grid.stage },
      { label: "PR", className: "c-pr muted" },
      { label: grid.time, right: true, className: "muted" },
    ],
    items.map((item) => ({
      href: `/work/${String(item.id)}`,
      cells: [
        rowTitle(taskLabel(item), rowSub(item, grid.why(item), now)),
        (grid.pill ?? stagePill)(item),
        item.prNumber === null ? "-" : `#${String(item.prNumber)}`,
        when(item.updatedAt, now),
      ],
    })),
  );
}

/** How a finished task ended, for the line under its title. */
function outcome(item: Task): string {
  if (item.revertPr !== null) return "merged, then reverted";
  if (item.stage === "Done") {
    return item.mergeSha === null ? "merged" : `merged as ${shortSha(item.mergeSha)}`;
  }
  return item.reason ?? "";
}

/** Finished or All: newest first, `shown` rows of them, with a link to more past that. */
function pagedGrid(
  items: readonly Task[],
  tab: "finished" | "all",
  shown: number,
  now: number,
  none: string,
): string {
  if (items.length === 0) return empty(none);
  const sorted = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
  const rest = sorted.length - shown;
  const grid = taskGrid(
    sorted.slice(0, shown),
    tab === "finished"
      ? {
          stage: "Outcome",
          time: "Finished",
          why: (item) => escapeHtml(outcome(item)),
          // A merge that was reverted ended badly, whatever stage closed the task.
          pill: (item) =>
            item.revertPr === null ? stagePill(item) : statusText("bad", "Reverted"),
        }
      : { stage: "Stage", time: "Updated", why: () => "" },
    now,
  );
  const more =
    rest <= 0
      ? ""
      : `<p><a class="more-link" href="${escapeHtml(`/work?tab=${tab}&rows=${String(shown + PAGE_ROWS)}`)}">Show ${String(Math.min(rest, PAGE_ROWS))} more</a></p>`;
  return grid + more;
}

/** Why a deferred task waits, with the task it waits on linked. */
function deferHtml(item: Task, byId: ReadonlyMap<number, Task>): string {
  const after = item.deferAfter === null ? undefined : byId.get(item.deferAfter);
  const issue =
    after?.issueNumber === undefined || after.issueNumber === null
      ? ""
      : ` (#${String(after.issueNumber)})`;
  const until =
    item.deferAfter === null
      ? "until a task finishes"
      : `until <a href="/work/${String(item.deferAfter)}">task ${String(item.deferAfter)}</a>${issue} is finished`;
  return item.deferReason === null ? until : `${until}: ${escapeHtml(item.deferReason)}`;
}

/** One group of the Queue tab, with a Why it waits column when `why` is given. */
function queueGroup(
  title: string,
  note: string | undefined,
  items: readonly Task[],
  label: (item: Task) => string,
  why: ((item: Task) => string) | undefined,
  now: number,
  phoneCause?: (item: Task) => string,
): string {
  if (items.length === 0) return "";
  const columns: GridColumn[] = [
    { label: "Task" },
    ...(why === undefined ? [] : [{ label: "Why it waits", className: "hide-m" }]),
    { label: "Updated", right: true, className: "hide-m muted" },
  ];
  const template =
    why === undefined ? "minmax(0, 1fr) 120px" : "minmax(0, 1fr) minmax(0, 1fr) 120px";
  const rows = items.map((item) => {
    const cause = why?.(item) ?? "";
    const href = `/work/${String(item.id)}`;
    const sub =
      subline(escapeHtml(taskId(item)), escapeHtml(item.repo)) +
      (cause === "" ? "" : `<span class="show-m">${phoneCause?.(item) ?? cause}</span>`);
    // A row whose cause links another task cannot be one link itself, so its title is the link.
    const linked = cause.includes("<a ");
    return {
      ...(linked ? {} : { href }),
      cells: [
        linked
          ? `<div class="main"><a class="title" href="${href}">${escapeHtml(label(item))}</a><span class="subline">${sub}</span></div>`
          : rowTitle(label(item), sub),
        ...(why === undefined ? [] : [`<span class="sm muted">${cause}</span>`]),
        when(item.updatedAt, now),
      ],
    };
  });
  return section({
    title,
    count: items.length,
    ...(note === undefined ? {} : { right: `<span class="r">${escapeHtml(note)}</span>` }),
    body: gridRowList(columns, rows, template),
  });
}

/**
 * The tasks waiting to start: the queue in the lead's order, then the admitted tasks the lead
 * has not queued or deferred, then the deferred ones. A queued task says why it waits only
 * where that differs from the row above, since every row waits behind the ones above it.
 */
function queueSections(
  items: Task[],
  places: Map<number, number>,
  byId: ReadonlyMap<number, Task>,
  now: number,
): string {
  const queued = items
    .filter((item) => item.stage === "Queued")
    .sort((a, b) => (places.get(a.id) ?? 0) - (places.get(b.id) ?? 0));
  const admitted = items.filter((item) => item.stage === "Admitted").sort((a, b) => a.id - b.id);
  const untriaged = admitted.filter((item) => item.deferReason === null);
  const deferred = admitted.filter((item) => item.deferReason !== null);
  if (queued.length + admitted.length === 0) return empty("No task is waiting to start.");
  const above = new Map(queued.map((item, index) => [item.id, queued[index - 1]?.waiting ?? null]));
  return (
    queueGroup(
      "Queued",
      "in the lead's order",
      queued,
      (item) => `${String(places.get(item.id) ?? "")}. ${taskLabel(item)}`,
      (item) =>
        item.waiting === null || item.waiting === above.get(item.id)
          ? ""
          : escapeHtml(item.waiting),
      now,
    ) +
    queueGroup("Planning", "admitted, not yet ordered", untriaged, taskLabel, undefined, now) +
    queueGroup(
      "Deferred",
      undefined,
      deferred,
      taskLabel,
      (item) => deferHtml(item, byId),
      now,
      // A phone has room for when the wait ends; the task page has the lead's reason.
      (item) => deferHtml({ ...item, deferReason: null }, byId),
    )
  );
}

/** Which Work tab a task is listed on now, for an issue tree's line. */
function tabOf(item: Task): TabName {
  if (needsOwner(item)) return "needs";
  if (waitingToStart(item)) return "queue";
  if (isParked(item)) return "parked";
  if (isFinished(item)) return "finished";
  return "active";
}

/** Where a tree's unfinished leaf issues are: "all 3 in Queue", or each place with its count. */
function whereLeft(leaves: readonly TreeLeaf[], byId: ReadonlyMap<number, Task>): string {
  const counts = new Map<string, number>();
  for (const leaf of leaves) {
    const task = leaf.taskId === null ? undefined : byId.get(leaf.taskId);
    const tab = task === undefined ? undefined : tabOf(task);
    const place =
      tab === undefined
        ? "with no task"
        : `in <a href="${tabHref(tab)}">${escapeHtml(TAB_LABELS[tab])}</a>`;
    counts.set(place, (counts.get(place) ?? 0) + 1);
  }
  const places = [...counts];
  if (places.length === 1 && places[0] !== undefined && leaves.length > 1) {
    return `all ${String(leaves.length)} ${places[0][0]}`;
  }
  return places.map(([place, count]) => `${String(count)} ${place}`).join(", ");
}

/**
 * Each admitted, open container issue that heads its tree among those in the picked project:
 * how many of its leaf issues at every depth are done, where the unfinished ones are, and a
 * fold of the leaf issues, each linked to its task with its stage, or to GitHub without one.
 */
function issueTrees(
  factory: FactoryPages,
  inProject: (item: { repo: string }) => boolean,
  byId: ReadonlyMap<number, Task>,
): string {
  const admitted = factory.intake
    .issues(["admitted"])
    .filter((issue) => issue.container && !issue.closed);
  // Only those the picker shows, so a part in the picked project under another project's
  // container issue heads its own tree.
  const tops = treeTops(admitted.filter(inProject));
  if (tops.length === 0) return "";
  const body = tops
    .map((top) => {
      const leaves = factory.intake.leaves(top.repo, top.number);
      const open = leaves.filter((leaf) => !leaf.closed);
      const done = leaves.length - open.length;
      const label = `#${String(top.number)} ${top.title}`;
      const head = rowList([
        {
          title: label,
          titleHtml: externalLink(issueUrl(top.repo, top.number), label),
          sub: subline(
            escapeHtml(top.repo),
            `${String(done)} of ${String(leaves.length)} done${open.length === 0 ? "" : `, ${whereLeft(open, byId)}`}`,
            "closes when all its sub-issues close",
          ),
        },
      ]);
      const rows = leaves.map((leaf): Row => {
        const name = `${leaf.repo}#${String(leaf.number)} ${leaf.title}`;
        const task = leaf.taskId === null ? undefined : byId.get(leaf.taskId);
        if (leaf.taskId === null) {
          return {
            title: name,
            titleHtml: externalLink(issueUrl(leaf.repo, leaf.number), name),
            aside: leaf.closed ? statusText("done", "Done") : statusText("off", "No task"),
          };
        }
        return {
          title: leaf.repo === top.repo ? `#${String(leaf.number)} ${leaf.title}` : name,
          href: `/work/${String(leaf.taskId)}`,
          wholeRow: true,
          sub: `task ${String(leaf.taskId)}`,
          aside:
            task === undefined
              ? leaf.closed
                ? statusText("done", "Done")
                : statusText("run", "Open")
              : stagePill(task),
        };
      });
      return `${head}${rows.length === 0 ? "" : `<details class="fold"><summary>Sub-issues of #${String(top.number)}</summary><div class="fold-body sub-issues">${rowList(rows)}</div></details>`}`;
    })
    .join("");
  return `<div class="trees">${section({ title: "Issue trees", count: tops.length, body })}</div>`;
}

/** The steps the task page shows. Testing and Merging are both the internal Merging stage. */
const STEPS = [
  "Admitted",
  "Queued",
  "Implementing",
  "Reviewing",
  "Testing",
  "Merging",
  "Verifying",
  "Done",
] as const;

/** Stages that hold a task where it left off, which the tracker shows at the stage before. */
const HOLDS: readonly Stage[] = ["Escalated", "Parked", "Abandoned"];

/**
 * The internal stage the task is at for the tracker. An escalated or
 * abandoned task is shown at the stage it left, which only its events record.
 */
function heldStage(item: Task, events: TaskEvent[] | undefined): Stage | undefined {
  if (!HOLDS.includes(item.stage)) return item.stage;
  if (events === undefined) return undefined;
  for (const event of [...events].reverse()) {
    if (!event.kind.startsWith("stage:")) continue;
    const stage = event.kind.slice("stage:".length) as Stage;
    if (!HOLDS.includes(stage)) return stage;
  }
  return "Admitted";
}

/**
 * Whether a task held at the merge gate got past its head commit's checks. An
 * abandoned task keeps the gate's last wait, and its reason says only why it
 * was abandoned; a task that escalated from the gate recorded why in that
 * event, which a note to the lead does not replace.
 */
function pastChecks(item: Task, events: TaskEvent[]): boolean {
  if (item.stage === "Merging") return checksPassedAtGate(item.waiting);
  const left = events.findLast(
    (event) => event.kind.startsWith("stage:") && event.kind !== "stage:Abandoned",
  );
  return left?.kind === "stage:Escalated"
    ? checksPassedAtGate(escalationReason(left.detail))
    : checksPassedAtGate(item.waiting);
}

type Step = (typeof STEPS)[number];

function heldStep(item: Task, held: Stage, events: TaskEvent[]): Step {
  switch (held) {
    case "Admitted":
    case "Queued":
    case "Implementing":
    case "Reviewing":
    case "Done":
      return held;
    case "Merging":
      return pastChecks(item, events) ? "Merging" : "Testing";
    default:
      // Validating, and Reverting, which undoes a merge that failed validation.
      return "Verifying";
  }
}

/** Stages a task reaches only after review, or after skipping it. */
const AFTER_REVIEW: readonly Stage[] = ["Merging", "Validating", "Reverting", "Done"];

/**
 * Whether the tracker shows Reviewing: when a review ran, or when one may
 * still run. A task past the review point that never entered Reviewing, or
 * whose policy merges without one, skipped it, and a check there would claim
 * a review that did not happen. Unreadable history keeps the step unless the
 * policy rules review out.
 */
function showsReview(item: Task, held: Stage, events: TaskEvent[] | undefined): boolean {
  if (held === "Reviewing" || item.reviewThread !== null) return true;
  if (events === undefined) return item.policy?.requireReview !== false;
  if (events.some((event) => event.kind === "stage:Reviewing")) return true;
  return !AFTER_REVIEW.includes(held) && item.policy?.requireReview !== false;
}

/** The one-line stage tracker, and the name of the step the task is at. */
function tracker(
  item: Task,
  held: Stage,
  events: TaskEvent[] | undefined,
): { html: string; step: string } {
  const history = events ?? [];
  const shown = STEPS.filter((name) => name !== "Reviewing" || showsReview(item, held, events));
  const current = shown.indexOf(heldStep(item, held, history));
  // A send-back returns to Implementing, so its mark sits on the step after it.
  const afterImplementing = shown.indexOf("Implementing") + 1;
  const finished = item.stage === "Done";
  const stopped = item.stage === "Abandoned";
  const holding =
    item.stage === "Escalated" ||
    item.stage === "Parked" ||
    item.stage === "Reverting" ||
    item.waiting !== null ||
    (item.stage === "Admitted" && item.deferReason !== null);
  const steps = shown
    .map((name, index) => {
      const done = finished && index === current;
      const state = done
        ? "done"
        : index < current
          ? "past"
          : index === current
            ? `now${stopped ? " stop" : holding ? " hold" : ""}`
            : "";
      const link =
        index === 0
          ? ""
          : index === afterImplementing && item.rounds > 0
            ? `<span class="link loop" title="Sent back to Implementing ${times(item.rounds)}"><i></i>${icon("loop")}${String(item.rounds)}x<span class="sr-only"> sent back</span><i></i></span>`
            : '<span class="link"><i></i></span>';
      const mark =
        done || index < current
          ? `${icon("tick")}<span class="sr-only">Complete: </span>`
          : index === current
            ? stopped
              ? icon("x")
              : ""
            : '<span class="pip"></span>';
      return `<li class="${state}"${index === current && !done ? ' aria-current="step"' : ""}>${link}<span class="lbl">${mark}<span class="name">${name}</span></span></li>`;
    })
    .join("");
  const step = shown[current] ?? "";
  // Below the tracker's width the steps give way to one line that names the step.
  const line = stopped
    ? `Stopped at <b>${step}</b>`
    : `Stage ${String(current + 1)} of ${String(shown.length)}: <b>${step}</b>`;
  return {
    html: `<ol class="track" aria-label="Stage">${steps}</ol><div class="track-m">${line}</div>`,
    step,
  };
}

function elapsed(from: string, to: string): string {
  const minutes = Math.floor((Date.parse(to) - Date.parse(from)) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return "";
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${String(minutes)}m` : `${String(hours)}h ${String(minutes % 60)}m`;
}

/**
 * The facts line under the title: the repo, and the worker, PR, revert PR,
 * send-backs, cycle time, and return time when the task has them.
 */
function facts(item: Task, labels: Map<string, string>, events: TaskEvent[], now: number): string {
  const parts: [string, string][] = [["repo", escapeHtml(item.repo)]];
  if (item.workerEnv !== null) {
    parts.push(["worker", escapeHtml(labels.get(item.workerEnv) ?? item.workerEnv)]);
  }
  if (item.prNumber !== null) {
    const commit = item.mergeSha === null ? "" : ` as ${sha(item.mergeSha)}`;
    const merged = item.foreignMerge
      ? ` merged outside Hephaestus${commit}`
      : item.mergeSha !== null
        ? ` merged${commit}`
        : // While a task reverts, its head is the revert PR's.
          item.headSha !== null && !item.reverting
          ? ` at ${sha(item.headSha)}`
          : "";
    parts.push([
      "PR",
      `${externalLink(prUrl(item.repo, item.prNumber), `#${String(item.prNumber)}`)}${merged}`,
    ]);
  }
  if (item.revertPr !== null) {
    const head = item.reverting && item.headSha !== null ? ` at ${sha(item.headSha)}` : "";
    parts.push([
      "revert",
      `${externalLink(prUrl(item.repo, item.revertPr), `#${String(item.revertPr)}`)}${head}`,
    ]);
  }
  if (item.rounds > 0) {
    const max = item.policy?.maxReviewRounds;
    parts.push([
      "sent back",
      max === undefined ? times(item.rounds) : `${String(item.rounds)} of ${String(max)} allowed`,
    ]);
  }
  if (item.stage === "Done") {
    const done = events.findLast((event) => event.kind === "stage:Done");
    const took =
      done === undefined || item.startedAt === null ? "" : elapsed(item.startedAt, done.at);
    if (took !== "") parts.push(["cycle", took]);
  }
  if (isParked(item) && item.deferUntil !== null) {
    parts.push(["comes back", when(item.deferUntil, now)]);
  }
  return `<div class="facts">${parts
    .map(([key, value]) => `<span><span class="k">${key}</span>${value}</span>`)
    .join("")}</div>`;
}

/**
 * The rounds of the current run, newest first: each that ended in a
 * send-back, read from its events, with the head the review that asked for
 * changes read, and the review that asked for changes once the rounds ran
 * out, which escalates instead of sending back. The count restarts where the
 * pipeline restarts it, when the lead restarts the work or a revert merges.
 * No round names its failed checks: Hephaestus stores no result per check.
 */
function roundRows(
  item: Task,
  events: TaskEvent[],
  reviews: readonly ReviewResult[],
  now: number,
): Row[] {
  const changes = reviews.filter((review) => review.verdict === "changes");
  const reviewBefore = (at: string): ReviewResult | undefined =>
    changes.findLast((review) => review.at <= at);
  const sentBack = item.rounds === 0 ? [] : events.filter(isSentBack).slice(-item.rounds);
  const rounds = sentBack.map((event) => ({
    at: event.at,
    head: event.detail === CHANGES_REQUESTED_DETAIL ? reviewBefore(event.at)?.headSha : undefined,
    detail: event.detail,
    verdict: lookup(SENT_BACK, event.detail) ?? "Sent back",
  }));
  const last = sentBack.at(-1)?.at ?? "";
  const ranOut = events.findLast(
    (event) =>
      event.kind === "stage:Escalated" &&
      event.at >= last &&
      escalationReason(event.detail).startsWith(ROUNDS_RAN_OUT),
  );
  const restarted =
    ranOut !== undefined &&
    events.some((event) => event.kind === "stage:Implementing" && event.at > ranOut.at);
  const final = ranOut === undefined || restarted ? undefined : reviewBefore(ranOut.at);
  if (final !== undefined && final.at >= last) {
    rounds.push({
      at: final.at,
      head: final.headSha,
      detail: "the review rounds ran out",
      verdict: "Changes requested",
    });
  }
  return rounds
    .map((round, index) => ({
      title: `Round ${String(index + 1)}`,
      sub: [
        when(round.at, now),
        ...(round.head === undefined ? [] : [sha(round.head)]),
        withShortShas(round.detail),
      ].join(DOT),
      aside: statusText("back", round.verdict),
    }))
    .reverse();
}

function checkName(id: string): string {
  return id.replace(/^(?:check|status):/, "");
}

/**
/**
 * How the checks on the current merge commit ended. A task keeps its revert
 * PR after the work merges again, so an earlier rollback says nothing about
 * this merge: only what was recorded since the task last began validating does.
 */
function checksAfterMerge(item: Task, events: TaskEvent[]): string {
  if (item.foreignMerge) return statusText("off", "Not checked");
  if (item.mergeSha === null) return statusText("off", "Not started");
  if (item.stage === "Done") return statusText("done", "Passed");
  if (item.stage === "Validating") return statusText("run", "Running");
  const since = events.slice(events.findLastIndex((event) => event.kind === "stage:Validating"));
  const failed =
    item.reverting ||
    since.some(
      (event) =>
        event.kind === "stage:Reverting" ||
        (event.kind === "stage:Escalated" &&
          escalationReason(event.detail).startsWith(VALIDATION_FAILED)),
    );
  return failed ? statusText("bad", "Failed") : statusText("off", "Not finished");
}

/**
 * What Hephaestus holds as proof for the head commit: whether the review
 * approved it, and which factory instance reviewed it, and how the merge commit's checks ended. It stores no
 * result for single checks, so the page shows none. `evidence` is the row
 * that lists the screenshots and links on the PR, or empty.
 */
function proof(
  item: Task,
  approved: Read<boolean>,
  reviews: readonly ReviewResult[],
  events: TaskEvent[],
  threads: StoredThread[],
  evidence: string,
  step: string,
  now: number,
): string {
  if (item.prNumber === null || item.headSha === null) return "";
  // The latest review thread names the instance that reviewed, which may be the author's own.
  const reviewer = threads.findLast((thread) => thread.kind === "review")?.providerInstanceId;
  const reviewNote =
    item.policy?.requireReview === false
      ? "This project's policy merges without a review."
      : item.implementer === null || reviewer === undefined
        ? ""
        : `${providerName(reviewer)} reviews what ${providerName(`hephaestus-${item.implementer}`)} wrote.`;
  const review = !approved.ok
    ? undefined
    : approved.value
      ? statusText("done", "Approved")
      : item.stage === "Reviewing" && item.reviewThread !== null
        ? statusText("run", "In review")
        : statusText("off", "No approval at this commit");
  const names = (item.expectedChecks ?? []).map(checkName);
  const after = checksAfterMerge(item, events);
  const afterNote = item.foreignMerge
    ? "The PR was merged outside Hephaestus, which does not check such a merge."
    : item.mergeSha === null
      ? ""
      : `On merge commit ${sha(item.mergeSha)}${names.length === 0 ? "" : `: ${escapeHtml(names.join(", "))}`}.`;
  // The tracker reads the gate's reason to put a task past its PR's checks, so Proof says the
  // same. A PR merged outside Hephaestus never passed the gate.
  const gatePassed = !item.foreignMerge && ["Merging", "Verifying", "Done"].includes(step);
  return section({
    title: "Proof",
    className: "o1",
    right: `<span class="muted">for head ${sha(item.headSha)}</span>`,
    body: rowList([
      ...(gatePassed ? [{ title: "Checks on the PR", aside: statusText("done", "Passed") }] : []),
      { title: "Review", sub: escapeHtml(reviewNote), aside: review },
      ...roundRows(item, events, reviews, now),
      { title: "Checks after the merge", sub: afterNote, aside: after },
    ]).replace(/<\/ul>$/, `${evidence}</ul>`),
  });
}

/**
 * A review's findings that did not block, one per item: a line that starts
 * the text or opens with a list mark starts an item, and an indented line
 * continues the one before.
 */
function findingItems(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const last = items.length - 1;
    if (/^\s/.test(line) && last >= 0 && !/^\s*(?:[-*]|\d+[.)])\s/.test(line)) {
      items[last] = `${items[last] ?? ""} ${line.trim()}`;
    } else {
      items.push(line.trim().replace(/^[-*]\s+/, ""));
    }
  }
  return items;
}

/**
 * The review findings that did not block and the PR body's "Found, not fixed" items, which
 * outlive the review that approved the task, one row each under where it came from. Nothing
 * when there are none.
 */
function openFindings(
  notes: Read<{ advisory: AdvisoryFindings[]; notFixed: NotFixed | undefined }>,
  now: number,
): string {
  if (!notes.ok) {
    return section({
      title: "Findings left open",
      className: "o1",
      body: empty("The findings left open could not be read."),
    });
  }
  const { advisory, notFixed } = notes.value;
  const rows: Row[] = [
    ...advisory.flatMap((note) =>
      findingItems(note.findings).map((finding) => ({
        title: finding,
        sub: `from the review of ${shortSha(note.headSha)}, ${when(note.at, now)}`,
      })),
    ),
    ...(notFixed?.items ?? []).map((finding) => ({
      title: finding,
      sub: `Found, not fixed, in the PR body at ${shortSha(notFixed?.headSha ?? "")}`,
    })),
  ];
  if (rows.length === 0) return "";
  return section({
    title: "Findings left open",
    className: "o1 findings",
    count: rows.length,
    right: '<span class="muted">did not block</span>',
    body: rowList(rows),
  });
}

/**
 * Says that the issue on GitHub no longer reads as the text the task keeps for its engineer, and
 * offers the owner the new text. Nothing when they match, or when no thread will start again.
 */
function issueChangedCallout(item: Task, back: string): string {
  const changed = isFinished(item) ? undefined : changedIssueText(item);
  if (changed === undefined || item.issueTitle === null || item.issueBody === null) return "";
  const text = (title: string, body: string): string =>
    `<p><strong>${escapeHtml(title)}</strong></p><pre class="block">${body === "" ? "(no body)" : escapeHtml(body)}</pre>`;
  return `${callout(
    "warn",
    "The issue changed since admission",
    "Its title or body on GitHub differs from the text kept for this task. Threads that start get the kept text until you accept the new text. Threads already running keep what they were sent.",
    postButton(`/work/${String(item.id)}/issue-text`, "Accept the new text", {
      fields: { back, digest: issueTextDigest(changed) },
    }),
  )}<div style="margin-bottom:24px">${fold(
    "Compare the issue's text",
    `<p class="muted">Kept for the engineer</p>${text(item.issueTitle, item.issueBody)}<p class="muted">On GitHub now</p>${text(changed.title, changed.body)}`,
  )}</div>`;
}

/** Where Request it again opens the request form, filled in with the task's repo and title. */
function requestAgainHref(item: Task): string {
  return `/work/new?repo=${encodeURIComponent(item.repo)}&title=${encodeURIComponent(item.title)}`;
}

/** The answer to the lead's question, sent with the task's version so a stale page is refused. */
function answerForm(item: Task, back: string): string {
  return `<form class="answer" method="post" action="/work/${String(item.id)}/send-to-lead"><input type="hidden" name="back" value="${escapeHtml(back)}"><input type="hidden" name="version" value="${String(item.version)}">${textarea(
    "note",
    "Your answer",
    { rows: 3, maxlength: MAX_NOTE },
  )}<button type="submit" class="primary">Send to lead</button></form>`;
}

/**
 * The callout under the tracker: what the task waits on, and the owner's
 * decision when it waits on them. A parked or abandoned task leads with what
 * happened, who did it, and what comes next. Abandon and Park sit in the menu.
 */
function taskCallout(
  item: Task,
  back: string,
  place: number | undefined,
  handoff: HandoffState | undefined,
  now: number,
): string {
  const id = String(item.id);
  const reason = withShortShas(asSentence(item.reason ?? ""));
  if (needsOwner(item)) {
    const actions = taskActions(item);
    const failed = handoffFailedText(handoff);
    const text = failed === "" ? reason : `${reason}<br>${failed}`;
    const title = decisionTitle(item);
    if (handoff === "sending")
      return callout("warn", title, text, statusText("run", "Sending to lead"));
    if (item.ownerQuestion && actions.sendToLead) {
      return callout("warn", title, text, answerForm(item, back));
    }
    return callout(
      "warn",
      title,
      text,
      `${mergeButton(item, back)}${actions.sendToLead ? buttonLink(formHref(`/work/${id}/lead`, back), "Send to lead") : ""}`,
    );
  }
  if (isParked(item)) {
    return calloutHtml(
      "info",
      item.deferUntil === null
        ? "Parked by you until the next pass"
        : `Parked by you until ${when(item.deferUntil, now)}`,
      reason,
      buttonLink(formHref(`/work/${id}/unpark`, back), "Resume now", { variant: "primary" }),
    );
  }
  if (item.stage === "Abandoned") {
    const why = item.reason ?? "";
    const byOwner = why.startsWith(OWNER_ABANDONED);
    const reverted = item.revertPr !== null && item.mergeSha !== null;
    return callout(
      reverted ? "err" : "info",
      `${reverted ? "Reverted, then abandoned" : "Abandoned"}${byOwner ? " by you" : ""}`,
      withShortShas(asSentence(byOwner ? why.slice(OWNER_ABANDONED.length) : why)),
      buttonLink(requestAgainHref(item), "Request it again"),
    );
  }
  if (item.stage === "Escalated") return callout("info", REPLANNING, reason);
  if (item.stage === "Admitted" && item.deferReason !== null) {
    return callout("info", "Deferred", escapeHtml(deferText(item)));
  }
  if (item.stage === "Queued") {
    const where = place === undefined ? "In the queue." : `${ordinal(place)} in the queue.`;
    return callout(
      "info",
      "Queued",
      `${where}${item.waiting === null ? "" : ` ${withShortShas(item.waiting)}`}`,
    );
  }
  if (item.waiting !== null) return callout("info", "Waiting", withShortShas(item.waiting));
  return "";
}

/** The menu at the title: Park while a question waits on the owner, and Abandon on any unfinished task. */
function taskMenu(item: Task, back: string): string {
  const id = String(item.id);
  const actions = taskActions(item);
  return menu([
    ...(actions.park && needsOwner(item)
      ? [{ label: "Park", href: formHref(`/work/${id}/park`, back) }]
      : []),
    ...(actions.abandon
      ? [{ label: "Abandon", href: formHref(`/work/${id}/abandon`, back), danger: true }]
      : []),
  ]);
}

/** The lead's brief in one place on every stage: open while the work is under way, else folded. */
function brief(item: Task): string {
  if (item.brief === null) {
    return '<p class="brief-none">No brief yet: the lead writes it when it queues the task.</p>';
  }
  const text = `<p class="brief-text">${escapeHtml(item.brief)}</p>`;
  return (item.stage === "Queued" || item.stage === "Implementing") && item.prNumber === null
    ? section({ title: "The lead's brief", className: "brief", body: text })
    : fold("The lead's brief", text, false, "brief");
}

/** Each worker's label by its environment ID. A worker with no label on record keeps its ID. */
function workerLabels(factory: FactoryPages): Map<string, string> {
  const workers = read("workers", () => factory.workers?.views() ?? []);
  return new Map((workers.ok ? workers.value : []).map((view) => [view.environmentId, view.label]));
}

/**
 * How the task merges: why it waits while the owner decides, how it merged,
 * or the project's policy and the hold that changes it.
 */
function mergeState(item: Task): string {
  if (needsOwner(item) && item.ownerAction !== null) {
    return `<span class="muted">Waits for your approval: ${withShortShas(item.reason ?? "")}</span>`;
  }
  if (item.mergeSha !== null || item.foreignMerge) {
    const commit = item.mergeSha === null ? "" : ` as ${sha(item.mergeSha)}`;
    const how = item.foreignMerge ? `Merged outside Hephaestus${commit}` : `Merged${commit}`;
    const revert =
      item.revertPr === null
        ? ""
        : `; revert ${externalLink(prUrl(item.repo, item.revertPr), `PR #${String(item.revertPr)}`)}`;
    return `<span class="muted">${how}${revert}.</span>`;
  }
  if (isFinished(item)) return '<span class="muted">None: the task stopped before a merge.</span>';
  const state = item.holdMerge
    ? statusText("you", "Held for your merge approval")
    : '<span class="muted">Merges under the project&#39;s policy.</span>';
  const button = postButton(
    `/work/${String(item.id)}/hold-merge`,
    item.holdMerge ? "Let it merge under the policy" : "Hold for my approval",
    { fields: { hold: item.holdMerge ? "off" : "on", back: `/work/${String(item.id)}` } },
  );
  return `${state}${button}`;
}

/** The task's branch, times, and the config its latest thread ran under. */
function details(item: Task, threads: readonly StoredThread[], now: number): string {
  const rows: string[] = [];
  if (item.branch !== null) {
    rows.push(
      `<dt>Branch</dt><dd class="br" title="${escapeHtml(item.branch)}">${escapeHtml(item.branch)}</dd>`,
    );
  }
  if (item.startedAt !== null) rows.push(`<dt>Started</dt><dd>${when(item.startedAt, now)}</dd>`);
  rows.push(`<dt>Updated</dt><dd>${when(item.updatedAt, now)}</dd>`);
  const config = threads.at(-1)?.configVersion;
  if (config !== undefined) {
    rows.push(
      `<dt>Config</dt><dd><a href="/settings/versions/${String(config)}">v${String(config)}</a></dd>`,
    );
  }
  return `<dl class="kv det">${rows.join("")}</dl>`;
}

function taskCrumbs(id: number, last?: string): Crumb[] {
  return last === undefined
    ? [["Work", "/work"], [`Task ${String(id)}`]]
    : [["Work", "/work"], [`Task ${String(id)}`, `/work/${String(id)}`], [last]];
}

interface FormPage {
  title: string;
  crumbs: readonly Crumb[];
  /** Safe HTML at the top of the form. */
  intro: string;
  action: string;
  fields: Record<string, string>;
  /** Safe HTML: the form's fields. */
  body: string;
  submit: string;
  danger?: boolean;
  back: string;
  /** Safe HTML: why the form was not accepted, when it is not one field's fault. */
  problem?: string;
}

/** A page on Work that a form route sends, by its title, crumbs, and body under the heading. */
interface WorkPage {
  title: string;
  crumbs: readonly Crumb[];
  body: string;
}

function show(context: RouteContext, status: number, page: WorkPage): void {
  context.render(page.title, page.body, { status, section: "/work", crumbs: page.crumbs });
}

/** A form on a page of its own, which does not reload, so typed text is kept until it is sent. */
function formPage(options: FormPage): WorkPage {
  const hidden = Object.entries({ ...options.fields, back: options.back })
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("");
  return {
    title: options.title,
    crumbs: options.crumbs,
    body: `${options.problem ?? ""}<form class="form" method="post" action="${escapeHtml(options.action)}">${hidden}${options.intro}${options.body}${saveBar(
      `<button type="submit" class="${options.danger === true ? "danger solid" : "primary"}">${escapeHtml(options.submit)}</button><a href="${escapeHtml(options.back)}">Cancel</a>`,
    )}</form>`,
  };
}

/** A page that says a form cannot be used, with the way back. */
function noFormPage(title: string, crumbs: readonly Crumb[], body: string): WorkPage {
  return { title, crumbs, body };
}

/**
 * What was typed in a text field, trimmed, with a browser's line ends turned
 * back into newlines: it counts a line break as one character against
 * `maxlength` and sends two.
 */
function typedText(value: string | null): string {
  return (value ?? "").replace(/\r\n?/g, "\n").trim();
}

interface RequestValues {
  repo: string;
  title: string;
  body: string;
}

/** The task a form page acts on, or nothing after the page for a missing or unreadable one was sent. */
function taskFor(factory: FactoryPages, context: RouteContext, title: string): Task | undefined {
  const id = Number(context.params[0]);
  const found = context.store.read("the task", () => factory.tasks.find(id));
  if (found.ok && found.value !== undefined) return found.value;
  if (found.ok) {
    context.notFound("No such task", 'This task does not exist. <a href="/work">Back to Work</a>', {
      section: "/work",
      crumbs: [["Work", "/work"], ["Not found"]],
    });
  } else {
    context.storeDown(title, { section: "/work", crumbs: [["Work", "/work"], [title]] });
  }
  return undefined;
}

export function workRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;

  // Intake works from the deployed version, so only its projects can take a request.
  const requestRepos = (): Read<{ repos: string[]; deployed: boolean }> =>
    read("config", () => {
      const version = factory.store.deployed();
      return {
        repos: Object.keys(version?.document.projects ?? {}).sort(),
        deployed: version !== undefined,
      };
    });

  const requestPage = (
    back: string,
    values: RequestValues,
    errors: { repo?: string; title?: string; body?: string; problem?: string } = {},
  ): WorkPage => {
    const crumbs: Crumb[] = [["Work", "/work"], ["Request work"]];
    const config = requestRepos();
    if (!config.ok) return noFormPage("Request work", crumbs, STORE_ERROR);
    const { repos, deployed } = config.value;
    if (repos.length === 0) {
      return noFormPage(
        "Request work",
        crumbs,
        empty(
          deployed
            ? 'No project can take a request yet. Add one on <a href="/projects">Projects</a> first.'
            : 'No config version is deployed yet. Deploy one on <a href="/settings">Settings</a> first.',
        ),
      );
    }
    return formPage({
      title: "Request work",
      crumbs,
      intro: "",
      action: "/work/issues/file",
      fields: {},
      body: `${select(
        "repo",
        "Project",
        repos.map((repo): [string, string] => [repo, repo]),
        repos.includes(values.repo) ? values.repo : (repos[0] ?? ""),
        { error: errors.repo },
      )}${input("title", "What to do", {
        value: values.title,
        maxlength: MAX_TITLE,
        autofocus: true,
        hint: "The issue title.",
        error: errors.title,
      })}${textarea("body", "Details (optional)", {
        value: values.body,
        rows: 6,
        maxlength: MAX_DETAILS,
        required: false,
        error: errors.body,
        hint: "What done looks like.",
      })}`,
      submit: "File the issue",
      back,
      ...(errors.problem === undefined ? {} : { problem: errors.problem }),
    });
  };

  /**
   * Hands an escalated task back to the lead for the owner. The handoff waits
   * for the task's turn and for the Hermes board, so the request waits only a
   * moment for it: one that ends by then says how, and a slower one goes on in
   * the background while the pages show the task as sending. A form for a task
   * that no longer waits for the owner, or from before the task changed, is
   * refused at once, without waiting behind another step on the task.
   */
  const sendToLead = async (id: number, note: string, version: string): Promise<NoticeKey> => {
    const task = read("the task", () => factory.tasks.find(id));
    if (
      !task.ok ||
      task.value === undefined ||
      !taskActions(task.value).sendToLead ||
      version !== String(task.value.version)
    ) {
      return "send-failed";
    }
    const handoffs = handoffsFor(factory.pipeline);
    const ended = await Promise.race([
      handoffs.start(id, note, version),
      delay(factory.sendWaitMs ?? SEND_WAIT_MS),
    ]);
    if (ended === undefined) return "sending-to-lead";
    if (ended.ok) return "sent-to-lead";
    // A failure the notice reports needs no second word on the task.
    handoffs.forget(id);
    return ended.error instanceof MergeSettledError
      ? failureNotice(ended.error, "send-failed")
      : "send-failed";
  };

  const leadPage = (item: Task, back: string, error?: string, typed = ""): WorkPage => {
    const id = String(item.id);
    const crumbs = taskCrumbs(item.id, "Send to lead");
    if (handoffsFor(factory.pipeline).state(item) === "sending") {
      return noFormPage(
        "Send to lead",
        crumbs,
        callout(
          "info",
          "Sending to the lead",
          `Your note is on its way to the lead. <a href="/work/${id}">Back to the task</a>`,
        ),
      );
    }
    if (!taskActions(item).sendToLead) {
      return noFormPage(
        "Send to lead",
        crumbs,
        callout(
          "info",
          "This task is not waiting for you",
          `Only a task that waits for you can go to the lead, and one that reverts a merge stays with you. <a href="/work/${id}">Back to the task</a>`,
        ),
      );
    }
    return formPage({
      title: "Send to lead",
      crumbs,
      intro: `<p class="muted">${escapeHtml(taskLabel(item))}</p>`,
      action: `/work/${id}/send-to-lead`,
      fields: { version: String(item.version) },
      body: textarea("note", "Note for the lead", {
        value: typed,
        rows: 4,
        maxlength: MAX_NOTE,
        autofocus: true,
        error,
      }),
      submit: "Send to lead",
      back,
    });
  };

  const parkPage = (
    item: Task,
    back: string,
    typed: { hours?: string; note?: string } = {},
    errors: { hours?: string; note?: string } = {},
  ): WorkPage => {
    const id = String(item.id);
    const crumbs = taskCrumbs(item.id, "Park");
    const refused = parkRefusal(item);
    if (refused !== undefined) {
      return noFormPage(
        "Park task",
        crumbs,
        callout(
          "info",
          "This task cannot be parked",
          `${escapeHtml(refused)} <a href="/work/${id}">Back to the task</a>`,
        ),
      );
    }
    return formPage({
      title: "Park task",
      crumbs,
      intro: `<p class="muted">${escapeHtml(taskLabel(item))}</p><p>It waits under Parked and frees its worker. Its branch and PR stay. When its time is up, it comes back to you with the same reason: ${escapeHtml(item.reason ?? "")}</p>`,
      action: `/work/${id}/park`,
      fields: { version: String(item.version) },
      body: `${select("hours", "Alert me again", PARK_HOURS, typed.hours ?? String(DEFAULT_PARK_HOURS), { error: errors.hours })}${textarea(
        "note",
        "Note (optional)",
        {
          value: typed.note ?? "",
          rows: 3,
          maxlength: MAX_NOTE,
          required: false,
          error: errors.note,
        },
      )}`,
      submit: "Park task",
      back,
    });
  };

  const unparkPage = (item: Task, back: string, error?: string, typed = ""): WorkPage => {
    const id = String(item.id);
    const crumbs = taskCrumbs(item.id, "Resume");
    if (!taskActions(item).unpark) {
      return noFormPage(
        "Resume task",
        crumbs,
        callout("info", "This task is not parked", `<a href="/work/${id}">Back to the task</a>`),
      );
    }
    return formPage({
      title: "Resume task",
      crumbs,
      intro: `<p class="muted">${escapeHtml(taskLabel(item))}</p><p>${escapeHtml(item.reason ?? "")}</p>`,
      action: `/work/${id}/unpark`,
      fields: { version: String(item.version) },
      body: textarea("answer", "Your answer", {
        value: typed,
        rows: 4,
        maxlength: MAX_NOTE,
        autofocus: true,
        hint: "Started work resumes on its branch. Otherwise the task is queued again.",
        error,
      }),
      submit: "Resume task",
      back,
    });
  };

  const abandonPage = (item: Task, back: string, error?: string, typed = ""): WorkPage => {
    const id = String(item.id);
    const crumbs = taskCrumbs(item.id, "Abandon");
    if (!taskActions(item).abandon) {
      return noFormPage(
        "Abandon task",
        crumbs,
        callout(
          "info",
          "This task can no longer be abandoned",
          `Its stage does not allow it. <a href="/work/${id}">Back to the task</a>`,
        ),
      );
    }
    return formPage({
      title: "Abandon task",
      crumbs,
      intro: `<p class="muted">${escapeHtml(taskLabel(item))}</p><p>No more threads start for it. The PR and the issue stay as they are.</p>`,
      action: `/work/${id}/abandon`,
      fields: { version: String(item.version) },
      body: input("reason", "Why abandon it", {
        value: typed,
        maxlength: MAX_NOTE,
        autofocus: true,
        error,
      }),
      submit: "Abandon task",
      danger: true,
      back,
    });
  };

  return [
    ...evidenceRoutes(factory),
    {
      method: "GET",
      path: /^\/work$/,
      handle: (context) => {
        const { url, store } = context;
        const project = context.shell?.project;
        const requested = url.searchParams.get("tab");
        const tab: TabName = TAB_NAMES.find((name) => name === requested) ?? "active";
        const asked = Number(url.searchParams.get("rows"));
        const shown =
          Number.isInteger(asked) && asked > PAGE_ROWS
            ? Math.ceil(asked / PAGE_ROWS) * PAGE_ROWS
            : PAGE_ROWS;
        const back = here(url);
        const inProject = (item: { repo: string }): boolean =>
          project === undefined || item.repo === project;

        const tasks = store.read("tasks", () => factory.tasks.list().filter(inProject));
        const issues = store.value("issues", () => factory.intake.issues().filter(inProject), []);
        const all = tasks.ok ? tasks.value : [];
        const byId = new Map(all.map((item) => [item.id, item]));
        const mine = ownerTaskOrder(all.filter(needsOwner));
        const upcoming = all.filter(waitingToStart);
        const parked = all.filter(isParked);
        const active = all.filter(underWay);
        const finished = all.filter(isFinished);
        const filed = issues.filter(
          (issue) => !issue.closed && issue.state === "awaiting-owner" && !waitsOnTriage(issue),
        );
        const outside = treeTops(issues.filter(waitsOnTriage)).length;
        const rejected = issues.filter((issue) => issue.state === "rejected");
        const needsCount = mine.length + filed.length;

        const running = store.read("running threads", () => factory.pipeline.runningThreads());
        const limits = store.read(
          "the deployed config",
          () => factory.store.deployed()?.document.factory.limits,
        );
        const capacity = !running.ok
          ? undefined
          : limits.ok && limits.value !== undefined
            ? `${String(running.value)} of ${String(limits.value.threads)} threads running`
            : `${String(running.value)} ${running.value === 1 ? "thread" : "threads"} running`;

        let body: string;
        if (tab === "needs") {
          const handoffs = handoffsFor(factory.pipeline);
          const admissions = admissionsFor(factory.intake);
          const owned = mine.map((item) => ownerTaskRow(item, back, handoffs.state(item)));
          const held = filed.map((issue) =>
            heldIssueRow(issue, back, now(), admissions.state(issue.repo, issue.number)),
          );
          const triage =
            outside === 0
              ? ""
              : `<div class="strip info">${icon("info")}<span class="grow">${outside === 1 ? "1 issue waits" : `${String(outside)} issues wait`} in Triage.</span><a href="/triage">Triage</a></div>`;
          const rejectedFold =
            rejected.length === 0
              ? ""
              : fold(
                  `Rejected ${String(rejected.length)}`,
                  rowList(
                    rejected.map((issue) => {
                      const label = `#${String(issue.number)} ${issue.title}`;
                      return {
                        title: label,
                        titleHtml: externalLink(issueUrl(issue.repo, issue.number), label),
                        sub: escapeHtml(issue.repo),
                      };
                    }),
                  ),
                );
          body =
            triage +
            (owned.length + held.length === 0
              ? store.failed
                ? empty("What needs you could not be read.")
                : `<p class="calm">${icon("ok", "t-done")}No task or issue is waiting for you.</p>`
              : (owned.length === 0 ? "" : `<div class="ghead">Tasks</div>${rowList(owned)}`) +
                (held.length === 0
                  ? ""
                  : `<div class="ghead">Filed issues, project removed</div>${rowList(held)}`)) +
            rejectedFold;
        } else if (!tasks.ok) {
          body = empty("Tasks could not be read.");
        } else if (tab === "parked") {
          body =
            parked.length === 0
              ? empty("No parked tasks.")
              : taskGrid(
                  [...parked].sort((a, b) =>
                    (a.deferUntil ?? "").localeCompare(b.deferUntil ?? ""),
                  ),
                  { stage: "Stage", time: "Updated", why: (item) => parkHtml(item, now()) },
                  now(),
                );
        } else if (tab === "queue") {
          const places = store.value(
            "the queue",
            () => queuePlaces(factory),
            new Map<number, number>(),
          );
          body = queueSections(upcoming, places, byId, now());
        } else if (tab === "active") {
          const lines = new Map<number, string>();
          const workers = store.value("workers", () => factory.workers?.views() ?? [], []);
          const labels = new Map(workers.map((view) => [view.environmentId, view.label]));
          // Only a task in progress can have a running thread, so only those are looked up.
          store.read("threads", () => {
            for (const item of active) {
              const line = runningThreads(factory.events.forTask(item.id), labels).join("; ");
              if (line !== "") lines.set(item.id, line);
            }
          });
          const blocked = store.read("the pause and start limits", () =>
            factory.pipeline.startsHaltedBecause(),
          );
          const halted =
            blocked.ok && blocked.value !== undefined
              ? `<div class="strip">${icon("warn")}<span class="grow">No thread starts now. ${escapeHtml(blocked.value)}</span></div>`
              : "";
          const shared = factory.usage;
          const holds =
            shared === undefined ? "" : store.value("usage holds", () => holdStrips(shared), "");
          const trees = store.value("issue trees", () => issueTrees(factory, inProject, byId), "");
          const list =
            active.length === 0
              ? empty(
                  all.length === 0
                    ? "No tasks yet. Request work to file the first one."
                    : "No task is in progress.",
                )
              : taskGrid(
                  active,
                  {
                    stage: "Stage",
                    time: "Updated",
                    ...(capacity === undefined ? {} : { taskHead: escapeHtml(capacity) }),
                    why: (item) => {
                      const doing = item.waiting ?? lines.get(item.id) ?? "";
                      return doing === "" ? "" : wrapAtSpaces(doing);
                    },
                  },
                  now(),
                );
          body = `${halted}${holds}<div class="sec">${list}</div>${trees}`;
        } else {
          body = pagedGrid(
            tab === "finished" ? finished : all,
            tab,
            shown,
            now(),
            all.length === 0
              ? "No tasks yet. Request work to file the first one."
              : "No task has finished yet.",
          );
        }

        const counts: Record<TabName, number> = {
          needs: needsCount,
          queue: upcoming.length,
          active: active.length,
          parked: parked.length,
          finished: finished.length,
          all: all.length,
        };
        const phoneLine = [
          tab === "active" && capacity !== undefined
            ? `<span class="sm muted nowrap">${escapeHtml(capacity)}</span>`
            : "",
          tab === "needs"
            ? ""
            : `<a class="t-you" href="${tabHref("needs")}">Needs you (${String(needsCount)})</a>`,
        ].join("");
        context.render(
          "Work",
          `${notice(url)}${store.banner}${tabs(
            TAB_NAMES.map((name) => ({
              href: tabHref(name),
              label: TAB_LABELS[name],
              count: counts[name],
              you: name === "needs" && needsCount > 0,
              current: tab === name,
            })),
          )}${tabSelect({
            action: "/work",
            name: "tab",
            label: "Show",
            options: TAB_NAMES.map((name) => ({
              value: name,
              label: TAB_LABELS[name],
              count: counts[name],
              selected: tab === name,
            })),
            after: phoneLine,
          })}${body}`,
          {
            actions: buttonLink(formHref("/work/new", back), "Request work", {
              variant: "primary",
            }),
            section: "/work",
            picker: true,
            refreshSeconds: admissionsFor(factory.intake).busy()
              ? ADMITTING_RELOAD_SECONDS
              : handoffsFor(factory.pipeline).busy()
                ? SENDING_RELOAD_SECONDS
                : RELOAD_SECONDS,
          },
        );
      },
    },
    {
      method: "GET",
      path: /^\/work\/new$/,
      handle: (context) => {
        show(
          context,
          200,
          // Request it again on an abandoned task fills in its repo and title.
          requestPage(backTo(context.url.searchParams.get("back"), "/work"), {
            repo: context.url.searchParams.get("repo") ?? context.shell?.project ?? "",
            title: (context.url.searchParams.get("title") ?? "").slice(0, MAX_TITLE),
            body: "",
          }),
        );
      },
    },
    {
      method: "POST",
      path: /^\/work\/issues\/file$/,
      handle: async (context) => {
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), "/work");
        const values: RequestValues = {
          repo: fields.get("repo") ?? "",
          title: (fields.get("title") ?? "").trim(),
          body: typedText(fields.get("body")),
        };
        const config = requestRepos();
        const errors: { repo?: string; title?: string; body?: string } = {};
        if (config.ok && !config.value.repos.includes(values.repo)) {
          errors.repo = "Choose one of the factory's projects.";
        }
        if (values.title === "") errors.title = "Say what to do.";
        else if (values.title.length > MAX_TITLE) {
          errors.title = `The title has ${String(values.title.length)} characters. GitHub allows ${String(MAX_TITLE)} characters.`;
        }
        if (values.body.length > MAX_DETAILS) {
          errors.body = `The details have ${String(values.body.length)} characters. The form takes ${String(MAX_DETAILS)}.`;
        }
        if (!config.ok || Object.keys(errors).length > 0) {
          show(context, config.ok ? 422 : 503, requestPage(back, values, errors));
          return;
        }
        let key: NoticeKey;
        try {
          // Filed as the owner's request: factory-filed, so it is admitted at once.
          const issue = await factory.intake.fileIssue(
            "owner",
            values.repo,
            values.title,
            values.body,
          );
          key = issue.state === "admitted" ? "issue-filed" : "issue-waiting";
        } catch (error) {
          console.error("Filing an issue from the dashboard failed", error);
          show(
            context,
            502,
            requestPage(back, values, {
              problem: callout(
                "err",
                "The issue was not filed",
                "GitHub refused the issue, or the project was removed meanwhile. The service log has the error. What you typed is still here.",
              ),
            }),
          );
          return;
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "GET",
      path: /^\/work\/(\d+)\/(lead|abandon)$/,
      handle: (context) => {
        const lead = context.params[1] === "lead";
        const item = taskFor(factory, context, lead ? "Send to lead" : "Abandon task");
        if (item === undefined) return;
        const back = backTo(context.url.searchParams.get("back"), `/work/${String(item.id)}`);
        show(context, 200, lead ? leadPage(item, back) : abandonPage(item, back));
      },
    },
    {
      method: "GET",
      path: /^\/work\/(\d+)\/(park|unpark)$/,
      handle: (context) => {
        const park = context.params[1] === "park";
        const item = taskFor(factory, context, park ? "Park task" : "Resume task");
        if (item === undefined) return;
        const back = backTo(context.url.searchParams.get("back"), `/work/${String(item.id)}`);
        show(context, 200, park ? parkPage(item, back) : unparkPage(item, back));
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/park$/,
      handle: async (context) => {
        const id = Number(context.params[0]);
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), `/work/${String(id)}`);
        const hours = (fields.get("hours") ?? "").trim();
        const note = typedText(fields.get("note"));
        const version = (fields.get("version") ?? "").trim();
        const errors: { hours?: string; note?: string } = {};
        if (note.length > MAX_NOTE) {
          errors.note = `The note is too long. It takes ${String(MAX_NOTE)} characters.`;
        }
        if (!PARK_HOURS.some(([value]) => value === hours)) {
          errors.hours = "Choose when to be alerted again.";
        }
        if (Object.keys(errors).length > 0) {
          const item = taskFor(factory, context, "Park task");
          if (item === undefined) return;
          show(context, 422, parkPage(item, back, { hours, note }, errors));
          return;
        }
        let key: NoticeKey = "parked";
        try {
          if (version === "") throw new Error("The version is empty.");
          await factory.pipeline.park(id, { hours: Number(hours), note, version });
        } catch (error) {
          console.error(`Parking task ${String(id)} from the dashboard failed`, error);
          key = "park-failed";
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/unpark$/,
      handle: async (context) => {
        const id = Number(context.params[0]);
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), `/work/${String(id)}`);
        const typed = typedText(fields.get("answer"));
        const version = (fields.get("version") ?? "").trim();
        const problem =
          typed.length > MAX_NOTE
            ? `The answer is too long. It takes ${String(MAX_NOTE)} characters.`
            : typed === ""
              ? "Give your answer, so the work can go on with it."
              : undefined;
        if (problem !== undefined) {
          const item = taskFor(factory, context, "Resume task");
          if (item === undefined) return;
          show(context, 422, unparkPage(item, back, problem, typed));
          return;
        }
        let key: NoticeKey = "unparked";
        try {
          if (version === "") throw new Error("The version is empty.");
          await factory.pipeline.unpark(id, typed, version);
        } catch (error) {
          key = failureNotice(error, "unpark-failed");
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/(send-to-lead|abandon)$/,
      handle: async (context) => {
        const id = Number(context.params[0]);
        const lead = context.params[1] === "send-to-lead";
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), `/work/${String(id)}`);
        const typed = typedText(fields.get(lead ? "note" : "reason"));
        const version = (fields.get("version") ?? "").trim();
        const limit = `It takes ${String(MAX_NOTE)} characters.`;
        const problem =
          typed.length > MAX_NOTE
            ? lead
              ? `The note is too long. ${limit}`
              : `The reason is too long. ${limit}`
            : typed !== ""
              ? undefined
              : lead
                ? "Write a note for the lead."
                : "Say why you abandon it.";
        if (problem !== undefined) {
          const item = taskFor(factory, context, lead ? "Send to lead" : "Abandon task");
          if (item === undefined) return;
          show(
            context,
            422,
            lead ? leadPage(item, back, problem, typed) : abandonPage(item, back, problem, typed),
          );
          return;
        }
        if (lead) {
          redirect(context.response, withNotice(back, await sendToLead(id, typed, version)));
          return;
        }
        let key: NoticeKey = "abandoned";
        try {
          if (version === "") throw new Error("The version is empty.");
          await factory.pipeline.abandon(id, `${OWNER_ABANDONED}${typed}`, version);
        } catch (error) {
          key = failureNotice(error, "abandon-failed");
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/hold-merge$/,
      handle: async (context) => {
        const id = Number(context.params[0]);
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), `/work/${String(id)}`);
        const hold = fields.get("hold") === "on";
        let key: NoticeKey = hold ? "merge-held" : "merge-hold-cleared";
        try {
          if (fields.get("hold") !== "on" && fields.get("hold") !== "off") {
            throw new Error("The hold is neither on nor off.");
          }
          await factory.pipeline.setHoldMerge(id, hold);
        } catch (error) {
          key = failureNotice(error, "merge-hold-failed");
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "POST",
      path: /^\/work\/(\d+)\/issue-text$/,
      handle: async (context) => {
        const id = Number(context.params[0]);
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), `/work/${String(id)}`);
        let key: NoticeKey = "issue-text-accepted";
        try {
          factory.tasks.acceptIssueText(id, (fields.get("digest") ?? "").trim());
        } catch (error) {
          console.error(`Accepting the issue text of task ${String(id)} failed`, error);
          key = "issue-text-refused";
        }
        redirect(context.response, withNotice(back, key));
      },
    },
    {
      method: "GET",
      path: /^\/work\/(\d+)$/,
      handle: (context) => {
        const { url, params, store } = context;
        const id = Number(params[0]);
        const found = store.read("the task", () => factory.tasks.find(id));
        if (!found.ok) {
          context.storeDown("Task", { section: "/work", crumbs: taskCrumbs(id) });
          return;
        }
        const item = found.value;
        if (item === undefined) {
          context.notFound(
            "No such task",
            'This task does not exist. <a href="/work">Back to Work</a>',
            { section: "/work", crumbs: [["Work", "/work"], ["Not found"]] },
          );
          return;
        }
        const events = store.read("task events", () => factory.tasks.events(id));
        const threads = store.read("task threads", () => factory.events.forTask(id));
        const approved = store.read("the review", () =>
          item.headSha === null ? false : factory.tasks.approvedAt(id, item.headSha),
        );
        const notes = store.read("the findings left open", () => factory.tasks.openNotes(id));
        const reviews = store.read("the reviews", () => factory.tasks.reviews(id));
        const labels = workerLabels(factory);
        const back = `/work/${String(id)}`;
        // A queue place that cannot be read only leaves the place out, so it adds no banner.
        const places =
          item.stage === "Queued" ? read("the queue", () => queuePlaces(factory)) : undefined;
        const place = places?.ok === true ? places.value.get(id) : undefined;
        const held = heldStage(item, events.ok ? events.value : undefined);
        const track =
          held === undefined
            ? undefined
            : tracker(item, held, events.ok ? events.value : undefined);
        const handoffs = handoffsFor(factory.pipeline);
        const log = events.ok ? events.value : [];
        const threadList = threads.ok ? threads.value : [];

        const threadRows = !threads.ok
          ? empty("Threads could not be read.")
          : threadList.length === 0
            ? empty("None yet.")
            : rowList(
                threadList.map((thread) => ({
                  title: thread.kind === "review" ? "Review" : "Implement",
                  href: threadHref(thread),
                  wholeRow: true,
                  sub: escapeHtml(
                    `${labels.get(thread.environmentId) ?? thread.environmentId}, ${providerName(thread.providerInstanceId)}, ${thread.model}${effortText(thread.effort)}`,
                  ),
                  aside: threadStatus(thread),
                })),
              );
        const main = `${brief(item)}${proof(item, approved, reviews.ok ? reviews.value : [], log, threadList, evidenceRow(factory, item), track?.step ?? "", now())}${openFindings(notes, now())}${section(
          {
            title: "History",
            className: "o3",
            body: !events.ok
              ? empty("The task's history could not be read.")
              : log.length === 0
                ? empty("Nothing has happened yet.")
                : history(log, now(), zoneOf(context.request)),
          },
        )}`;
        const side = `${section({
          title: "Threads",
          className: "o2",
          count: threads.ok ? threadList.length : undefined,
          body: threadRows,
        })}${section({
          title: "Merge",
          className: "o4",
          body: `<div class="merge-state">${mergeState(item)}</div>`,
        })}${section({ title: "Details", className: "o5", body: details(item, threadList, now()) })}`;

        context.render(
          taskLabel(item),
          `${facts(item, labels, log, now())}${notice(url)}${store.banner}${
            track === undefined ? "" : `<div class="tracker">${track.html}</div>`
          }${taskCallout(item, back, place, handoffs.state(item), now())}${issueChangedCallout(item, back)}<div class="cols-main"><div class="main-col">${main}</div><div class="side-col">${side}</div></div>${evidenceScript(factory, item)}`,
          {
            headingHtml:
              item.issueNumber === null
                ? escapeHtml(taskLabel(item))
                : `<a class="inum" href="${escapeHtml(issueUrl(item.repo, item.issueNumber))}" target="_blank" rel="noopener noreferrer" title="Issue #${String(item.issueNumber)} on GitHub">#${String(item.issueNumber)}<span class="sr-only"> (opens in a new tab)</span></a> ${escapeHtml(item.title)}`,
            crumbActions: taskMenu(item, back),
            section: "/work",
            crumbs: taskCrumbs(id),
            refreshSeconds:
              handoffs.state(item) === "sending" ? SENDING_RELOAD_SECONDS : RELOAD_SECONDS,
          },
        );
      },
    },
    {
      method: "GET",
      path: /^\/threads\/([^/]+)\/([^/]+)$/,
      handle: (context) => {
        const { params, store } = context;
        let environmentId: string;
        let threadId: string;
        try {
          environmentId = decodeURIComponent(params[0] ?? "");
          threadId = decodeURIComponent(params[1] ?? "");
        } catch {
          environmentId = "";
          threadId = "";
        }
        const thread = store.read("the thread", () =>
          factory.events.thread(environmentId, threadId),
        );
        const items = store.read("thread items", () =>
          factory.events.items(environmentId, threadId),
        );
        if (!thread.ok || !items.ok) {
          context.storeDown("Thread", {
            section: "/work",
            crumbs: [["Work", "/work"], ["Thread"]],
          });
          return;
        }
        if (thread.value === undefined) {
          context.notFound("No such thread", "Hephaestus has no record of this thread.", {
            section: "/work",
            crumbs: [["Work", "/work"], ["Not found"]],
          });
          return;
        }
        const record = thread.value;
        const crumbs: Crumb[] = [
          ["Work", "/work"],
          ...(record.taskId === null
            ? []
            : [[`Task ${record.taskId}`, `/work/${encodeURIComponent(record.taskId)}`] as const]),
          ["Thread"],
        ];
        const transcript =
          items.value.length === 0
            ? empty("No activity recorded yet.")
            : `<div class="term" tabindex="0" role="region" aria-label="Transcript"><ol class="log">${items.value
                .map((item) => {
                  const kind = item.type.includes("assistant")
                    ? "agent"
                    : item.type.includes("command") || item.type.includes("tool")
                      ? "tool"
                      : "";
                  return `<li${kind === "" ? "" : ` class="${kind}"`}><span class="n">${String(item.position)}</span><span class="who">${escapeHtml(item.type.replaceAll("_", " "))}${item.status === "completed" ? "" : `<br>${escapeHtml(item.status.replaceAll("_", " "))}`}</span><span class="what">${escapeHtml(item.text)}</span></li>`;
                })
                .join("")}</ol></div>`;
        context.render(
          record.title,
          section({
            title: "Transcript",
            count: items.value.length,
            right: `<span class="muted">Started ${when(record.createdAt, now())}</span>`,
            body: transcript,
          }),
          {
            lede: `${threadStatus(record)}${DOT}${escapeHtml(
              `${workerLabels(factory).get(record.environmentId) ?? record.environmentId}, ${providerName(record.providerInstanceId)}, ${record.model}${effortText(record.effort)}`,
            )}${DOT}config v${String(record.configVersion)}`,
            section: "/work",
            crumbs,
            // An ended transcript changes no more, and a reload would lose the reader's place in it.
            ...(isRunning(record) ? { refreshSeconds: RELOAD_SECONDS } : {}),
          },
        );
      },
    },
  ];
}

/** How a thread's effort reads after its model: nothing when none was set, as the model's default ran. */
function effortText(effort: string | null | undefined): string {
  return effort === null || effort === undefined ? "" : `, ${effort} effort`;
}
