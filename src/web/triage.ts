import { setTimeout as delay } from "node:timers/promises";
import { projectFor } from "../config/document.js";
import type { SubIssue } from "../factory/github.js";
import {
  RejectedWithoutGitHubError,
  isOutside,
  waitingTops,
  type TrackedIssue,
} from "../factory/intake.js";
import type { Suggestion } from "../factory/screener.js";
import type { SuggestionState } from "../factory/suggestions.js";
import { ADMIT_WAIT_MS, ADMITTING_RELOAD_SECONDS, admissionsFor } from "./admissions.js";
import {
  STORE_ERROR,
  form,
  issueUrl,
  issueWhy,
  notice,
  noticeFor,
  read,
  withNotice,
  type FactoryPages,
  type NoticeKey,
} from "./factory.js";
import {
  backTo,
  callout,
  checkbox,
  empty,
  escapeHtml,
  externalLink,
  icon,
  layout,
  type IconName,
  pageHead,
  statusText,
} from "./html.js";
import { redirect, sendHtml, type Route, type RouteContext } from "./http.js";

export const TRIAGE_SCRIPT_PATH = "/assets/triage.js";

const TRIAGE_SCRIPT_TAG = `<script src="${TRIAGE_SCRIPT_PATH}" defer></script>`;

/**
 * The Triage page's keys and selection. j and k open the next and previous
 * issue, x selects the open one, a admits it, and r opens its Reject form;
 * no key acts while focus is in a text field or with a modifier held, and a
 * and r do nothing while the open issue is hidden. The
 * selection is kept in the tab's session storage, so it survives opening
 * another issue, which loads a new page, and a live refresh, which swaps the
 * list in again; acting on the selection clears it. The bulk buttons show,
 * with the count, only while something is selected. Without scripts each row
 * is a link, the boxes and bulk buttons post as a form, and only the keys and
 * Select all are missing.
 */
export const TRIAGE_SCRIPT = `(function () {
  if (!document.querySelector("[data-triage]")) return;
  var KEY = "hephaestus-triage-picks";

  function all(selector) {
    return Array.prototype.slice.call(document.querySelectorAll(selector));
  }

  function stored() {
    try {
      var value = JSON.parse(sessionStorage.getItem(KEY) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (e) {
      return [];
    }
  }

  function store(values) {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(values));
    } catch (e) {
      // The selection then lasts only as long as the page.
    }
  }

  // On a phone the open issue's pane is hidden while the list shows, and a key must not act on it unseen.
  function shown(el) {
    return !!el && (!el.getClientRects || el.getClientRects().length > 0);
  }

  function changed() {
    var boxes = all("input[data-triage-pick]");
    var picked = boxes.filter(function (box) { return box.checked; });
    var n = picked.length;
    var count = document.querySelector("[data-triage-count]");
    if (count) count.textContent = n > 0 ? n + " selected" : boxes.length + " shown";
    all("[data-triage-bulk]").forEach(function (el) { el.hidden = n === 0; });
    all("[data-triage-idle]").forEach(function (el) { el.hidden = n > 0; });
    all("[data-triage-label]").forEach(function (button) {
      button.textContent = button.getAttribute("data-triage-label") + " " + n;
    });
    var every = document.getElementById("triage-all");
    if (every) every.checked = n > 0 && n === boxes.length;
    store(picked.map(function (box) { return box.value; }));
  }

  function restore() {
    var keep = stored();
    all("input[data-triage-pick]").forEach(function (box) {
      box.checked = keep.indexOf(box.value) >= 0;
    });
    all("[data-triage-js]").forEach(function (el) { el.hidden = false; });
    changed();
  }

  document.addEventListener("change", function (event) {
    var target = event.target;
    if (!target || !target.hasAttribute) return;
    if (target.id === "triage-all") {
      all("input[data-triage-pick]").forEach(function (box) { box.checked = target.checked; });
      changed();
    } else if (target.hasAttribute("data-triage-pick")) {
      changed();
    }
  });

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.closest || !target.closest("[data-triage-clear]")) return;
    event.preventDefault();
    all("input[data-triage-pick]").forEach(function (box) { box.checked = false; });
    changed();
  });

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form || !form.hasAttribute || !form.hasAttribute("data-triage-clears")) return;
    // Reject for the selection only opens the reason form, so the selection stays until it is sent.
    var submitter = event.submitter;
    if (submitter && submitter.hasAttribute && submitter.hasAttribute("data-triage-keep")) return;
    store([]);
  });

  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    var target = event.target;
    var tag = target && target.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return;
    if (tag === "INPUT" && target.type !== "checkbox") return;
    if (target && target.isContentEditable) return;
    var rows = all("a[data-triage-row]");
    var at = -1;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute("aria-current") === "true") at = i;
    }
    var key = event.key;
    if (key === "j" || key === "k") {
      if (at < 0) return;
      var next = rows[key === "j" ? at + 1 : at - 1];
      if (!next) return;
      event.preventDefault();
      location.assign(next.href);
    } else if (key === "x") {
      if (at < 0) return;
      var value = rows[at].getAttribute("data-triage-row");
      var box = all("input[data-triage-pick]").filter(function (b) { return b.value === value; })[0];
      if (!box) return;
      event.preventDefault();
      box.checked = !box.checked;
      changed();
    } else if (key === "a") {
      var admit = document.querySelector("form[data-triage-admit]");
      if (!shown(admit)) return;
      event.preventDefault();
      if (admit.requestSubmit) admit.requestSubmit();
      else admit.submit();
    } else if (key === "r") {
      var reject = document.querySelector("a[data-triage-reject]");
      if (!shown(reject)) return;
      event.preventDefault();
      location.assign(reject.href);
    }
  });

  document.addEventListener("hephaestus:live-swap", restore);
  restore();
})();
`;

/** How an issue is named in a form field and in the page's address: `owner/name#number`. */
function issueKey(issue: Pick<TrackedIssue, "repo" | "number">): string {
  return `${issue.repo}#${String(issue.number)}`;
}

function parseKey(value: string): { repo: string; number: number } | undefined {
  const at = value.lastIndexOf("#");
  const repo = value.slice(0, at);
  const number = Number(value.slice(at + 1));
  return at > 0 && Number.isInteger(number) && number > 0 ? { repo, number } : undefined;
}

/** "1 issue waits" or "3 issues wait", for Home's row. */
export function waitingLine(count: number): string {
  return count === 1 ? "1 issue waits for triage" : `${String(count)} issues wait for triage`;
}

const HOUR = 3_600_000;

/** How long an issue has waited since Hephaestus first saw it, as "3 days". */
function waited(iso: string, now: number): string {
  const hours = Math.max(0, Math.floor((now - Date.parse(iso)) / HOUR));
  if (Number.isNaN(hours)) return "";
  if (hours < 1) return "under an hour";
  if (hours < 24) return hours === 1 ? "1 hour" : `${String(hours)} hours`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${String(days)} days`;
}

type Sort = "old" | "new";
type Verdict = Suggestion["verdict"];
const VERDICTS: readonly Verdict[] = ["admit", "reject", "ask"];

/** How the list is shown: its order, and the suggested verdict it is filtered to, if any. */
interface Order {
  sort: Sort;
  verdict: Verdict | undefined;
}

/** Builds a Triage address that keeps the sort and the verdict filter. */
function triageLink(
  order: Order,
  options: { issue?: Pick<TrackedIssue, "repo" | "number">; reject?: boolean } = {},
): string {
  const query = new URLSearchParams();
  if (order.sort === "new") query.set("sort", "new");
  if (order.verdict !== undefined) query.set("verdict", order.verdict);
  if (options.issue !== undefined) query.set("issue", issueKey(options.issue));
  if (options.reject === true) query.set("reject", "1");
  const rest = query.toString();
  return rest === "" ? "/triage" : `/triage?${rest}`;
}

function hidden(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function title(issue: TrackedIssue): string {
  return `<span class="num">#${String(issue.number)}</span>${escapeHtml(issue.title)}`;
}

/**
 * One row of the list: an outside issue that waits, or under it, a sub-issue that does not, which
 * shows its state and has no box or pane.
 */
interface Row {
  depth: number;
  repo: string;
  number: number;
  title: string;
  /** The waiting issue the row opens; absent for a sub-issue shown only for its state. */
  issue?: TrackedIssue;
  /** What the row says instead of offering Admit and Reject. */
  status?: string;
}

/** The deepest a sub-issue's row is indented, so a deep tree still fits a phone. */
const MAX_INDENT = 4;

/** How deep Triage walks down a tree; GitHub nests sub-issues 8 levels at most. */
const MAX_TREE_DEPTH = 10;

interface View {
  /** The waiting issues in the order the list shows them, which j and k and Skip follow. */
  list: TrackedIssue[];
  /** The rows of the list: each waiting tree's top issue with its tree under it. */
  rows: Row[];
  order: Order;
  current: TrackedIssue | undefined;
  /** The selection whose Reject form is open. */
  picks: TrackedIssue[];
  rejecting: boolean;
  /** Whether the page shows more than one project, so each row names its repo. */
  manyProjects: boolean;
  now: number;
  /** Each listed issue's suggestion, by its key; empty while suggestions are off. */
  states: Map<string, SuggestionState>;
  /** The outside issues that wait, by issue number in each repo, for related and duplicate links. */
  waiting: Map<string, TrackedIssue>;
  /** The open issue's question as the owner last typed it, when GitHub refused to post it. */
  draft?: string;
}

function stateOf(view: View, issue: Pick<TrackedIssue, "repo" | "number">): SuggestionState {
  return view.states.get(issueKey(issue).toLowerCase()) ?? { kind: "off" };
}

/** The verdict an issue's suggestion gives now: an asked issue counts as ask. */
function verdictOf(state: SuggestionState): Verdict | undefined {
  if (state.kind === "asked") return "ask";
  return state.kind === "ready" ? state.suggestion.verdict : undefined;
}

/** Whether a question may be posted for the issue now: its current suggestion is an ask. */
function askable(state: SuggestionState): Suggestion | undefined {
  return (state.kind === "ready" || state.kind === "stale") &&
    state.suggestion.verdict === "ask" &&
    state.suggestion.question !== null
    ? state.suggestion
    : undefined;
}

const VERDICT_CHIPS: Record<Verdict, [IconName, string]> = {
  admit: ["ok", "Admit"],
  reject: ["x", "Reject"],
  ask: ["q", "Ask for detail"],
};

function sg(kind: string, mark: IconName, label: string): string {
  return `<span class="sg ${kind}">${icon(mark)}${escapeHtml(label)}</span>`;
}

/** The suggestion's mark in a row of the list. */
function chip(state: SuggestionState): string {
  switch (state.kind) {
    case "off":
      return "";
    case "reading":
    case "stale":
      return sg("reading", "loop", "Reading");
    case "failed":
      return sg("none", "warn", "No suggestion");
    case "asked":
      return sg("asked", "clock", "Asked");
    case "ready": {
      const [mark, label] = VERDICT_CHIPS[state.suggestion.verdict];
      const size =
        state.suggestion.verdict === "admit" ? `<span>size ${state.suggestion.size}</span>` : "";
      return `${sg(state.suggestion.verdict, mark, label)}${size}`;
    }
  }
}

function listHtml(view: View, admissions: ReturnType<typeof admissionsFor>): string {
  const { list, order, current } = view;
  const rows = view.rows
    .map((row) => {
      const key = `${row.repo}#${String(row.number)}`;
      const open = `<li class="q${row.issue !== undefined && row.issue === current ? " cur" : ""}${row.depth >= MAX_INDENT ? " deep" : ""}" data-depth="${String(row.depth)}" data-key="${escapeHtml(key)}">`;
      const issue = row.issue;
      if (issue === undefined) {
        const meta = [
          statusText(row.status === "Admitted" ? "done" : "off", row.status ?? ""),
          `<span>${escapeHtml(row.repo)}</span>`,
          externalLink(issueUrl(row.repo, row.number), "GitHub"),
        ].join("");
        return `${open}<span class="cbwrap"></span><span class="pick static"><span class="t"><span class="num">#${String(row.number)}</span>${escapeHtml(row.title)}</span><span class="m">${meta}</span></span></li>`;
      }
      const isCurrent = issue === current;
      const admission = admissions.state(issue.repo, issue.number);
      const meta = [
        chip(stateOf(view, issue)),
        ...(admission === "admitting" ? [statusText("run", "Admitting")] : []),
        ...(admission === "failed" ? [statusText("bad", "Admitting failed")] : []),
        `<span>${escapeHtml(waited(issue.createdAt, view.now))}</span>`,
        `<span>${escapeHtml(issue.author)}</span>`,
        ...(view.manyProjects || row.depth > 0 ? [`<span>${escapeHtml(issue.repo)}</span>`] : []),
      ].join("");
      return `${open}<span class="cbwrap"><input type="checkbox" class="cb" name="pick" value="${escapeHtml(key)}" form="triage-picks" aria-label="Select #${String(issue.number)}" data-triage-pick></span><a class="pick" data-triage-row="${escapeHtml(key)}"${isCurrent ? ' aria-current="true"' : ""} href="${escapeHtml(triageLink(order, { issue }))}"><span class="t">${title(issue)}</span><span class="m">${meta}</span></a></li>`;
    })
    .join("");
  const sortForm = `<form class="inline-field" method="get" action="/triage" data-triage-idle><label><span class="sr-only">Sort</span><select name="sort" data-submit-on-change><option value="old"${order.sort === "old" ? " selected" : ""}>Oldest first</option><option value="new"${order.sort === "new" ? " selected" : ""}>Newest first</option></select></label>${order.verdict === undefined ? "" : hidden("verdict", order.verdict)}<noscript><button type="submit">Apply</button></noscript></form>`;
  const bulk = `<span class="acts" data-triage-bulk><button type="submit" form="triage-picks" class="primary" name="back" value="${escapeHtml(triageLink(order))}" data-triage-label="Admit">Admit selected</button><button type="submit" form="triage-picks" formaction="/triage/reject-selected" data-triage-keep data-triage-label="Reject">Reject selected</button><button type="button" class="link" data-triage-clear data-triage-js hidden>Clear</button></span>`;
  return `<section class="tri-list" aria-label="Issues"><form id="triage-picks" method="post" action="/triage/admit" data-triage-clears>${order.sort === "new" ? hidden("sort", "new") : ""}${order.verdict === undefined ? "" : hidden("verdict", order.verdict)}</form><div class="lhead"><span class="cbwrap"><input type="checkbox" class="cb" id="triage-all" aria-label="Select all shown" data-triage-js hidden></span><span class="grow" data-triage-count>${String(list.length)} shown</span>${bulk}${sortForm}</div><ul class="qlist">${rows}</ul><p class="lfoot"><kbd>j</kbd> <kbd>k</kbd> move &middot; <kbd>x</kbd> select &middot; <kbd>a</kbd> admit &middot; <kbd>r</kbd> reject</p></section>`;
}

function bodyHtml(issue: TrackedIssue): string {
  if (issue.body === null) return empty("Hephaestus reads the issue's text on its next check.");
  if (issue.body.trim() === "") return empty("The issue has no description.");
  return `<div class="issue-body">${escapeHtml(issue.body)}</div>`;
}

function rejectForm(issues: readonly TrackedIssue[], back: string, cancel: string): string {
  const one = issues.length === 1 ? issues[0] : undefined;
  const label = one === undefined ? "" : `#${String(one.number)}`;
  const tree = one?.container === true ? " and its tree" : "";
  return `<form class="rejform" method="post" action="/triage/reject"${one === undefined ? " data-triage-clears" : ""}>${issues
    .map((issue) => hidden("issue", issueKey(issue)))
    .join(
      "",
    )}${hidden("back", back)}<div class="field"><label for="reject-reason">Reason (optional)</label><textarea id="reject-reason" name="reason" rows="3"></textarea><span class="hint">Hephaestus keeps no copy. It is posted only if you tick the box below.</span></div>${checkbox(
    "comment",
    one === undefined
      ? "Post the reason as a comment on each"
      : `Post the reason as a comment on ${label}`,
    { checked: true },
  )}${checkbox("close", one === undefined ? "Close each on GitHub" : `Close ${label} on GitHub`)}<div class="row-acts"><button type="submit" class="danger solid">${escapeHtml(one === undefined ? `Reject ${String(issues.length)} issues` : `Reject ${label}${tree}`)}</button><a class="link" href="${escapeHtml(cancel)}">Cancel</a></div></form>`;
}

const SIZES: Record<Suggestion["size"], string> = { S: "Small", M: "Medium", L: "Large" };
const URGENCIES: Record<Suggestion["urgency"], string> = {
  high: "High",
  normal: "Normal",
  low: "Low",
};

/** A link to each issue number: to its Triage pane while it waits, else to GitHub. */
function issueLinks(view: View, repo: string, numbers: readonly number[]): string {
  return numbers
    .map((number) => {
      const waiting = view.waiting.get(`${repo.toLowerCase()}#${String(number)}`);
      const text = `#${String(number)}${waiting === undefined ? "" : ` ${waiting.title}`}`;
      return waiting === undefined
        ? externalLink(issueUrl(repo, number), text)
        : `<a href="${escapeHtml(triageLink(view.order, { issue: waiting }))}">${escapeHtml(text)}</a>`;
    })
    .join(", ");
}

function suggestAgain(current: TrackedIssue, back: string, asLink: boolean): string {
  return `<form class="inline" method="post" action="/triage/suggest-again">${hidden("issue", issueKey(current))}${hidden("back", back)}<button type="submit"${asLink ? ' class="link"' : ""}>Suggest again</button></form>`;
}

/** A link in a draft question, which a hijacked suggestion could use to send the author elsewhere. */
const LINK = /https?:\/\/|www\./i;

/** The open issue's suggestion, in whatever state it is; nothing while suggestions are off. */
function suggestionHtml(view: View, current: TrackedIssue): string {
  const state = stateOf(view, current);
  const back = triageLink(view.order, { issue: current });
  const label = `#${String(current.number)}`;
  switch (state.kind) {
    case "off":
      return "";
    case "reading":
      return `<div class="blk" aria-busy="true"><h3>Suggestion</h3>${sg("reading", "loop", "Reading the issue and its comments")}<div class="skelline"></div><div class="skelline short"></div><div class="prov">${suggestAgain(current, back, true)}</div></div>`;
    case "failed":
      return `<div class="blk"><h3>Suggestion</h3>${sg("none", "warn", "No suggestion")}<p class="why">${escapeHtml(state.reason)} You can still admit or reject it yourself.</p><div>${suggestAgain(current, back, false)}</div></div>`;
    case "ready":
    case "stale":
    case "asked":
      break;
  }
  const { suggestion } = state;
  const [mark, verdict] = VERDICT_CHIPS[suggestion.verdict];
  const facts: [string, string][] = [
    ["Size", escapeHtml(SIZES[suggestion.size])],
    ["Urgency", `${URGENCIES[suggestion.urgency]}. ${escapeHtml(suggestion.urgencyReason)}`],
  ];
  if (suggestion.duplicates.length > 0) {
    facts.push(["Duplicate of", issueLinks(view, current.repo, suggestion.duplicates)]);
  }
  if (suggestion.related.length > 0) {
    facts.push(["Related", issueLinks(view, current.repo, suggestion.related)]);
  }
  const stale =
    state.kind === "stale"
      ? `<p class="flag">${icon("loop")}Out of date. The issue changed since this suggestion was made.</p>`
      : "";
  const agent = suggestion.addressedToAgent
    ? `<p class="flag">${icon("warn")}The issue holds text addressed to an AI agent. Read it yourself before you decide.</p>`
    : "";
  let question = "";
  if (state.kind === "asked") {
    question = `<p class="hint">You posted the question ${escapeHtml(waited(state.askedAt, view.now))} ago (${externalLink(state.questionUrl, "comment")}). It stays marked Asked until someone answers, and Hephaestus then suggests again.</p>`;
  } else if (suggestion.verdict === "ask" && suggestion.question !== null) {
    // A question GitHub refused comes back as the owner typed it.
    const draft = view.draft ?? suggestion.question;
    const warning = LINK.test(draft)
      ? `<p class="flag">${icon("warn")}The draft holds a link. Check where it goes before you post it.</p>`
      : "";
    question = `<form method="post" action="/triage/ask" class="draft">${hidden("issue", issueKey(current))}${hidden("back", back)}${hidden("made", suggestion.createdAt)}<label for="question" class="hint">Question to post on ${label}. Edit it before posting.</label><textarea id="question" name="question" rows="4">${escapeHtml(draft)}</textarea>${warning}<div class="row-acts"><button type="submit">Post question</button><span class="hint">The issue stays here, marked Asked, until someone answers.</span></div></form>`;
  }
  return `<div class="blk"><h3>Suggestion</h3>${stale}<div class="verdict">${sg(suggestion.verdict, mark, verdict)}</div><p class="why">${escapeHtml(suggestion.reason)}</p>${agent}<dl class="facts">${facts
    .map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`)
    .join(
      "",
    )}</dl>${question}<div class="prov"><span>Suggested ${escapeHtml(waited(suggestion.createdAt, view.now))} ago.</span>${suggestAgain(current, back, true)}</div></div><div class="blk"><h3>What the work would be</h3><p class="work">${escapeHtml(suggestion.summary)}</p></div>`;
}

/** Whether the open issue shows a draft question, whose edits a reload would lose. */
function showsDraft(view: View): boolean {
  return view.current !== undefined && askable(stateOf(view, view.current)) !== undefined;
}

function detailHtml(view: View, admissions: ReturnType<typeof admissionsFor>): string {
  const { list, order, current } = view;
  const back = `<a class="back btn" href="${escapeHtml(triageLink(order))}">${icon("back")}All issues</a>`;
  if (view.rejecting && view.picks.length > 0) {
    const items = view.picks
      .map(
        (issue) =>
          `<li>${externalLink(issueUrl(issue.repo, issue.number), `#${String(issue.number)} ${issue.title}`)}</li>`,
      )
      .join("");
    return `<section class="tri-detail" aria-label="Selected issues"><div class="dpad">${back}<div class="dtop"><h2>Reject ${String(view.picks.length)} ${view.picks.length === 1 ? "issue" : "issues"}</h2></div><div class="blk"><ul class="picked">${items}</ul></div></div>${rejectForm(view.picks, triageLink(order), triageLink(order))}</section>`;
  }
  if (current === undefined) {
    return `<section class="tri-detail" aria-label="Selected issue"><div class="dpad">${empty("Pick an issue on the left.")}</div></section>`;
  }
  const at = list.indexOf(current);
  const next = list[at + 1] ?? list[at - 1];
  const afterward = triageLink(order, next === undefined ? {} : { issue: next });
  const label = `#${String(current.number)}`;
  const admission = admissions.state(current.repo, current.number);
  const meta = [
    `<span>${escapeHtml(current.repo)}</span>`,
    `<span>${escapeHtml(issueWhy(current).replace(/\.$/, ""))}</span>`,
    `<span>Waiting ${escapeHtml(waited(current.createdAt, view.now))}</span>`,
    externalLink(issueUrl(current.repo, current.number), "Open on GitHub"),
  ].join("");
  let actions: string;
  if (view.rejecting) {
    actions = rejectForm([current], afterward, triageLink(order, { issue: current }));
  } else if (admission === "admitting") {
    actions = `<div class="dacts">${statusText("run", `Admitting ${label}`)}</div>`;
  } else {
    const failed =
      admission === "failed"
        ? `<p class="dfail">${statusText("bad", `Admitting ${label} failed`)} The service log has the error.</p>`
        : "";
    const following = list[at + 1];
    const skip =
      following === undefined
        ? ""
        : `<a class="link" href="${escapeHtml(triageLink(order, { issue: following }))}">Skip</a>`;
    const tree = current.container ? " and its tree" : "";
    actions = `${failed}<div class="dacts"><form class="inline" method="post" action="/triage/admit" data-triage-admit>${hidden("issue", issueKey(current))}${hidden("back", afterward)}<button type="submit" class="primary">Admit ${label}${tree}</button></form><a class="btn" data-triage-reject href="${escapeHtml(triageLink(order, { issue: current, reject: true }))}">Reject ${label}${tree}</a>${skip}<span class="grow"></span><span class="keys"><kbd>a</kbd> admit &middot; <kbd>r</kbd> reject</span></div>`;
  }
  const treeNote = current.container
    ? `<p class="hint">${escapeHtml(label)} has sub-issues, so it gets no task of its own. Admit admits each issue under it that waits, and each one without sub-issues in a factory project gets a task, now and when one is added later. Reject rejects every issue under it that waits; a comment or close goes on ${escapeHtml(label)} only.</p>`
    : "";
  return `<section class="tri-detail" aria-label="Selected issue"><div class="dpad">${back}<div class="dtop"><h2>${title(current)}</h2><div class="dmeta">${meta}</div></div>${suggestionHtml(view, current)}<div class="blk"><h3>Issue</h3>${bodyHtml(current)}</div>${treeNote}</div>${actions}</section>`;
}

/** Oldest first by when Hephaestus first saw the issue, then by number; or the reverse. */
function sorted(issues: readonly TrackedIssue[], sort: Sort): TrackedIssue[] {
  const oldest = [...issues].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.repo.localeCompare(b.repo) || a.number - b.number,
  );
  return sort === "new" ? oldest.reverse() : oldest;
}

/** The issues the posted values name, in the order given, each once. */
function named(values: readonly string[]): { repo: string; number: number }[] {
  const seen = new Set<string>();
  const found: { repo: string; number: number }[] = [];
  for (const value of values) {
    const parsed = parseKey(value);
    if (parsed === undefined) continue;
    const id = `${parsed.repo.toLowerCase()}#${String(parsed.number)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    found.push(parsed);
  }
  return found;
}

/** What one Triage page shows besides the list: which issue is open, and whether its Reject form is. */
interface Request {
  order: Order;
  /** The issue the address names, as `owner/name#number`. */
  issue: string | null;
  /** The selection whose Reject form is open. */
  picks: readonly string[];
  rejecting: boolean;
  /** A notice for a page rendered straight from a post, which has no address to carry one. */
  notice?: NoticeKey;
  /** The open issue's question as the owner typed it, when GitHub refused to post it. */
  draft?: string;
}

/**
 * The forms Triage posts carry a whole selection, which can name every issue that waits, so
 * they may be larger than the dashboard's other forms.
 */
const MAX_TRIAGE_FORM_BYTES = 1024 * 1024;

/** How many refused issues the address back names; more would make it too long to load. */
const MAX_NAMED_REFUSALS = 20;

/** The issues a Reject left rejected on Hephaestus but unchanged on GitHub, as links. */
function githubRefusals(url: URL): string {
  const refused = named(url.searchParams.getAll("github")).slice(0, MAX_NAMED_REFUSALS);
  if (refused.length === 0) return "";
  const more = Number(url.searchParams.get("github-more"));
  const links =
    refused
      .map(({ repo, number }) => externalLink(issueUrl(repo, number), `#${String(number)}`))
      .join(", ") + (Number.isInteger(more) && more > 0 ? ` and ${String(more)} more` : "");
  return callout(
    "err",
    "GitHub was not updated",
    `GitHub refused the comment or the close on ${links}. Hephaestus recorded each rejection. The service log has the error; make the change on GitHub if you still want it.`,
  );
}

/** The longest question Triage posts; GitHub takes at most 65,536 characters in a comment. */
const MAX_QUESTION_LENGTH = 65_000;

/** How often a page with a suggestion being read reloads to show it. */
const READING_RELOAD_SECONDS = 10;

/** The list's order and verdict filter as an address or a form gives them. */
function orderFrom(params: URLSearchParams): Order {
  const verdict = params.get("verdict");
  return {
    sort: params.get("sort") === "new" ? "new" : "old",
    verdict: VERDICTS.find((each) => each === verdict),
  };
}

/** The verdict filter over the list, with how many issues have each suggested verdict. */
function verdictFilter(
  all: readonly TrackedIssue[],
  verdictFor: (issue: TrackedIssue) => Verdict | undefined,
  order: Order,
): string {
  const count = (verdict: Verdict): number =>
    all.filter((issue) => verdictFor(issue) === verdict).length;
  const options: [Verdict | undefined, string, number][] = [
    [undefined, "All", all.length],
    ["admit", "Admit", count("admit")],
    ["reject", "Reject", count("reject")],
    ["ask", "Ask", count("ask")],
  ];
  return `<div class="seg" role="group" aria-label="Filter by suggestion">${options
    .map(
      ([verdict, label, n]) =>
        `<a href="${escapeHtml(triageLink({ sort: order.sort, verdict }))}"${order.verdict === verdict ? ' aria-current="true"' : ""}>${label}<span class="muted">&nbsp;${String(n)}</span></a>`,
    )
    .join("")}</div>`;
}

/** Counts of each suggested verdict among the outside issues, for Home's Triage row. */
export function verdictCounts(
  suggestions: NonNullable<FactoryPages["suggestions"]>,
  issues: readonly TrackedIssue[],
): string {
  const counts: Record<Verdict, number> = { admit: 0, reject: 0, ask: 0 };
  for (const issue of issues) {
    const verdict = verdictOf(suggestions.state(issue.repo, issue.number));
    if (verdict !== undefined) counts[verdict] += 1;
  }
  return `Suggested: admit ${String(counts.admit)}, reject ${String(counts.reject)}, ask for detail ${String(counts.ask)}.`;
}

function lowerKey(ref: { repo: string; number: number }): string {
  return `${ref.repo.toLowerCase()}#${String(ref.number)}`;
}

/**
 * The rows of one waiting issue tree: its top issue, then under each issue its sub-issues at
 * every depth, in GitHub's order. A sub-issue that waits too opens in the pane and recurses; any
 * other shows its state: admitted, rejected, closed, or not workable for one in a repo that is
 * not a factory project, whose own sub-issues follow it.
 */
function treeRows(factory: FactoryPages): (top: TrackedIssue) => Row[] {
  const tracked = factory.intake.issues();
  const byKey = new Map(tracked.map((issue) => [lowerKey(issue), issue]));
  const byParent = new Map<string, TrackedIssue[]>();
  for (const issue of tracked) {
    if (issue.parent === null) continue;
    const under = byParent.get(lowerKey(issue.parent)) ?? [];
    under.push(issue);
    byParent.set(lowerKey(issue.parent), under);
  }
  const projects = factory.store.list().find((version) => version.state === "deployed")
    ?.document.projects;
  const children = (parent: {
    repo: string;
    number: number;
  }): ({ tracked: TrackedIssue } | { sub: SubIssue })[] => {
    const found: ({ tracked: TrackedIssue } | { sub: SubIssue })[] = [];
    const used = new Set<string>();
    for (const sub of factory.intake.subIssues(parent.repo, parent.number)) {
      const issue = byKey.get(lowerKey(sub));
      if (issue === undefined) {
        found.push({ sub });
      } else if (issue.parent !== null && lowerKey(issue.parent) === lowerKey(parent)) {
        // A tracked issue moved since the list was read follows its newer parent link.
        found.push({ tracked: issue });
        used.add(lowerKey(issue));
      }
    }
    const rest = (byParent.get(lowerKey(parent)) ?? [])
      .filter((issue) => !used.has(lowerKey(issue)))
      .sort((a, b) => a.number - b.number);
    return [...found, ...rest.map((issue) => ({ tracked: issue }))];
  };
  return (top) => {
    const rows: Row[] = [
      { depth: 0, repo: top.repo, number: top.number, title: top.title, issue: top },
    ];
    const seen = new Set([lowerKey(top)]);
    // Under a sub-issue Hephaestus does not track, intake's links break, so an issue there that
    // waits heads a tree of its own and is only named here.
    const walk = (
      parent: { repo: string; number: number },
      depth: number,
      untracked = false,
    ): void => {
      if (depth > MAX_TREE_DEPTH) return;
      for (const child of children(parent)) {
        const ref = "tracked" in child ? child.tracked : child.sub;
        if (seen.has(lowerKey(ref))) continue;
        seen.add(lowerKey(ref));
        const row = { depth, repo: ref.repo, number: ref.number, title: ref.title };
        if ("tracked" in child && untracked) {
          rows.push({ ...row, status: "Listed on its own" });
        } else if ("tracked" in child) {
          const issue = child.tracked;
          if (isOutside(issue)) {
            rows.push({ ...row, issue });
            walk(issue, depth + 1);
          } else {
            const status = issue.closed
              ? "Closed"
              : issue.state === "admitted"
                ? "Admitted"
                : issue.state === "rejected"
                  ? "Rejected"
                  : "Waiting";
            rows.push({ ...row, status });
          }
        } else if (child.sub.state === "CLOSED") {
          rows.push({ ...row, status: "Closed" });
        } else if (projectFor(projects, child.sub.repo) === undefined) {
          rows.push({ ...row, status: "Not workable" });
          if (child.sub.container) walk(child.sub, depth + 1, true);
        } else {
          rows.push({ ...row, status: "Not read yet" });
        }
      }
    };
    walk(top, 1);
    return rows;
  };
}

/** The issues named, less any under another one named, which acting on that one covers. */
function withoutNested(
  factory: FactoryPages,
  chosen: readonly { repo: string; number: number }[],
): { repo: string; number: number }[] {
  const keys = new Set(chosen.map(lowerKey));
  return chosen.filter(
    ({ repo, number }) =>
      !factory.intake.ancestors(repo, number).some((above) => keys.has(lowerKey(above))),
  );
}

/** The Triage page, where the owner admits or rejects the issues opened outside Hephaestus. */
export function triageRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;

  function render(context: RouteContext, request: Request): void {
    const { response, url, shell } = context;
    const project = shell?.project;
    const admissions = admissionsFor(factory.intake);
    // Every project's, since a tree can hold a waiting sub-issue of a project the picker leaves out.
    const everyOutside = read("issues", () =>
      factory.intake.issues(["awaiting-owner"]).filter(isOutside),
    );
    const issues = everyOutside.ok
      ? {
          ok: true as const,
          value: everyOutside.value.filter(
            (issue) => project === undefined || issue.repo === project,
          ),
        }
      : everyOutside;
    const { order } = request;
    const all = sorted(issues.ok ? issues.value : [], order.sort);
    const outsideByKey = new Map(
      (everyOutside.ok ? everyOutside.value : []).map((issue) => [
        issueKey(issue).toLowerCase(),
        issue,
      ]),
    );
    const tops = waitingTops(all);
    const suggestions = factory.suggestions;
    const suggesting = suggestions?.enabled() === true;
    const states = new Map<string, SuggestionState>();
    if (suggestions !== undefined && suggesting) {
      for (const issue of all) {
        states.set(issueKey(issue).toLowerCase(), suggestions.state(issue.repo, issue.number));
      }
    }
    const verdictFor = (issue: TrackedIssue): Verdict | undefined => {
      const state = states.get(issueKey(issue).toLowerCase());
      return state === undefined ? undefined : verdictOf(state);
    };
    const verdict = suggesting ? order.verdict : undefined;
    const shownOrder: Order = { sort: order.sort, verdict };
    const shownTops =
      verdict === undefined ? tops : tops.filter((issue) => verdictFor(issue) === verdict);
    // One object for each issue, so the list, the open issue, and the selection agree.
    const rows = shownTops
      .flatMap(treeRows(factory))
      .map((row) =>
        row.issue === undefined
          ? row
          : { ...row, issue: outsideByKey.get(issueKey(row.issue).toLowerCase()) ?? row.issue },
      );
    const list = rows.flatMap((row) => (row.issue === undefined ? [] : [row.issue]));
    // An issue the address names opens even when the verdict filter leaves it out of the list.
    const find = (value: string | null): TrackedIssue | undefined =>
      value === null ? undefined : outsideByKey.get(value.toLowerCase());
    const asked = find(request.issue);
    const picks = [...new Set(request.picks.map(find))].filter(
      (issue): issue is TrackedIssue => issue !== undefined,
    );
    const bulkReject = request.rejecting && picks.length > 0 && asked === undefined;
    const view: View = {
      list,
      rows,
      order: shownOrder,
      current: bulkReject ? undefined : (asked ?? list[0]),
      picks: bulkReject ? picks : [],
      rejecting: request.rejecting && (bulkReject || asked !== undefined),
      manyProjects: project === undefined && new Set(list.map((issue) => issue.repo)).size > 1,
      now: now(),
      states,
      waiting: outsideByKey,
      ...(request.draft === undefined ? {} : { draft: request.draft }),
    };
    const filter = suggesting && all.length > 0 ? verdictFilter(tops, verdictFor, shownOrder) : "";
    // On a phone the list shows until an issue, or a selection to reject, is opened.
    const open = asked !== undefined || bulkReject;
    const body =
      all.length === 0
        ? issues.ok
          ? empty(
              "Issues opened on GitHub outside Hephaestus land here for you to admit or reject. Hephaestus checks each project for new issues every two minutes.",
            )
          : ""
        : `<div class="tri${open ? " open" : ""}" data-triage>${listHtml(view, admissions)}${list.length === 0 ? `<section class="tri-detail" aria-label="Selected issue"><div class="dpad">${empty("No issue has this suggestion.")}</div></section>` : detailHtml(view, admissions)}</div>${TRIAGE_SCRIPT_TAG}`;
    sendHtml(
      response,
      200,
      layout(
        "Triage",
        pageHead({ title: "Triage", ...(filter === "" ? {} : { actions: filter }) }) +
          notice(url) +
          (request.notice === undefined ? "" : noticeFor(request.notice)) +
          githubRefusals(url) +
          (issues.ok ? "" : STORE_ERROR) +
          body,
        {
          section: "/triage",
          shell,
          // A page with the reason field or a draft question open never reloads, so typed
          // text stays. One with a suggestion being read reloads to show it.
          ...(view.rejecting || showsDraft(view)
            ? { reload: false }
            : admissions.busy()
              ? { refreshSeconds: ADMITTING_RELOAD_SECONDS }
              : [...states.values()].some(
                    (state) => state.kind === "reading" || state.kind === "stale",
                  )
                ? { refreshSeconds: READING_RELOAD_SECONDS }
                : {}),
        },
      ),
    );
  }

  return [
    {
      method: "GET",
      path: /^\/triage$/,
      handle: (context) => {
        const { searchParams } = context.url;
        render(context, {
          order: orderFrom(searchParams),
          issue: searchParams.get("issue"),
          picks: [],
          rejecting: searchParams.get("reject") === "1",
        });
      },
    },
    {
      method: "POST",
      path: /^\/triage\/suggest-again$/,
      handle: async (context) => {
        const { response } = context;
        const fields = await form(context);
        const back = backTo(fields?.get("back") ?? null, "/triage");
        const suggestions = factory.suggestions;
        if (suggestions?.enabled() !== true) {
          redirect(response, withNotice(back, "suggestions-off"));
          return;
        }
        const chosen = named(fields?.getAll("issue") ?? [])[0];
        const issue =
          chosen === undefined ? undefined : factory.intake.issue(chosen.repo, chosen.number);
        if (issue === undefined || !isOutside(issue)) {
          redirect(response, withNotice(back, "triage-none"));
          return;
        }
        // The run takes minutes; the page shows it as Reading meanwhile.
        suggestions.suggestAgain(issue.repo, issue.number).catch((error: unknown) => {
          console.error(`Suggesting again for ${issueKey(issue)} failed`, error);
        });
        redirect(response, withNotice(back, "suggesting-again"));
      },
    },
    {
      method: "POST",
      path: /^\/triage\/ask$/,
      handle: async (context) => {
        const { response } = context;
        const fields = await form(context, MAX_TRIAGE_FORM_BYTES);
        if (fields === undefined) {
          redirect(response, withNotice("/triage", "too-large"));
          return;
        }
        const back = backTo(fields.get("back"), "/triage");
        const suggestions = factory.suggestions;
        if (suggestions?.enabled() !== true) {
          redirect(response, withNotice(back, "suggestions-off"));
          return;
        }
        const question = (fields.get("question") ?? "").trim();
        if (question === "") {
          redirect(response, withNotice(back, "ask-empty"));
          return;
        }
        if (question.length > MAX_QUESTION_LENGTH) {
          redirect(response, withNotice(back, "ask-too-long"));
          return;
        }
        const chosen = named(fields.getAll("issue"))[0];
        const issue =
          chosen === undefined ? undefined : factory.intake.issue(chosen.repo, chosen.number);
        if (issue === undefined || !isOutside(issue)) {
          redirect(response, withNotice(back, "triage-none"));
          return;
        }
        // Only the ask the page showed may be posted, so a resent form or one from before the
        // suggestion changed posts nothing.
        const ask = askable(suggestions.state(issue.repo, issue.number));
        if (ask === undefined || ask.createdAt !== fields.get("made")) {
          redirect(response, withNotice(back, "ask-stale"));
          return;
        }
        let url: string;
        try {
          url = await factory.intake.commentOnIssue(issue.repo, issue.number, question);
        } catch (error) {
          console.error(`Posting the question on ${issueKey(issue)} failed`, error);
          const order = orderFrom(new URL(back, "http://localhost").searchParams);
          render(context, {
            order,
            issue: issueKey(issue),
            picks: [],
            rejecting: false,
            notice: "ask-failed",
            draft: question,
          });
          return;
        }
        await suggestions.recordQuestion(issue.repo, issue.number, url);
        redirect(response, withNotice(back, "asked"));
      },
    },
    {
      method: "POST",
      path: /^\/triage\/reject-selected$/,
      handle: async (context) => {
        const fields = await form(context, MAX_TRIAGE_FORM_BYTES);
        if (fields === undefined) {
          redirect(context.response, withNotice("/triage", "too-large"));
          return;
        }
        const picks = fields.getAll("pick");
        const waiting = named(picks).some(({ repo, number }) => {
          const issue = factory.intake.issue(repo, number);
          return issue !== undefined && isOutside(issue);
        });
        // A page posted to has no address to reload, so an empty selection goes back to the list.
        if (!waiting) {
          redirect(context.response, withNotice("/triage", "triage-none"));
          return;
        }
        render(context, {
          order: orderFrom(fields),
          issue: null,
          picks,
          rejecting: true,
        });
      },
    },
    {
      method: "POST",
      path: /^\/triage\/admit$/,
      handle: async (context) => {
        const { response } = context;
        const fields = await form(context, MAX_TRIAGE_FORM_BYTES);
        if (fields === undefined) {
          redirect(response, withNotice("/triage", "too-large"));
          return;
        }
        const back = backTo(fields.get("back"), "/triage");
        const picks = named([...fields.getAll("issue"), ...fields.getAll("pick")]);
        // A picked issue under another picked one is admitted with that one's tree.
        const chosen = withoutNested(factory, picks);
        if (chosen.length === 0) {
          redirect(response, withNotice(back, "triage-none"));
          return;
        }
        const admissions = admissionsFor(factory.intake);
        const started: typeof chosen = [];
        const runs: Promise<boolean>[] = [];
        for (const { repo, number } of chosen) {
          const issue = factory.intake.issue(repo, number);
          if (issue === undefined || issue.state !== "awaiting-owner") continue;
          started.push({ repo, number });
          runs.push(admissions.start(repo, number));
        }
        const ended = await Promise.race([
          Promise.all(runs),
          delay(factory.admitWaitMs ?? ADMIT_WAIT_MS),
        ]);
        // An admission that failed by now counts even while others in the selection still run.
        const failed =
          chosen.length -
          started.length +
          started.filter(({ repo, number }) => admissions.state(repo, number) === "failed").length;
        const several = picks.length > 1;
        let key: NoticeKey;
        if (failed === chosen.length) {
          key = "admit-failed";
          // The notice reports the one issue's failure; with several, each keeps its mark.
          if (!several) for (const { repo, number } of chosen) admissions.forget(repo, number);
        } else if (failed > 0) key = "admitted-some";
        else if (ended === undefined) key = several ? "admitting-several" : "admitting";
        else key = several ? "admitted-several" : "admitted";
        redirect(response, withNotice(back, key));
      },
    },
    {
      method: "POST",
      path: /^\/triage\/reject$/,
      handle: async (context) => {
        const { response } = context;
        const fields = await form(context, MAX_TRIAGE_FORM_BYTES);
        if (fields === undefined) {
          redirect(response, withNotice("/triage", "too-large"));
          return;
        }
        const back = backTo(fields.get("back"), "/triage");
        const picked = named(fields.getAll("issue"));
        // A picked issue under another picked one is rejected with that one's tree.
        const chosen = withoutNested(factory, picked);
        if (chosen.length === 0) {
          redirect(response, withNotice(back, "triage-none"));
          return;
        }
        const options = {
          reason: fields.get("reason") ?? "",
          comment: fields.get("comment") === "1",
          close: fields.get("close") === "1",
        };
        let rejected = 0;
        const github: string[] = [];
        for (const { repo, number } of chosen) {
          try {
            await factory.intake.reject(repo, number, options);
            rejected += 1;
          } catch (error) {
            if (error instanceof RejectedWithoutGitHubError) {
              rejected += 1;
              github.push(issueKey({ repo, number }));
            } else {
              console.error(`Rejecting ${repo}#${String(number)} failed`, error);
            }
          }
        }
        const key: NoticeKey =
          rejected === 0
            ? "reject-failed"
            : rejected < chosen.length
              ? "rejected-some"
              : picked.length > 1
                ? "rejected-several"
                : "rejected";
        const query = new URLSearchParams();
        for (const value of github.slice(0, MAX_NAMED_REFUSALS)) query.append("github", value);
        if (github.length > MAX_NAMED_REFUSALS) {
          query.set("github-more", String(github.length - MAX_NAMED_REFUSALS));
        }
        const extra = query.toString();
        redirect(response, `${withNotice(back, key)}${extra === "" ? "" : `&${extra}`}`);
      },
    },
  ];
}
