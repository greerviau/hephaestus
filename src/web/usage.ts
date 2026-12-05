import type { Provider } from "../factory/tasks.js";
import { countdown } from "../time.js";
import {
  remainingPercent,
  reserveName,
  type UsageHold,
  type UsageRead,
  type UsageWindow,
  type WindowKind,
} from "../factory/usage.js";
import type { FactoryPages } from "./factory.js";
import { callout, escapeHtml, icon, section, sentenceList, statusText, when } from "./html.js";
import { groupWorkerNotices } from "./notice-groups.js";

const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

const WAITING_START = "start on their own once the window resets.";

/** One account's or worker's hold, as a box, with its reset time in the viewer's zone. */
function holdCallout(hold: UsageHold, now: number): string {
  const resets = hold.resetsAt === null ? "" : `, and it resets at ${when(hold.resetsAt, now)}`;
  return callout(
    "warn",
    `New threads wait on ${hold.subject}`,
    `${escapeHtml(
      `${hold.subject} has used ${String(hold.usedPercent)}% of its ${hold.window} window, which leaves less than ${reserveName(hold, hold.provider, "its")}`,
    )}${resets}. Its waiting tasks ${WAITING_START}`,
  );
}

/** What each set of workers held alike is called: one worker's own subject, or the provider on all of them. */
function workerHoldSubjects(holds: UsageHold[]): string[] {
  return workerHoldGroups(holds, 0).map(({ first, workers }) =>
    workers.length === 1
      ? first.subject
      : `${PROVIDER_NAMES[first.provider]} on ${sentenceList(workers)}`,
  );
}

/** Workers whose own sign-ins of a provider are below the same window's reserve, grouped. */
function workerHoldGroups(holds: UsageHold[], now: number) {
  // Keyed by what the box says of the reserve, so reserves from levels it names alike group together.
  const key = (hold: UsageHold) =>
    `${hold.provider}:${hold.window}:${reserveName(hold, hold.provider, "their")}`;
  // Every hold of a key shares its provider, window, and reserve, so the first one stands for all.
  const byKey = new Map<string, UsageHold>();
  for (const hold of holds) if (!byKey.has(key(hold))) byKey.set(key(hold), hold);
  const groups = groupWorkerNotices(
    holds.map((hold) => ({
      key: key(hold),
      worker: hold.worker ?? "",
      details: {
        used: String(hold.usedPercent),
        resets: hold.resetsAt === null ? "" : when(hold.resetsAt, now),
      },
    })),
  );
  return groups.map((group) => ({ ...group, first: byKey.get(group.key) as UsageHold }));
}

/** One box for each set of workers whose own sign-ins of a provider are below the same window's reserve. */
function workerHoldCallouts(holds: UsageHold[], now: number): string[] {
  return workerHoldGroups(holds, now).map(({ first, workers, shared, perWorker }) => {
    if (workers.length === 1) return holdCallout(first, now);
    const subject = `${PROVIDER_NAMES[first.provider]} on ${sentenceList(workers)}`;
    const reserve = `less than ${reserveName(first, first.provider, "their")}`;
    const used =
      shared.used === undefined
        ? `have used so much of their ${first.window} window that it leaves ${reserve}`
        : `have used ${shared.used}% of their ${first.window} window, which leaves ${reserve}`;
    // The reset times are time elements already; every other part is escaped.
    const resets =
      shared.resets === undefined || shared.resets === ""
        ? ""
        : `, and it resets at ${shared.resets}`;
    const lines = perWorker.map(({ worker, details }) => {
      const parts = [
        ...(details.used === undefined ? [] : [`${details.used}% used`]),
        ...(details.resets === undefined
          ? []
          : [details.resets === "" ? "no reset time" : `resets ${details.resets}`]),
      ];
      return `${escapeHtml(worker)}: ${parts.join(", ")}`;
    });
    const body = [`${escapeHtml(`${subject} ${used}`)}${resets}.`, ...lines].join("<br>");
    return callout(
      "warn",
      `New threads wait on ${subject}`,
      `${body}${lines.length === 0 ? " " : "<br>"}Their waiting tasks ${WAITING_START}`,
    );
  });
}

interface AccountRow {
  /** The account or worker sign-in, as the holds name it. */
  subject: string;
  /** The workers a shared account serves. */
  workers: string[];
  read: UsageRead | undefined;
  reserves: Record<WindowKind, number> | undefined;
}

/**
 * When a window resets, as the time left from `now`, with the exact time as its
 * title, which the times script puts in the viewer's zone.
 */
function resetsIn(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return `resets ${escapeHtml(iso)}`;
  const exact = new Date(at).toISOString();
  const label = at <= now ? "resetting" : `resets in ${countdown(at - now)}`;
  return `<time datetime="${exact}" data-local="title" title="${exact.slice(0, 10)} ${exact.slice(11, 19)} UTC">${label}</time>`;
}

const KIND_ORDER: Record<WindowKind, number> = { "five-hour": 0, weekly: 1 };

/** Every window any read reports, shortest first, then by name, so "weekly" comes before "weekly Opus". */
function windowColumns(rows: AccountRow[]): Pick<UsageWindow, "kind" | "name">[] {
  const byName = new Map<string, Pick<UsageWindow, "kind" | "name">>();
  for (const row of rows) {
    for (const window of row.read?.windows ?? []) byName.set(window.name, window);
  }
  return [...byName.values()].sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name),
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A window's remaining percent as a bar, with a tick at its reserve, where new threads stop. */
function usageBar(used: number, reserve: number | undefined, held: boolean): string {
  const shown = Math.round(remainingPercent(used));
  const tick =
    reserve === undefined || reserve <= 0
      ? ""
      : `<span class="rs" style="left:${String(reserve)}%"></span>`;
  return `<div class="ubar${held ? " warn" : ""}"><span>${String(shown)}%</span><span class="tr"><span class="fl" style="width:${String(shown)}%"></span>${tick}</span></div>`;
}

/** One account's windows as cells, or one cell across them that says why there are none. */
function accountCells(
  row: AccountRow,
  columns: Pick<UsageWindow, "kind" | "name">[],
  held: Set<string>,
  now: number,
): string {
  const span = `<td colspan="${String(Math.max(columns.length, 1))}">`;
  const { read } = row;
  if (read === undefined) {
    return `${span}<span class="muted">Not read yet, so its reserve is not enforced.</span></td>`;
  }
  if (read.error !== undefined) {
    return `${span}${statusText("you", "Usage unknown")} <span class="muted">${escapeHtml(`${read.error}. Its reserve is not enforced until a read succeeds.`)}</span></td>`;
  }
  if (read.windows.length === 0) {
    return `${span}<span class="muted">No usage windows reported.</span></td>`;
  }
  return columns
    .map((column) => {
      const window = read.windows.find((candidate) => candidate.name === column.name);
      if (window === undefined) return '<td class="muted">-</td>';
      const waits = held.has(`${row.subject}\n${window.name}`);
      const resets = window.resetsAt === null ? "" : resetsIn(window.resetsAt, now);
      const sub = waits
        ? `<span class="subline t-you">new threads wait${resets === "" ? "" : `; ${resets}`}</span>`
        : resets === ""
          ? ""
          : `<span class="subline">${resets}</span>`;
      return `<td data-l="${escapeHtml(capitalize(window.name))}">${usageBar(window.usedPercent, row.reserves?.[window.kind], waits)}${sub}</td>`;
    })
    .join("");
}

/**
 * The Accounts section of Machines: why each held account or set of workers keeps new threads
 * waiting, then a table of every shared account's latest windows, and each worker instance no
 * shared account maps with the read of its own sign-in. Each window's tick is where new threads stop.
 */
export function accountsSection(usage: NonNullable<FactoryPages["usage"]>, now: number): string {
  const all = usage.holds();
  const holds = [
    ...all.filter((hold) => hold.worker === undefined).map((hold) => holdCallout(hold, now)),
    ...workerHoldCallouts(
      all.filter((hold) => hold.worker !== undefined),
      now,
    ),
  ];
  const instances = usage.instances();
  const rows: AccountRow[] = [
    ...usage.usage().map(({ name, provider, read }) => ({
      subject: `${PROVIDER_NAMES[provider]} account ${name}`,
      workers: [
        ...new Set(
          instances
            .filter((instance) => instance.account === name)
            .map((instance) => instance.label),
        ),
      ],
      read,
      reserves: usage.reserves({ account: name }),
    })),
    ...instances
      .filter((instance) => instance.account === undefined)
      .map(({ environmentId, label, provider, read }) => ({
        subject: `${PROVIDER_NAMES[provider]} on ${label}`,
        workers: [],
        read,
        reserves: usage.reserves({ environmentId, provider }),
      })),
  ];
  if (rows.length === 0 && holds.length === 0) return "";
  const held = new Set(all.map((hold) => `${hold.subject}\n${hold.window}`));
  const columns = windowColumns(rows);
  const head = `<tr><th>Account</th>${
    columns.length === 0
      ? "<th>Usage</th>"
      : columns.map((column) => `<th>${escapeHtml(capitalize(column.name))}</th>`).join("")
  }</tr>`;
  const body = rows
    .map(
      (row) =>
        `<tr><td><span class="title">${escapeHtml(row.subject)}</span>${
          row.workers.length === 0
            ? ""
            : `<span class="subline">${escapeHtml(row.workers.join(", "))}</span>`
        }</td>${accountCells(row, columns, held, now)}</tr>`,
    )
    .join("");
  const table =
    rows.length === 0
      ? ""
      : `<table class="accts"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  return `<div id="accounts">${section({
    title: "Accounts",
    right:
      '<span class="r">% remaining; the tick is where new threads stop &middot; <a href="/settings#reserves">Reserves</a></span>',
    body: holds.join("") + table,
  })}</div>`;
}

/**
 * One line per account or set of workers whose new threads wait on a usage reserve, linked to
 * Accounts, which has the windows and the reserves.
 */
export function holdStrips(usage: NonNullable<FactoryPages["usage"]>): string {
  const all = usage.holds();
  const titles = [
    ...all.filter((hold) => hold.worker === undefined).map((hold) => hold.subject),
    ...workerHoldSubjects(all.filter((hold) => hold.worker !== undefined)),
  ];
  return titles
    .map(
      (subject) =>
        `<div class="strip">${icon("warn")}<span class="grow">New threads wait on ${escapeHtml(subject)}.<a href="/machines#accounts">Accounts</a></span></div>`,
    )
    .join("");
}
