import { ROLE_NAMES } from "../config/document.js";
import { kindStage, readEscalation, type RecentEvent } from "../factory/tasks.js";
import { notice, stageName, REPLANNING, type FactoryPages } from "./factory.js";
import { dayLabel, empty, escapeHtml, segmented, statusText, tabSelect, when } from "./html.js";
import type { Route } from "./http.js";
import { dayIn } from "../time.js";
import { zoneOf } from "./times.js";
import { eventDetail, eventTitle, isBad } from "./work.js";

const LIMIT = 200;
const PAGE = 50;
const ARGUMENT_CHARS = 240;
const ERROR_CHARS = 240;
/** How close a task's events must fall to share one row. */
const BURST_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const KINDS = [
  ["", "Everything"],
  ["tasks", "Tasks"],
  ["calls", "Agent calls"],
  ["notices", "Notices"],
] as const;

/** One row before task events are folded together. */
type Entry =
  | { type: "task"; at: string; event: RecentEvent }
  | {
      type: "other";
      at: string;
      /** The type column. */
      tag: string;
      /** Safe HTML: the row's sentence. */
      html: string;
      /** Safe HTML at the right. */
      outcome: string;
    };

/** A row as the page shows it: one entry, or a task's events close together, newest first. */
type Row = Exclude<Entry, { type: "task" }> | { type: "task"; at: string; events: RecentEvent[] };

/** The Activity page: task events, the factory profiles' tool calls, and notices, newest first. */
export function activityRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;
  return [
    {
      method: "GET",
      path: /^\/activity$/,
      handle: ({ render, store, url, shell, request }) => {
        const show = KINDS.find(([value]) => value === url.searchParams.get("show"))?.[0] ?? "";
        // The agent filter belongs to the Agent calls view, the only one that shows its form.
        const role = show === "calls" ? (url.searchParams.get("role") ?? "") : "";
        // Blank text is no search, so a cleared field shows everything again.
        const q = (url.searchParams.get("q") ?? "").trim();
        const needle = q.toLowerCase();
        const project = shell?.project;
        const entries: Entry[] = [];

        if (show === "" || show === "tasks") {
          // The store narrows each list to the project, so a quiet project still fills the page.
          const events = store.read("task events", () =>
            factory.tasks.recentEvents(
              LIMIT,
              project,
              q === ""
                ? undefined
                : (event) => {
                    const { name, what, detail } = describe(event);
                    return `${name}\n${what}\n${detail}`.toLowerCase().includes(needle);
                  },
            ),
          );
          if (events.ok) {
            for (const event of events.value) entries.push({ type: "task", at: event.at, event });
          }
        }
        if (show === "" || show === "calls") {
          const calls = store.read("MCP calls", () =>
            factory.mcp.calls(LIMIT, {
              ...(role === "" ? {} : { role }),
              ...(project === undefined ? {} : { repo: project }),
              ...(q === "" ? {} : { text: q }),
            }),
          );
          if (calls.ok) {
            for (const call of calls.value) {
              // The calls view names the agent in its type column, and its wide layout hides the
              // repeat in the sentence.
              const who = escapeHtml(`${call.role} called `);
              const line = `<span class="ag">${who}</span><b>${escapeHtml(call.tool)}</b>${keyArgument(call.arguments)}`;
              const raw = call.arguments.trim();
              const args = raw.length > ARGUMENT_CHARS ? `${raw.slice(0, ARGUMENT_CHARS)}...` : raw;
              const opens = raw !== "" && raw !== "{}";
              const error = call.ok ? "" : callError(call.result);
              entries.push({
                type: "other",
                at: call.at,
                tag: show === "calls" ? call.role : "agent call",
                html: `${
                  opens
                    ? `<details class="x"><summary>${line}</summary><pre class="args">${escapeHtml(args)}</pre></details>`
                    : `<span>${line}</span>`
                }${error === "" ? "" : `<span class="err">${escapeHtml(error)}</span>`}`,
                outcome: call.ok ? statusText("done", "OK") : statusText("bad", "Failed"),
              });
            }
          }
        }
        if (show === "" || show === "notices") {
          const notices = store.read("notices", () =>
            factory.tasks.recentNotifications(LIMIT, project, q === "" ? undefined : q),
          );
          if (notices.ok) {
            for (const item of notices.value) {
              entries.push({
                type: "other",
                at: item.at,
                tag: "notice",
                html:
                  item.taskId === null
                    ? escapeHtml(item.text)
                    : `<a href="/work/${String(item.taskId)}">${escapeHtml(item.text)}</a>`,
                outcome: "",
              });
            }
          }
        }

        entries.sort((a, b) => b.at.localeCompare(a.at));
        // Paging walks the newest LIMIT entries of each kind, merged, so it never
        // needs a query per page; the older ones stay reachable through search.
        const kept = entries.slice(0, LIMIT);
        const asked = Number(url.searchParams.get("from") ?? "0");
        const from = Number.isInteger(asked) && asked > 0 && asked < kept.length ? asked : 0;
        const shown = kept.slice(from, from + PAGE);
        const kinds = segmented(
          "Kind",
          KINDS.map(([value, label]) => ({
            href: activityHref({ show: value, q, from: 0 }),
            label,
            current: value === show,
          })),
        );
        // Four labels do not fit one row on a phone, so there the views are a select.
        const kindSelect = tabSelect({
          action: "/activity",
          name: "show",
          label: "View",
          options: KINDS.map(([value, label]) => ({ value, label, selected: value === show })),
          after: `${hidden("role", role)}${hidden("q", q)}`,
        });
        const roles =
          show === "calls"
            ? `<form class="grp" method="get" action="/activity"><input type="hidden" name="show" value="calls">${hidden("q", q)}<select name="role" aria-label="Agent" data-submit-on-change>${roleOptions(role)}</select><noscript><button type="submit">Apply</button></noscript></form>`
            : "";
        // A lone field submits on Enter, so the search needs no button.
        const search = `<form class="grp" method="get" action="/activity" role="search">${hidden("show", show)}${hidden("role", role)}<input aria-label="Search" placeholder="Search" type="search" name="q" value="${escapeHtml(q)}"></form>`;
        const list =
          shown.length === 0
            ? empty(
                store.failed
                  ? "The log could not be read."
                  : q !== ""
                    ? escapeHtml(`Nothing matches "${q}".`)
                    : "Nothing has happened yet. Task events, agent calls, and notices appear here.",
              )
            : `${days(fold(shown), now(), zoneOf(request), show === "calls")}<p class="empty muted">${String(shown.length)} events.${
                from + PAGE < kept.length
                  ? ` <a href="${escapeHtml(activityHref({ show, q, role, from: from + PAGE }))}">Show older</a>`
                  : from > 0
                    ? ` <a href="${escapeHtml(activityHref({ show, q, role, from: 0 }))}">Show newest</a>`
                    : ""
              }</p>`;

        render(
          "Activity",
          `${notice(url)}${store.banner}<div class="bar acts-bar"><div class="grp">${kinds}${kindSelect}</div>${roles}${search}</div>${list}`,
          { section: "/activity", picker: true, refreshSeconds: 10 },
        );
      },
    },
  ];
}

/**
 * Folds a task's events, newest first, that fall within five minutes of the
 * newest one in its row into that row, though other rows fall between them.
 * A row sits where its newest event does.
 */
function fold(entries: readonly Entry[]): Row[] {
  const rows: Row[] = [];
  const open = new Map<number, Extract<Row, { type: "task" }>>();
  for (const entry of entries) {
    if (entry.type !== "task") {
      rows.push(entry);
      continue;
    }
    const row = open.get(entry.event.taskId);
    if (row !== undefined && Date.parse(row.at) - Date.parse(entry.at) <= BURST_MS) {
      row.events.push(entry.event);
    } else {
      const next = { type: "task" as const, at: entry.at, events: [entry.event] };
      rows.push(next);
      open.set(entry.event.taskId, next);
    }
  }
  return rows;
}

/** The rows under a heading for each day in the viewer's zone. */
function days(rows: readonly Row[], now: number, zone: string, calls: boolean): string {
  const today = dayIn(now, zone);
  const yesterday = dayIn(now - DAY_MS, zone);
  const groups: { day: string; rows: Row[] }[] = [];
  for (const row of rows) {
    const day = dayIn(row.at, zone);
    const group = groups.at(-1);
    if (group?.day === day) group.rows.push(row);
    else groups.push({ day, rows: [row] });
  }
  return groups
    .map(({ day, rows: inDay }) => {
      const label =
        day === today
          ? `Today, ${dayLabel(day)}`
          : day === yesterday
            ? `Yesterday, ${dayLabel(day)}`
            : dayLabel(day);
      return `<h2 class="day">${label}</h2><ul class="acts-list${calls ? " calls" : ""}">${inDay.map((row) => rowHtml(row, now)).join("\n")}</ul>`;
    })
    .join("");
}

function rowHtml(row: Row, now: number): string {
  const cells = (tag: string, html: string, outcome: string): string =>
    `<li class="act"><span class="tm">${when(row.at, now, true)}</span><span class="tag">${escapeHtml(tag)}</span><div class="say">${html}</div><span class="out">${outcome}</span></li>`;
  if (row.type === "other") return cells(row.tag, row.html, row.outcome);
  const [newest] = row.events;
  if (newest === undefined) return "";
  const link = `<a href="/work/${String(newest.taskId)}">${escapeHtml(describe(newest).name)}</a>`;
  const flagged = row.events.some(isBad) ? statusText("you", "Needs a look") : "";
  if (row.events.length === 1) {
    return cells("task", `${link} <span class="trail">${trail(newest)}</span>`, flagged);
  }
  const oldest = [...row.events].reverse();
  const before = oldest
    .slice(0, -1)
    .map((event) => escapeHtml(lowerFirst(step(event))))
    .join(", ");
  const each = oldest
    .map(
      (event) =>
        `<span>${when(event.at, now, true)}</span><span>${escapeHtml(step(event))}${eventDetail(event) === "" ? "" : `: ${escapeHtml(eventDetail(event))}`}</span>`,
    )
    .join("");
  return cells(
    "task",
    `<details class="x"><summary>${link} <span class="trail">${before}, ${trail(newest)}</span></summary><div class="sub-ev">${each}</div></details>`,
    `${flagged}<span class="cnt">${String(row.events.length)} events</span>`,
  );
}

/** What an event did, as a step name: the stage it moved to, or what happened. */
function step(event: RecentEvent): string {
  const stage = kindStage(event.kind);
  if (stage === "Escalated") {
    return readEscalation(event.detail)?.to === "owner" ? "Needs you" : REPLANNING;
  }
  if (stage !== undefined && eventTitle(event).startsWith("Moved to ")) return stageName(stage);
  return eventTitle(event);
}

/** An event after its task's name: "to <b>Reviewing</b>: PR #5", or what happened and its detail. */
function trail(event: RecentEvent): string {
  const detail = eventDetail(event);
  const moved = kindStage(event.kind) !== undefined && eventTitle(event).startsWith("Moved to ");
  const head = moved ? `to <b>${escapeHtml(step(event))}</b>` : escapeHtml(lowerFirst(step(event)));
  return detail === "" ? head : `${head}: ${escapeHtml(detail)}`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The argument that says what a call was about, on the call's own line: its
 * task, repo and issue, or title. Nothing when the arguments name none.
 */
function keyArgument(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "";
  const args = parsed as Record<string, unknown>;
  const parts: string[] = [];
  const task = args.task_id ?? args.taskId;
  if (typeof task === "number") parts.push(`task ${String(task)}`);
  if (typeof args.repo === "string") parts.push(args.repo);
  const issue = args.number ?? args.issue ?? args.issue_number;
  if (typeof issue === "number") parts.push(`#${String(issue)}`);
  if (typeof args.title === "string") parts.push(`"${args.title}"`);
  const text = parts.join(" ");
  if (text === "") return "";
  return ` <span class="args">${escapeHtml(text.length > 80 ? `${text.slice(0, 80)}...` : text)}</span>`;
}

/** The error a failed call recorded, from its result's `error` field. */
function callError(result: string): string {
  try {
    const parsed: unknown = JSON.parse(result);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const { error } = parsed;
      if (typeof error === "string") {
        return error.length > ERROR_CHARS ? `${error.slice(0, ERROR_CHARS)}...` : error;
      }
    }
  } catch {
    // A result that is not JSON names no error the page can show.
  }
  return "";
}

/** A task event's parts as the page shows them, which are also what a search matches. */
function describe(event: RecentEvent): { name: string; what: string; detail: string } {
  const issue = event.issueNumber;
  const what =
    kindStage(event.kind) !== undefined && eventTitle(event).startsWith("Moved to ")
      ? `to ${step(event)}`
      : lowerFirst(step(event));
  return {
    name: `${issue === null ? "" : `#${String(issue)} `}${event.title}`,
    what,
    detail: eventDetail(event),
  };
}

function activityHref(query: { show: string; q: string; role?: string; from: number }): string {
  const params = new URLSearchParams();
  if (query.show !== "") params.set("show", query.show);
  if (query.role !== undefined && query.role !== "") params.set("role", query.role);
  if (query.q !== "") params.set("q", query.q);
  if (query.from > 0) params.set("from", String(query.from));
  const rest = params.toString();
  return rest === "" ? "/activity" : `/activity?${rest}`;
}

function roleOptions(role: string): string {
  return [["", "All agents"] as const, ...ROLE_NAMES.map((name) => [name, name] as const)]
    .map(
      ([value, text]) =>
        `<option value="${escapeHtml(value)}"${value === role ? " selected" : ""}>${escapeHtml(text)}</option>`,
    )
    .join("");
}

function hidden(name: string, value: string): string {
  return value === "" ? "" : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
}
