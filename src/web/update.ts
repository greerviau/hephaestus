import { UpdateRunningError } from "../self-update.js";
import { CheckRunningError } from "../version-check.js";
import {
  escapeHtml,
  icon,
  callout,
  postButton,
  rowList,
  section,
  statusText,
  input,
  when,
} from "./html.js";
import { UNCHANGED_SCRIPT_TAG } from "./unchanged.js";
import type { FactoryPages } from "./factory.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import { plural } from "../factory/numbers.js";

const PATH = "/update";
const BRANCH_PATH = "/update/branch";
const CHECK_PATH = "/update/check";
/** How often the page reloads while an update runs. */
const RELOAD_SECONDS = 3;

/** The update page: start `update` on the Hephaestus host, and follow its log. */
export function updateRoutes(factory: FactoryPages): Route[] {
  function show(
    context: RouteContext,
    status: number,
    problem: {
      refused?: string;
      branchError?: { value: string; error: string };
      checkFailed?: string;
    } = {},
  ): void {
    const { refused, branchError, checkFailed } = problem;
    const { updater } = factory;
    if (updater === undefined) {
      context.notFound("Not found", "This service cannot update itself.", {
        heading: "No update here",
      });
      return;
    }
    const version = factory.version?.();
    const run = updater.status();
    const branch = factory.updateBranch?.current() ?? version?.branch ?? "main";
    const upstream = `origin/${branch}`;
    const behind = version?.behind ?? 0;
    // Only a check that succeeded can say nothing is newer; an unknown result leaves the button on.
    const upToDate =
      version !== undefined &&
      version.missing !== true &&
      (version.upToDate ?? version.behind === 0) &&
      version.behind !== undefined;
    const news =
      version === undefined
        ? "Unknown"
        : version.missing === true
          ? "No such branch on origin"
          : // Unset both before the first fetch and after a failed one.
            version.behind === undefined
            ? "Unknown"
            : upToDate
              ? "Nothing newer at the last check"
              : behind === 0
                ? "The service runs another branch"
                : `${behind === 1 ? "1 new commit" : `${String(behind)} new commits`}${
                    version.tip === undefined ? "" : `, newest ${version.tip.slice(0, 7)}`
                  }`;
    // The branch to update to is named here even when the running version is unknown.
    const now = Date.now();
    const facts = `<span class="facts">${
      version === undefined
        ? ""
        : `<span><span class="k">running</span><code>${escapeHtml(version.commit.slice(0, 7))}</code></span>`
    }<span><span class="k">${escapeHtml(upstream)}</span>${escapeHtml(news)}</span>${
      version?.checkedAt === undefined
        ? ""
        : `<span><span class="k">last check</span>${when(version.checkedAt, now)}</span>`
    }<span class="muted">updating restarts the service</span></span>`;
    const commits = version?.commits ?? [];
    const older = behind - commits.length;
    const recovery =
      version === undefined
        ? ""
        : `<p class="note">If the dashboard does not come back after an update, run <code>${escapeHtml(version.command)}</code> on the host.</p>`;
    const versionSection = `${
      commits.length === 0
        ? ""
        : rowList(
            commits.map((commit) => ({
              title: commit.title,
              sub: `<code>${escapeHtml(commit.sha.slice(0, 7))}</code> &middot; ${when(commit.date, now)}`,
            })),
          )
    }${
      commits.length === 0 || older <= 0
        ? ""
        : `<p class="note">And ${plural(older, "older commit")}.</p>`
    }${recovery}`;
    const missing =
      version?.missing === true
        ? callout(
            "err",
            `origin has no branch named ${escapeHtml(branch)}`,
            "Update refuses to run until the branch below names one that origin has.",
          )
        : "";
    const branchSection =
      factory.updateBranch === undefined
        ? ""
        : section({
            title: "Branch",
            body: `<div class="sec-body"><form class="branch-form" method="post" action="${BRANCH_PATH}">${input(
              "branch",
              "Branch on origin to update to",
              {
                value: branchError?.value ?? branch,
                maxlength: 200,
                autocomplete: "off",
                hint: "Update pulls and builds this branch. The default is main.",
                ...(branchError === undefined ? {} : { error: branchError.error }),
              },
            )}<button type="submit" class="primary" data-unchanged="Nothing to save: update already uses this branch.">Save branch</button></form></div>${UNCHANGED_SCRIPT_TAG}`,
          });
    // A finished run needs no callout: the status beside the log says so.
    const state = run.running
      ? callout(
          "info",
          "Updating",
          "The service restarts near the end, so this page may fail to load for a few seconds. Reload it then.",
        )
      : run.log === undefined || run.exitCode === 0
        ? ""
        : run.exitCode === undefined
          ? callout(
              "err",
              "The last update stopped before it finished",
              `It was stopped, or the host restarted, partway through, so the checkout may be half updated. Run ${
                version === undefined ? "<code>update</code>" : "the command below"
              } on the host to finish it or roll it back.`,
            )
          : callout("err", "The last update did not finish", "Its log below says why.");
    const refusal = refused === undefined ? "" : callout("err", "Not started", escapeHtml(refused));
    const checkFailure =
      checkFailed === undefined
        ? ""
        : callout(
            "err",
            "The check for updates failed",
            `The page keeps what the last check that worked found. ${escapeHtml(checkFailed)}`,
          );
    const outcome = run.running
      ? statusText("run", "Running")
      : run.exitCode === undefined
        ? statusText("bad", "Stopped")
        : run.exitCode === 0
          ? statusText("done", "Finished")
          : statusText("bad", "Failed");
    const log =
      run.log === undefined
        ? ""
        : section({
            title: "Last run",
            right: outcome,
            body: `<div class="sec-body"><pre class="block">${escapeHtml(run.log)}</pre></div>`,
          });
    context.render(
      "Update",
      `${refusal}${checkFailure}${missing}${state}${versionSection}${branchSection}${log}`,
      {
        status,
        lede: facts,
        ...(run.running
          ? { refreshSeconds: RELOAD_SECONDS }
          : {
              actions: `${
                upToDate
                  ? `<span class="st t-done">${icon("ok")}Up to date at <code>${escapeHtml(version.commit.slice(0, 7))}</code></span>`
                  : ""
              }${
                factory.checkForUpdates === undefined
                  ? ""
                  : postButton(CHECK_PATH, "Check for updates")
              }${postButton(PATH, "Update now", { variant: "primary", disabled: upToDate })}`,
            }),
      },
    );
  }

  return [
    {
      method: "GET",
      path: /^\/update$/,
      handle: (context) => {
        show(context, 200);
      },
    },
    {
      method: "POST",
      path: /^\/update$/,
      handle: (context) => {
        const { updater } = factory;
        if (updater === undefined) {
          show(context, 404);
          return;
        }
        try {
          updater.start();
        } catch (error) {
          // Another update running is a conflict; systemd refusing is the server's failure.
          show(context, error instanceof UpdateRunningError ? 409 : 503, {
            refused: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        redirect(context.response, PATH);
      },
    },
    {
      method: "POST",
      path: /^\/update\/check$/,
      handle: async (context) => {
        const { updater, checkForUpdates } = factory;
        if (updater === undefined || checkForUpdates === undefined) {
          show(context, 404);
          return;
        }
        // An update moves the checkout and fetches the branch itself, so a check then has nothing to add.
        if (updater.status().running) {
          show(context, 409, { refused: "An update is running. Check for updates after it ends." });
          return;
        }
        try {
          await checkForUpdates();
        } catch (error) {
          show(context, error instanceof CheckRunningError ? 409 : 502, {
            checkFailed: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        redirect(context.response, PATH);
      },
    },
    {
      method: "POST",
      path: /^\/update\/branch$/,
      handle: async (context) => {
        const setting = factory.updateBranch;
        if (factory.updater === undefined || setting === undefined) {
          show(context, 404);
          return;
        }
        const form = await context.form();
        if (form === undefined) return;
        const value = form.get("branch") ?? "";
        const refused = await setting.save(value);
        if (refused !== undefined) {
          show(context, 400, { branchError: { value: value.trim(), error: refused } });
          return;
        }
        redirect(context.response, PATH);
      },
    },
  ];
}
