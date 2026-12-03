import type { Provider } from "../factory/tasks.js";
import { reserveName, type UsageHold, type UsageRead } from "../factory/usage.js";
import { utcMinute } from "../time.js";
import type { FactoryPages } from "./factory.js";
import { callout, escapeHtml, icon, rowList, section, type Row } from "./html.js";
import { groupWorkerNotices, nameList } from "./notice-groups.js";

const DOT = ' <span aria-hidden="true">&middot;</span> ';

const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

/**
 * A read's windows with their percent used and reset time, or why the usage is unknown. Unknown
 * usage holds no thread, so the row says the reserve is not enforced.
 */
function readText(read: UsageRead | undefined): string {
  if (read === undefined) return "Not read yet, so its reserve is not enforced.";
  if (read.error !== undefined) {
    return escapeHtml(
      `Usage unknown: ${read.error}. Its reserve is not enforced until a read succeeds.`,
    );
  }
  if (read.windows.length === 0) return "No usage windows reported.";
  return read.windows
    .map((window) =>
      escapeHtml(
        `${window.name}: ${String(Math.round(window.usedPercent))}% used${window.resetsAt === null ? "" : `, resets ${utcMinute(Date.parse(window.resetsAt))}`}`,
      ),
    )
    .join(DOT);
}

const WAITING_START = "start on their own once the window resets.";

/** One account's or worker's hold, as a box. */
function holdCallout({ subject, why }: UsageHold): string {
  return callout(
    "warn",
    `New threads wait on ${subject}`,
    `${escapeHtml(why)} Its waiting tasks ${WAITING_START}`,
  );
}

/** What each set of workers held alike is called: one worker's own subject, or the provider on all of them. */
function workerHoldSubjects(holds: UsageHold[]): string[] {
  return workerHoldGroups(holds).map(({ first, workers }) =>
    workers.length === 1
      ? first.subject
      : `${PROVIDER_NAMES[first.provider]} on ${nameList(workers)}`,
  );
}

/** Workers whose own sign-ins of a provider are below the same window's reserve, grouped. */
function workerHoldGroups(holds: UsageHold[]) {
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
        resets: hold.resetsAt === null ? "" : utcMinute(Date.parse(hold.resetsAt)),
      },
    })),
  );
  return groups.map((group) => ({ ...group, first: byKey.get(group.key) as UsageHold }));
}

/** One box for each set of workers whose own sign-ins of a provider are below the same window's reserve. */
function workerHoldCallouts(holds: UsageHold[]): string[] {
  return workerHoldGroups(holds).map(({ first, workers, shared, perWorker }) => {
    if (workers.length === 1) return holdCallout(first);
    const subject = `${PROVIDER_NAMES[first.provider]} on ${nameList(workers)}`;
    const reserve = `less than ${reserveName(first, first.provider, "their")}`;
    const used =
      shared.used === undefined
        ? `have used so much of their ${first.window} window that it leaves ${reserve}`
        : `have used ${shared.used}% of their ${first.window} window, which leaves ${reserve}`;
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
      return `${worker}: ${parts.join(", ")}`;
    });
    const body = [`${subject} ${used}${resets}.`, ...lines].map(escapeHtml).join("<br>");
    return callout(
      "warn",
      `New threads wait on ${subject}`,
      `${body}${lines.length === 0 ? " " : "<br>"}Their waiting tasks ${WAITING_START}`,
    );
  });
}

/**
 * The Accounts section of Machines: why each held account or set of workers keeps new threads
 * waiting, then every shared account's latest windows, and each worker instance no shared
 * account maps with the read of its own sign-in.
 */
export function accountsSection(usage: NonNullable<FactoryPages["usage"]>): string {
  const all = usage.holds();
  const holds = [
    ...all.filter((hold) => hold.worker === undefined).map(holdCallout),
    ...workerHoldCallouts(all.filter((hold) => hold.worker !== undefined)),
  ];
  const accounts: Row[] = usage.usage().map(({ name, provider, read }) => ({
    title: `${PROVIDER_NAMES[provider]} account ${name}`,
    sub: readText(read),
  }));
  const own: Row[] = usage
    .instances()
    .filter((instance) => instance.account === undefined)
    .map(({ label, provider, read }) => ({
      title: `${PROVIDER_NAMES[provider]} on ${label}`,
      sub: readText(read),
    }));
  const rows = [...accounts, ...own];
  if (rows.length === 0 && holds.length === 0) return "";
  return `<div id="accounts">${section({ title: "Accounts", body: holds.join("") + (rows.length === 0 ? "" : rowList(rows)) })}</div>`;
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
