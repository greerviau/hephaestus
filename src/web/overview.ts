import { setupChecklist } from "./setup.js";
import type { Environment } from "../t3/adapter.js";
import type { Task } from "../factory/tasks.js";
import type { WorkerView } from "../workers/manager.js";
import { expiresIn, expiringSoon, readEnvironments, type T3Read } from "./workers.js";
import {
  causeLine,
  escalationActions,
  handoffFailedText,
  heldIssueRow,
  notice,
  read,
  runningThreads,
  stagePill,
  t3Error,
  taskLabel,
  underWay,
  type FactoryPages,
} from "./factory.js";
import {
  buttonLink,
  callout,
  empty,
  escapeHtml,
  icon,
  loading,
  postButton,
  rowList,
  section,
  when,
  type Row,
  type Shell,
} from "./html.js";
import type { Route } from "./http.js";
import { diffBlocks } from "./improvement.js";
import { ownerItems, ownerSources, type OwnerItems } from "./needs-owner.js";
import { ADMITTING_RELOAD_SECONDS, admissionsFor } from "./admissions.js";
import { SENDING_RELOAD_SECONDS, handoffsFor } from "./handoffs.js";
import { verdictCounts, waitingLine } from "./triage.js";

/** The page reloads this often, and sooner while it waits for T3 to answer. */
const RELOAD_SECONDS = 10;
const LOADING_RELOAD_SECONDS = 5;
/** Recently finished shows this many tasks, and fewer on a phone. */
const FINISHED_ROWS = 5;
const PHONE_FINISHED_ROWS = 3;

const DOT = " &middot; ";

function group(label: string, rows: readonly Row[]): string {
  return rows.length === 0 ? "" : `<div class="grp">${escapeHtml(label)}</div>${rowList(rows)}`;
}

function workerStep(view: WorkerView): string {
  if (view.tasks["claude-sign-in"]?.status === "running") {
    return `Paste the Claude setup token into the thread "Hephaestus: sign in Claude" on ${view.label} in T3.`;
  }
  if (view.tasks["codex-sign-in"]?.status === "running") {
    return "Approve the Codex sign-in code shown on the Machines page.";
  }
  return view.blocker ?? "";
}

/**
 * What Home says about a worker whose sign-in check stopped on the provider's
 * usage limit, which is neither a missing sign-in nor the owner's to fix.
 */
function limitNotice(view: WorkerView): string {
  if (!view.enabled) return "";
  const names = [
    ...(view.claude === "limited" ? ["Claude"] : []),
    ...(view.codex === "limited" ? ["Codex"] : []),
  ];
  if (names.length === 0) return "";
  const text = names.some((name) => view.blocker?.startsWith(`${name} reached`) === true)
    ? (view.blocker ?? "")
    : `${names.join(" and ")} reached the provider's usage limit, so the sign-in check could not run. Hephaestus checks again on its own.`;
  return callout("info", `${view.label}: usage limit reached`, escapeHtml(text));
}

/**
 * One row per machine that needs the owner, its problems most severe first:
 * unreachable, then a T3 link about to expire, then the worker's own step.
 * Signing in cannot reach an offline worker, so the row offers only Open.
 */
function machineRows(
  t3: T3Read,
  workers: readonly WorkerView[],
  needing: readonly WorkerView[],
  now: number,
): Row[] {
  const problems = new Map<string, { label: string; lines: string[] }>();
  const add = (id: string, label: string, line: string): void => {
    const entry = problems.get(id) ?? { label, lines: [] };
    entry.lines.push(line);
    problems.set(id, entry);
  };
  const environments: Environment[] = t3.state === "ok" ? t3.value.environments : [];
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
  for (const view of needing) {
    const step = workerStep(view);
    if (step !== "") add(view.environmentId, view.label, step);
  }
  return [...problems].map(([id, { label, lines }]) => {
    const href = `/machines?open=${encodeURIComponent(id)}`;
    return {
      title: label,
      href,
      sub: escapeHtml(lines.join(" ")),
      clamp: true,
      aside: buttonLink(href, "Open"),
    };
  });
}

/** The System section: the update and a failed deploy, each with its action, then the notices in a fold. */
function systemSection(
  shell: Shell | undefined,
  notices: OwnerItems["notifications"],
  now: number,
): string {
  const rows: Row[] = [];
  const last = shell?.deploys?.last;
  if (last !== undefined && last.outcome !== "succeeded" && shell?.deploys?.running === undefined) {
    const href = `/settings/versions/${String(last.version)}`;
    rows.push({
      title: `Deploying v${String(last.version)} failed`,
      href,
      sub:
        last.outcome === "failed"
          ? "The deploy stopped before every worker had the version. The service log has the error."
          : "The workers have the version, but the host could not apply it.",
      aside: `${postButton(`${href}/deploy`, "Retry", { fields: { back: "/" }, variant: "primary" })}<a href="${href}">Details</a>`,
    });
  }
  const version = shell?.version;
  const behind = version?.behind ?? 0;
  if (version !== undefined && behind > 0) {
    const commits = behind === 1 ? "1 new commit" : `${String(behind)} new commits`;
    const branch = escapeHtml(`origin/${version.branch ?? "main"}`);
    rows.push({
      title: "Update available",
      href: version.updatable === true ? "/update" : undefined,
      sub:
        version.updatable === true
          ? `${commits} on ${branch}. Updating restarts the service.`
          : `${commits} on ${branch}. To update, run <code>${escapeHtml(version.command)}</code> on the host.`,
      ...(version.updatable === true
        ? {
            aside:
              version.updating === true
                ? `<span class="muted">Updating</span>`
                : `${postButton("/update", "Update now")}<a href="/update">Details</a>`,
          }
        : {}),
    });
  }
  const latest = notices[0];
  const fold =
    latest === undefined
      ? ""
      : `<details class="fold notices"><summary>${notices.length === 1 ? "1 notice" : `${String(notices.length)} notices`}, latest ${when(latest.at, now)}</summary>${rowList(
          notices.map((item) => ({
            title: item.text,
            href: item.taskId === null ? undefined : `/work/${String(item.taskId)}`,
            sub: when(item.at, now),
            aside: postButton(`/notifications/${String(item.id)}/dismiss`, "Dismiss", {
              fields: { back: "/" },
              variant: "link",
            }),
          })),
        )}<div class="fold-foot"><form class="inline" method="post" action="/notifications/dismiss-all"><input type="hidden" name="back" value="/">${notices
          .map((item) => `<input type="hidden" name="id" value="${String(item.id)}">`)
          .join(
            "",
          )}<button type="submit">Dismiss all ${String(notices.length)}</button></form></div></details>`;
  if (rows.length === 0 && fold === "") return "";
  return section({
    title: "System",
    body: `${rows.length === 0 ? "" : rowList(rows)}${fold}`,
  });
}

export function overviewRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;
  return [
    {
      method: "GET",
      path: /^\/$/,
      handle: async ({ render, store, url, shell }) => {
        const workersRead = store.read("workers", () => factory.workers?.views() ?? []);
        const setupWorkers = workersRead.ok ? workersRead.value : [];
        const paused = store.read("the pause switch", () => factory.pipeline.paused());
        const isPaused = paused.ok && paused.value;
        const setup = setupChecklist(factory, setupWorkers);

        // Until setup is done, the steps are the whole page: nothing else can run yet.
        if (setup !== undefined) {
          render(
            "Home",
            [notice(url), store.banner, ...setupWorkers.map(limitNotice), setup].join(""),
            { section: "/", refreshSeconds: RELOAD_SECONDS },
          );
          return;
        }

        const t3 = await readEnvironments(factory.environments, factory.t3WaitMs ?? 2000);
        const admissions = admissionsFor(factory.intake);
        const handoffs = handoffsFor(factory.pipeline);
        const project = shell?.project;
        const sources = ownerSources(factory, project, store);
        const { issues, proposals, notifications, workers } = sources;
        const owner = ownerItems(sources);
        const tasks = store.read("tasks", () =>
          factory.tasks.list().filter((item) => project === undefined || item.repo === project),
        );
        const blocked = read("the pause and start limits", () =>
          factory.pipeline.startsHaltedBecause(),
        );
        const views = workers.ok ? workers.value : [];
        const labels = new Map(views.map((view) => [view.environmentId, view.label]));

        const inProgress = tasks.ok ? tasks.value.filter(underWay) : [];
        const finished = tasks.ok
          ? tasks.value
              .filter((item) => item.stage === "Done" || item.stage === "Abandoned")
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          : [];
        const threads = store.read("threads", () =>
          inProgress.map((item) => runningThreads(factory.events.forTask(item.id), labels)),
        );

        // A merge waiting on the owner holds finished work back, so it leads.
        const ownerTasks = [...owner.tasks].sort(
          (a, b) => Number(b.ownerAction !== null) - Number(a.ownerAction !== null),
        );
        const taskRows: Row[] = ownerTasks.map((item) => {
          const handoff = handoffs.state(item);
          const failed = handoffFailedText(handoff);
          return {
            title: taskLabel(item),
            href: `/work/${String(item.id)}`,
            sub: `task ${String(item.id)}${DOT}${escapeHtml(item.repo)}${DOT}${escapeHtml(causeLine(item))}${failed === "" ? "" : `<br>${failed}`}`,
            clamp: true,
            aside: escalationActions(item, "/", handoff),
          };
        });
        const issueRows = owner.issues.map((issue) =>
          heldIssueRow(issue, "/", now(), admissions.state(issue.repo, issue.number)),
        );
        const changes = store.read("the proposals' changes", () =>
          owner.proposals.map((version) => diffBlocks(factory.store.diff(version.id)).length),
        );
        const configRows: Row[] = owner.proposals.map((version, index) => {
          const href = `/settings/versions/${String(version.id)}`;
          const count = changes.ok ? changes.value[index] : undefined;
          return {
            title: `v${String(version.id)} ${version.title}`,
            href,
            sub: [
              version.author === "improver" ? "proposal" : "starter skills from an update",
              when(version.createdAt, now()),
              ...(count === undefined
                ? []
                : [count === 1 ? "1 change" : `${String(count)} changes`]),
            ].join(DOT),
            clamp: true,
            aside: buttonLink(href, "Review"),
          };
        });
        const machines = machineRows(t3, views, owner.workers, now());
        const needsCount = taskRows.length + issueRows.length + configRows.length + machines.length;

        const isWaiting = (item: Task): boolean =>
          item.waiting !== null || item.stage === "Escalated";
        const running = inProgress.filter((item) => !isWaiting(item)).length;
        const waiting = inProgress.length - running;

        // With any source unread, an empty list or an exact count would be a claim the page cannot make.
        const incomplete =
          t3.state !== "ok" ||
          [tasks, sources.tasks, issues, proposals, notifications, workers].some(
            (part) => !part.ok,
          );
        const boxes = [
          // The paused box below already says what pausing did.
          isPaused && url.searchParams.get("notice") === "paused" ? "" : notice(url),
          store.banner,
          t3.state === "error" ? t3Error(t3.reason) : "",
          ...views.map(limitNotice),
          isPaused
            ? callout(
                "warn",
                "The factory is paused",
                "No thread starts or resumes until you resume it. Running threads finish.",
                postButton("/factory/resume", "Resume", {
                  fields: { back: "/" },
                  variant: "primary",
                }),
              )
            : blocked.ok && blocked.value !== undefined
              ? callout("info", "No factory thread starts now", escapeHtml(blocked.value))
              : "",
        ].join("");

        const checking = t3.state === "loading" ? loading("Checking T3 links...") : "";
        const needsBody =
          needsCount > 0
            ? group("Tasks", taskRows) +
              group("Filed issues, project removed", issueRows) +
              group("Config", configRows) +
              group("Machines", machines) +
              checking
            : checking !== ""
              ? checking
              : !tasks.ok
                ? empty("Tasks could not be read.")
                : incomplete
                  ? `<p class="calm">${icon("warn")}Some of what may need you could not be read. Reload to try again.</p>`
                  : `<p class="calm">${icon("ok", "t-done")}Nothing needs you. Issues to triage, escalations, proposals, and machine problems show here.</p>`;

        const suggestions = factory.suggestions;
        const triage =
          owner.outside.length === 0
            ? ""
            : section({
                title: "Triage",
                count: owner.outside.length,
                you: true,
                body: rowList([
                  {
                    title: waitingLine(owner.outside.length),
                    titleHtml: `<span class="sm">${escapeHtml(
                      suggestions?.enabled() === true
                        ? verdictCounts(suggestions, owner.outside)
                        : `${waitingLine(owner.outside.length)}.`,
                    )}</span>`,
                    aside: buttonLink("/triage", "Triage issues"),
                  },
                ]),
              });

        const progress = !tasks.ok
          ? empty("Tasks could not be read.")
          : inProgress.length === 0
            ? empty("No tasks in progress.")
            : rowList(
                inProgress.map((item, index) => {
                  const doing = [
                    ...(item.waiting === null ? [] : [item.waiting]),
                    ...(threads.ok ? (threads.value[index] ?? []) : []),
                  ];
                  const fallback = item.stage === "Escalated" ? item.reason : null;
                  return {
                    title: taskLabel(item),
                    href: `/work/${String(item.id)}`,
                    wholeRow: true,
                    sub: [
                      item.repo,
                      ...(doing.length > 0 ? doing : fallback === null ? [] : [fallback]),
                    ]
                      .map(escapeHtml)
                      .join(DOT),
                    aside: stagePill(item),
                  };
                }),
              );
        const recent = !tasks.ok
          ? empty("Tasks could not be read.")
          : finished.length === 0
            ? empty("Finished tasks appear here with their outcome.")
            : rowList(
                finished.slice(0, FINISHED_ROWS).map((item, index) => ({
                  title: taskLabel(item),
                  href: `/work/${String(item.id)}`,
                  wholeRow: true,
                  wide: index >= PHONE_FINISHED_ROWS,
                  sub: `${escapeHtml(item.repo)}${DOT}${when(item.updatedAt, now())}`,
                  aside: stagePill(item),
                })),
              );

        const sections =
          section({
            title: "Needs you",
            count: incomplete || needsCount === 0 ? undefined : needsCount,
            you: true,
            body: needsBody,
          }) +
          triage +
          `<div class="cols">${section({
            title: "In progress",
            count: tasks.ok ? inProgress.length : undefined,
            right: `<span class="sec-right">${
              tasks.ok && inProgress.length > 0
                ? `<span class="muted">${String(running)} running, ${String(waiting)} waiting</span>`
                : ""
            }<a href="/work">Open work</a></span>`,
            body: progress,
          })}${section({
            title: "Recently finished",
            right:
              finished.length === 0
                ? undefined
                : `<a href="/work?tab=finished">All ${String(finished.length)} finished</a>`,
            body: recent,
          })}</div>` +
          systemSection(shell, owner.notifications, now());

        render("Home", boxes + sections, {
          section: "/",
          picker: true,
          refreshSeconds: admissions.busy()
            ? ADMITTING_RELOAD_SECONDS
            : handoffs.busy()
              ? SENDING_RELOAD_SECONDS
              : t3.state === "loading"
                ? LOADING_RELOAD_SECONDS
                : RELOAD_SECONDS,
        });
      },
    },
  ];
}
