import { setTimeout as delay } from "node:timers/promises";
import {
  RejectedWithoutGitHubError,
  isAuditFinding,
  waitsOnTriage,
  issueKey,
  topOf,
  treeTops,
  type TrackedIssue,
  type TreeStatus,
} from "../factory/intake.js";
import type { Suggestion } from "../factory/screener.js";
import type { SuggestionState } from "../factory/suggestions.js";
import { markdownHtml } from "./markdown.js";
import { ADMIT_WAIT_MS, ADMITTING_RELOAD_SECONDS, admissionsFor } from "./admissions.js";
import {
  issueUrl,
  notice,
  noticeFor,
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
  type IconName,
  statusText,
  tabSelect,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";

export const TRIAGE_SCRIPT_PATH = "/assets/triage.js";

const TRIAGE_SCRIPT_TAG = `<script src="${TRIAGE_SCRIPT_PATH}" defer></script>`;

/**
 * The Triage page's keys, selection, and in-place opening. A click on a row,
 * or j and k, fetches that issue's page, swaps in only its detail pane, moves
 * the open mark, and pushes the address, so the list keeps its scroll; j and
 * k scroll the list only as far as shows the row; a page that arrives after a
 * later one was asked for is dropped. Back fetches the address it
 * returns to the same way, and on a phone puts the page back where the list
 * was left. x selects the open issue, a admits it, and r opens its Reject
 * form; no key acts while focus is in a text field or with a modifier held,
 * and a and r do nothing while the open issue is hidden. The selection is
 * kept in the tab's session storage, so it survives a page load and a live
 * refresh, which swaps the list in again; acting on the selection clears it.
 * The bulk buttons show, with the count, only while something is selected,
 * and the open issue's own Admit is then secondary. Without scripts, or
 * without fetch, each row is a plain link, the boxes and bulk buttons post as
 * a form, and only the keys and Select all are missing.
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
    if (count) count.textContent = n > 0 ? n + " selected" : count.getAttribute("data-triage-shown");
    all("[data-triage-solo]").forEach(function (button) {
      if (n > 0) button.classList.remove("primary");
      else button.classList.add("primary");
    });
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

  var swaps = typeof fetch === "function" && typeof DOMParser === "function" &&
    typeof history === "object" && !!history.pushState;
  if (swaps) {
    try {
      history.scrollRestoration = "manual";
    } catch (e) {
      // The browser then restores the scroll itself.
    }
  }

  // Counts the pages asked for, so a page that arrives after a later one was asked for is dropped.
  var asked = 0;

  // Opens the page at url in place: its detail pane, its open row, and on a phone its pane.
  function show(url, push, y) {
    var ticket = ++asked;
    fetch(url, { credentials: "same-origin" })
      .then(function (response) {
        if (!response.ok) throw new Error("status " + response.status);
        return response.text();
      })
      .then(function (html) {
        if (ticket !== asked) return;
        var doc = new DOMParser().parseFromString(html, "text/html");
        var fresh = doc.querySelector("[data-triage-detail]");
        var old = document.querySelector("[data-triage-detail]");
        var tri = document.querySelector("[data-triage]");
        var freshTri = doc.querySelector("[data-triage]");
        if (!fresh || !old || !tri || !freshTri) {
          location.assign(url);
          return;
        }
        if (push) {
          // The entry left behind keeps the page's scroll, which Back restores on a phone.
          try {
            history.replaceState({ triageY: window.scrollY }, "");
          } catch (e) {
            // Back then leaves the page where it is.
          }
          history.pushState({}, "", url);
        }
        var wasOpen = tri.classList.contains("open");
        old.replaceWith(fresh);
        tri.className = freshTri.className;
        // The sidebar's own link marks Triage as the current page, so only an issue row's mark counts.
        var mark = doc.querySelector("a[data-triage-row][aria-current]");
        var current = mark ? mark.getAttribute("data-triage-row") : null;
        all("a[data-triage-row]").forEach(function (row) {
          if (row.getAttribute("data-triage-row") === current) row.setAttribute("aria-current", "true");
          else row.removeAttribute("aria-current");
        });
        if (doc.title) document.title = doc.title;
        if (typeof y === "number") window.scrollTo(0, y);
        else if (!wasOpen && tri.classList.contains("open")) window.scrollTo(0, 0);
        changed();
      })
      .catch(function () {
        if (ticket === asked) location.assign(url);
      });
  }

  function go(row) {
    if (swaps) show(row.href, true);
    else location.assign(row.href);
  }

  window.addEventListener("popstate", function (event) {
    if (!swaps) return;
    var state = event.state;
    show(location.href, false, state && typeof state.triageY === "number" ? state.triageY : undefined);
  });

  // A live refresh swaps the list in again, so its scroll is kept as it moves.
  var listTop = 0;
  document.addEventListener("scroll", function (event) {
    var target = event.target;
    if (target && target.hasAttribute && target.hasAttribute("data-triage-list")) listTop = target.scrollTop;
  }, true);

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var row = target.closest("a[data-triage-row]");
    if (row) {
      if (!swaps || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      show(row.href, true);
      return;
    }
    if (!target.closest("[data-triage-clear]")) return;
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
      if (next.scrollIntoView) next.scrollIntoView({ block: "nearest" });
      go(next);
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

  document.addEventListener("hephaestus:live-swap", function () {
    var list = document.querySelector("section[data-triage-list]");
    if (list) list.scrollTop = listTop;
    restore();
  });
  restore();
})();
`;

/** How an issue is named in a form field and in the page's address: `owner/name#number`. */
function fieldValue(issue: Pick<TrackedIssue, "repo" | "number">): string {
  return `${issue.repo}#${String(issue.number)}`;
}

function parseField(value: string): { repo: string; number: number } | undefined {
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
/** What the list can be filtered to: a suggested verdict, or the issues whose suggestion is being read. */
type Filter = Verdict | "reading";
const FILTERS: readonly Filter[] = ["admit", "reject", "ask", "reading"];

/** How the list is shown: its order, and the suggestion it is filtered to, if any. */
interface Order {
  sort: Sort;
  verdict: Filter | undefined;
}

/** Builds a Triage address that keeps the sort and the verdict filter. */
function triageLink(
  order: Order,
  options: { issue?: Pick<TrackedIssue, "repo" | "number">; reject?: boolean } = {},
): string {
  const query = new URLSearchParams();
  if (order.sort === "new") query.set("sort", "new");
  if (order.verdict !== undefined) query.set("verdict", order.verdict);
  if (options.issue !== undefined) query.set("issue", fieldValue(options.issue));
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
 * One row of the list: an issue that waits on Triage, or under it, a sub-issue that does not, which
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
  /** The issue a sub-issue is under, as "#12", or "owner/name#12" in another repo. */
  parent?: string;
}

/** The deepest a sub-issue's row is indented, so a deep tree still fits a phone. */
const MAX_INDENT = 4;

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
  /** The suggestion of each waiting tree's top issue, by its key; empty while suggestions are off. */
  states: Map<string, SuggestionState>;
  suggesting: boolean;
  /** The top issue of the waiting tree an issue is in, across every project. */
  topOf: (issue: TrackedIssue) => TrackedIssue;
  /** The issues that wait on Triage, by issue number in each repo, for related and duplicate links. */
  waiting: Map<string, TrackedIssue>;
  /** The open issue's question as the owner last typed it, when GitHub refused to post it. */
  draft?: string;
}

function stateOf(view: View, issue: Pick<TrackedIssue, "repo" | "number">): SuggestionState {
  return view.states.get(issueKey(issue)) ?? { kind: "off" };
}

/** The verdict an issue's suggestion gives now: an asked issue counts as ask. */
function verdictOf(state: SuggestionState): Verdict | undefined {
  if (state.kind === "asked") return "ask";
  return state.kind === "ready" ? state.suggestion.verdict : undefined;
}

/** What the list's filter puts an issue under: its verdict, or reading while its suggestion is being read. */
function filterOf(state: SuggestionState): Filter | undefined {
  return (
    verdictOf(state) ?? (state.kind === "reading" || state.kind === "stale" ? "reading" : undefined)
  );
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

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function listHtml(view: View, admissions: ReturnType<typeof admissionsFor>): string {
  const { order, current } = view;
  const rows = view.rows
    .map((row) => {
      const key = `${row.repo}#${String(row.number)}`;
      const open = `<li class="q${row.depth >= MAX_INDENT ? " deep" : ""}" data-depth="${String(row.depth)}" data-key="${escapeHtml(key)}">`;
      const issue = row.issue;
      if (issue === undefined) {
        const meta = [
          statusText(row.status === "Admitted" ? "done" : "off", row.status ?? ""),
          `<span>${escapeHtml(row.repo)}</span>`,
          externalLink(issueUrl(row.repo, row.number), "GitHub"),
        ].join("");
        return `${open}<span class="cbwrap"></span><span class="pick static"><span class="tl"><span class="t"><span class="num">#${String(row.number)}</span>${escapeHtml(row.title)}</span></span><span class="m">${meta}</span></span></li>`;
      }
      const isCurrent = issue === current;
      const admission = admissions.state(issue.repo, issue.number);
      const meta = [
        ...(row.depth > 0 && row.parent !== undefined
          ? [`<span>sub-issue of ${escapeHtml(row.parent)}</span>`]
          : []),
        chip(stateOf(view, issue)),
        ...(admission === "admitting" ? [statusText("run", "Admitting")] : []),
        ...(admission === "failed" ? [statusText("bad", "Admitting failed")] : []),
        `<span>${escapeHtml(isAuditFinding(issue) ? auditLabel(issue) : issue.author)}</span>`,
        ...(view.manyProjects || row.depth > 0 ? [`<span>${escapeHtml(issue.repo)}</span>`] : []),
      ].join("");
      return `${open}<span class="cbwrap"><input type="checkbox" class="cb" name="pick" value="${escapeHtml(key)}" form="triage-picks" aria-label="Select #${String(issue.number)}" data-triage-pick></span><a class="pick" data-triage-row="${escapeHtml(key)}"${isCurrent ? ' aria-current="true"' : ""} href="${escapeHtml(triageLink(order, { issue }))}"><span class="tl"><span class="t">${title(issue)}</span><span class="age">${escapeHtml(waited(issue.createdAt, view.now))}</span></span><span class="m">${meta}</span></a></li>`;
    })
    .join("");
  const sortForm = `<form class="inline-field" method="get" action="/triage" data-triage-idle><label><span class="sr-only">Sort</span><select name="sort" data-submit-on-change><option value="old"${order.sort === "old" ? " selected" : ""}>Oldest first</option><option value="new"${order.sort === "new" ? " selected" : ""}>Newest first</option></select></label>${order.verdict === undefined ? "" : hidden("verdict", order.verdict)}<noscript><button type="submit">Apply</button></noscript></form>`;
  const bulk = `<span class="acts" data-triage-bulk><button type="submit" form="triage-picks" class="primary" name="back" value="${escapeHtml(triageLink(order))}" data-triage-label="Admit">Admit selected</button><button type="submit" form="triage-picks" formaction="/triage/reject-selected" data-triage-keep data-triage-label="Reject">Reject selected</button><button type="button" class="link" data-triage-clear data-triage-js hidden>Clear</button></span>`;
  const tops = view.rows.filter((row) => row.depth === 0).length;
  const nested = view.rows.length - tops;
  const shown = `${plural(tops, "issue")}${nested === 0 ? "" : `, ${plural(nested, "sub-issue")}`}`;
  return `<section class="tri-list" aria-label="Issues" data-triage-list><form id="triage-picks" method="post" action="/triage/admit" data-triage-clears>${order.sort === "new" ? hidden("sort", "new") : ""}${order.verdict === undefined ? "" : hidden("verdict", order.verdict)}</form><div class="lhead"><span class="cbwrap"><input type="checkbox" class="cb" id="triage-all" aria-label="Select all shown" data-triage-js hidden></span><span class="grow" data-triage-count data-triage-shown="${shown}">${shown}</span>${bulk}${sortForm}</div><ul class="qlist">${rows}</ul></section>`;
}

function bodyHtml(issue: TrackedIssue): string {
  if (issue.body === null) return empty("Hephaestus reads the issue's text on its next check.");
  if (issue.body.trim() === "") return empty("The issue has no description.");
  return `<div class="issue-body">${markdownHtml(issue.body)}</div>`;
}

function rejectForm(issues: readonly TrackedIssue[], back: string, cancel: string): string {
  const one = issues.length === 1 ? issues[0] : undefined;
  const label = one === undefined ? "" : `#${String(one.number)}`;
  const tree = one?.container === true ? " and its tree" : "";
  return `<form class="rejform" method="post" action="/triage/reject"${one === undefined ? " data-triage-clears" : ""}>${issues
    .map((issue) => hidden("issue", fieldValue(issue)))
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
      const waiting = view.waiting.get(issueKey({ repo, number }));
      const text = `#${String(number)}${waiting === undefined ? "" : ` ${waiting.title}`}`;
      return waiting === undefined
        ? externalLink(issueUrl(repo, number), text)
        : `<a href="${escapeHtml(triageLink(view.order, { issue: waiting }))}">${escapeHtml(text)}</a>`;
    })
    .join(", ");
}

function suggestAgain(current: TrackedIssue, back: string, asLink: boolean): string {
  return `<form class="inline" method="post" action="/triage/suggest-again">${hidden("issue", fieldValue(current))}${hidden("back", back)}<button type="submit"${asLink ? ' class="link"' : ""}>Suggest again</button></form>`;
}

/** A link in a draft question, which a hijacked suggestion could use to send the author elsewhere. */
const LINK = /https?:\/\/|www\./i;

/**
 * The open issue's suggestion, in whatever state it is; nothing while suggestions are off. An
 * issue nested in a tree has none of its own: the screener suggests for the tree on its top issue.
 */
function suggestionHtml(view: View, current: TrackedIssue): string {
  const top = view.topOf(current);
  if (issueKey(top) !== issueKey(current)) {
    if (!view.suggesting) return "";
    return `<p class="hint">The suggestion covers the whole tree, on <a href="${escapeHtml(triageLink(view.order, { issue: top }))}">#${String(top.number)}</a>.</p>`;
  }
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
    question = `<form method="post" action="/triage/ask" class="draft">${hidden("issue", fieldValue(current))}${hidden("back", back)}${hidden("made", suggestion.createdAt)}<label for="question" class="hint">Question to post on ${label}. Edit it before posting.</label><textarea id="question" name="question" rows="4">${escapeHtml(draft)}</textarea>${warning}<div class="row-acts"><button type="submit">Post question</button><span class="hint">The issue stays here, marked Asked, until someone answers.</span></div></form>`;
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
    return `<section class="tri-detail" aria-label="Selected issues" data-triage-detail><div class="dpad">${back}<div class="dtop"><h2>Reject ${String(view.picks.length)} ${view.picks.length === 1 ? "issue" : "issues"}</h2></div><div class="blk"><ul class="picked">${items}</ul></div></div>${rejectForm(view.picks, triageLink(order), triageLink(order))}</section>`;
  }
  if (current === undefined) {
    return `<section class="tri-detail" aria-label="Selected issue" data-triage-detail><div class="dpad">${empty("Pick an issue on the left.")}</div></section>`;
  }
  const at = list.indexOf(current);
  const next = list[at + 1] ?? list[at - 1];
  const afterward = triageLink(order, next === undefined ? {} : { issue: next });
  const label = `#${String(current.number)}`;
  const admission = admissions.state(current.repo, current.number);
  const meta = [
    `<span>${escapeHtml(current.repo)}</span>`,
    `<span>${escapeHtml(isAuditFinding(current) ? `found by the ${auditLabel(current)}` : current.author)}</span>`,
    `<span>waiting ${escapeHtml(waited(current.createdAt, view.now))}</span>`,
    externalLink(issueUrl(current.repo, current.number), "GitHub"),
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
    // The bar and its key hints stay at the bottom of the pane while a long issue scrolls under them.
    actions = `${failed}<div class="dbar"><div class="dacts"><form class="inline" method="post" action="/triage/admit" data-triage-admit>${hidden("issue", fieldValue(current))}${hidden("back", afterward)}<button type="submit" class="primary" data-triage-solo>Admit ${label}${tree}</button></form><a class="btn" data-triage-reject href="${escapeHtml(triageLink(order, { issue: current, reject: true }))}">Reject ${label}${tree}</a>${skip}</div><p class="keys"><kbd>j</kbd> <kbd>k</kbd> move &middot; <kbd>x</kbd> select &middot; <kbd>a</kbd> admit &middot; <kbd>r</kbd> reject</p></div>`;
  }
  const treeNote = current.container
    ? `<p class="hint">${escapeHtml(label)} has sub-issues, so it gets no task of its own. Admit admits each issue under it that waits, and each one without sub-issues in a factory project gets a task, now and when one is added later. Reject rejects every issue under it that waits; a comment or close goes on ${escapeHtml(label)} only.</p>`
    : "";
  return `<section class="tri-detail" aria-label="Selected issue" data-triage-detail><div class="dpad">${back}<div class="dtop"><h2>${title(current)}</h2><div class="dmeta">${meta}</div></div>${suggestionHtml(view, current)}<div class="blk"><h3>Issue</h3>${bodyHtml(current)}</div>${treeNote}</div>${actions}</section>`;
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
    const parsed = parseField(value);
    if (parsed === undefined) continue;
    const id = issueKey(parsed);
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
    verdict: FILTERS.find((each) => each === verdict),
  };
}

/** The suggestion filter over the list, with how many issues fall under each choice. */
function verdictFilter(
  all: readonly TrackedIssue[],
  filterFor: (issue: TrackedIssue) => Filter | undefined,
  order: Order,
): string {
  const count = (filter: Filter): number =>
    all.filter((issue) => filterFor(issue) === filter).length;
  const options: [Filter | undefined, string, number][] = [
    [undefined, "All", all.length],
    ["admit", "Admit", count("admit")],
    ["reject", "Reject", count("reject")],
    ["ask", "Ask", count("ask")],
    ["reading", "Reading", count("reading")],
  ];
  const segments = `<div class="seg" role="group" aria-label="Filter by suggestion">${options
    .map(
      ([verdict, label, n]) =>
        `<a href="${escapeHtml(triageLink({ sort: order.sort, verdict }))}"${order.verdict === verdict ? ' aria-current="true"' : ""}>${label}<span class="muted">&nbsp;${String(n)}</span></a>`,
    )
    .join("")}</div>`;
  // A phone has no room for the segments, so the same choices come as a select.
  return `${segments}${tabSelect({
    action: "/triage",
    name: "verdict",
    label: "Filter by suggestion",
    options: options.map(([verdict, label, n]) => ({
      value: verdict ?? "",
      label,
      count: n,
      selected: order.verdict === verdict,
    })),
    after: order.sort === "new" ? hidden("sort", "new") : "",
  })}`;
}

/** Counts of each suggested verdict among the issues that wait on Triage, for Home's Triage row. */
export function verdictCounts(
  suggestions: NonNullable<FactoryPages["suggestions"]>,
  issues: readonly TrackedIssue[],
): string {
  const counts: Record<Verdict, number> = { admit: 0, reject: 0, ask: 0 };
  let reading = 0;
  for (const issue of issues) {
    const state = suggestions.state(issue.repo, issue.number);
    const filter = filterOf(state);
    if (filter === "reading") reading += 1;
    else if (filter !== undefined) counts[filter] += 1;
  }
  const still = reading === 0 ? "" : ` Still reading: ${String(reading)}.`;
  return `Suggested: admit ${String(counts.admit)}, reject ${String(counts.reject)}, ask ${String(counts.ask)}.${still}`;
}

/**
 * The rows of one waiting issue tree: its top issue, then under each issue its sub-issues at
 * every depth, in GitHub's order. A sub-issue that waits too opens in the pane and recurses; any
 * other shows its state: admitted, rejected, closed, or not workable for one in a repo that is
 * not a factory project, whose own sub-issues follow it.
 */
const TREE_STATUS: Record<Exclude<TreeStatus, "waiting">, string> = {
  filed: "Waiting",
  admitted: "Admitted",
  rejected: "Rejected",
  closed: "Closed",
  "not-workable": "Not workable",
  "not-read": "Not read yet",
  "own-tree": "Listed on its own",
};

/**
 * Each waiting tree's rows: its top issue, then intake's walk of the tree under it. An outside
 * issue that waits opens in the pane; any other issue shows its status.
 */
function treeRows(factory: FactoryPages): (top: TrackedIssue) => Row[] {
  return (top) => [
    { depth: 0, repo: top.repo, number: top.number, title: top.title, issue: top },
    ...factory.intake.tree(top.repo, top.number).map((member): Row => {
      const row = {
        depth: member.depth,
        repo: member.repo,
        number: member.number,
        title: member.title,
        parent:
          member.parent.repo.toLowerCase() === member.repo.toLowerCase()
            ? `#${String(member.parent.number)}`
            : `${member.parent.repo}#${String(member.parent.number)}`,
      };
      const issue =
        member.status === "waiting" ? factory.intake.issue(member.repo, member.number) : undefined;
      return issue !== undefined
        ? { ...row, issue }
        : { ...row, status: TREE_STATUS[member.status === "waiting" ? "filed" : member.status] };
    }),
  ];
}

/** The issues named, less any under another one named, which acting on that one covers. */
function withoutNested(
  factory: FactoryPages,
  chosen: readonly { repo: string; number: number }[],
): { repo: string; number: number }[] {
  const keys = new Set(chosen.map(issueKey));
  return chosen.filter(
    ({ repo, number }) =>
      !factory.intake.ancestors(repo, number).some((above) => keys.has(issueKey(above))),
  );
}

/** The audit that filed a finding, such as "Design drift audit". */
function auditLabel(issue: TrackedIssue): string {
  return issue.audit === null ? "audit" : `${issue.audit} audit`;
}

/**
 * The Triage page, where the owner admits or rejects the issues opened outside Hephaestus and the
 * audits' findings.
 */
export function triageRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;

  function render(context: RouteContext, request: Request): void {
    const { url, shell } = context;
    const project = shell?.project;
    const admissions = admissionsFor(factory.intake);
    // Every project's, since a tree can hold a waiting sub-issue of a project the picker leaves out.
    const everyOutside = context.store.read("issues", () =>
      factory.intake.issues(["awaiting-owner"]).filter(waitsOnTriage),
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
      (everyOutside.ok ? everyOutside.value : []).map((issue) => [issueKey(issue), issue]),
    );
    const tops = treeTops(all);
    // The top issue of the waiting tree an issue is in, across every project. The screener
    // suggests for that issue, which the picker or the filter may leave out of the list.
    const topFor = (issue: TrackedIssue): TrackedIssue =>
      topOf(issue, (parent) => outsideByKey.get(issueKey(parent)));
    const suggestions = factory.suggestions;
    const suggesting = suggestions?.enabled() === true;
    const states = new Map<string, SuggestionState>();
    const stateFor = (issue: TrackedIssue): SuggestionState | undefined => {
      if (suggestions === undefined || !suggesting) return undefined;
      const top = topFor(issue);
      const known = states.get(issueKey(top));
      if (known !== undefined) return known;
      const state = suggestions.state(top.repo, top.number);
      states.set(issueKey(top), state);
      return state;
    };
    const verdictFor = (issue: TrackedIssue): Filter | undefined => {
      const state = stateFor(issue);
      return state === undefined ? undefined : filterOf(state);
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
          : { ...row, issue: outsideByKey.get(issueKey(row.issue)) ?? row.issue },
      );
    const list = rows.flatMap((row) => (row.issue === undefined ? [] : [row.issue]));
    // An issue the address names opens even when the verdict filter leaves it out of the list.
    const find = (value: string | null): TrackedIssue | undefined => {
      const ref = value === null ? undefined : parseField(value);
      return ref === undefined ? undefined : outsideByKey.get(issueKey(ref));
    };
    const asked = find(request.issue);
    const picks = [...new Set(request.picks.map(find))].filter(
      (issue): issue is TrackedIssue => issue !== undefined,
    );
    const bulkReject = request.rejecting && picks.length > 0 && asked === undefined;
    const current = bulkReject ? undefined : (asked ?? list[0]);
    if (current !== undefined) stateFor(current);
    const view: View = {
      list,
      rows,
      order: shownOrder,
      current,
      picks: bulkReject ? picks : [],
      rejecting: request.rejecting && (bulkReject || asked !== undefined),
      manyProjects: project === undefined && new Set(list.map((issue) => issue.repo)).size > 1,
      now: now(),
      states,
      suggesting,
      topOf: topFor,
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
              "Issues opened on GitHub outside Hephaestus, and the findings of a project's audits, land here for you to admit or reject. Hephaestus checks each project for new issues every two minutes.",
            )
          : ""
        : `<div class="tri${open ? " open" : ""}" data-triage>${listHtml(view, admissions)}${list.length === 0 && view.current === undefined ? `<section class="tri-detail" aria-label="Selected issue" data-triage-detail><div class="dpad">${empty("No issue has this suggestion.")}</div></section>` : detailHtml(view, admissions)}</div>${TRIAGE_SCRIPT_TAG}`;
    context.render(
      "Triage",
      notice(url) +
        (request.notice === undefined ? "" : noticeFor(request.notice)) +
        githubRefusals(url) +
        context.store.banner +
        body,
      {
        ...(filter === "" ? {} : { actions: filter }),
        section: "/triage",
        picker: true,
        wide: true,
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
        const fields = await context.form();
        if (fields === undefined) return;
        const back = backTo(fields.get("back"), "/triage");
        const suggestions = factory.suggestions;
        if (suggestions?.enabled() !== true) {
          redirect(response, withNotice(back, "suggestions-off"));
          return;
        }
        const chosen = named(fields.getAll("issue"))[0];
        const issue =
          chosen === undefined ? undefined : factory.intake.issue(chosen.repo, chosen.number);
        if (issue === undefined || !waitsOnTriage(issue)) {
          redirect(response, withNotice(back, "triage-none"));
          return;
        }
        // The run takes minutes; the page shows it as Reading meanwhile.
        suggestions.suggestAgain(issue.repo, issue.number).catch((error: unknown) => {
          console.error(`Suggesting again for ${fieldValue(issue)} failed`, error);
        });
        redirect(response, withNotice(back, "suggesting-again"));
      },
    },
    {
      method: "POST",
      path: /^\/triage\/ask$/,
      handle: async (context) => {
        const { response } = context;
        const fields = await context.form();
        if (fields === undefined) return;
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
        if (issue === undefined || !waitsOnTriage(issue)) {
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
          console.error(`Posting the question on ${fieldValue(issue)} failed`, error);
          const order = orderFrom(new URL(back, "http://localhost").searchParams);
          render(context, {
            order,
            issue: fieldValue(issue),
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
        const fields = await context.form();
        if (fields === undefined) return;
        const picks = fields.getAll("pick");
        const waiting = named(picks).some(({ repo, number }) => {
          const issue = factory.intake.issue(repo, number);
          return issue !== undefined && waitsOnTriage(issue);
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
        const fields = await context.form();
        if (fields === undefined) return;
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
        const fields = await context.form();
        if (fields === undefined) return;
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
              github.push(fieldValue({ repo, number }));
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
