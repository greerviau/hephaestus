import { versionedConfig } from "../config/settings.js";
import { VersionNotFoundError, isProposal, type ConfigVersion } from "../config/store.js";
import { configPage, configTab, refusal, repoFact } from "./config-page.js";
import { ownerReason } from "./workers.js";
import { approveVersion, deployVersion } from "./versions.js";
import { threadHref, type FactoryPages } from "./factory.js";
import {
  calloutHtml,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  fold,
  menu,
  rowList,
  section,
  statusText,
  when,
  type StatusTone,
} from "./html.js";
import { changeDiffs, description, diffBlocks } from "./version-diff.js";
import { scriptRow } from "./script-pages.js";
import { redirect, sendJson, type Route, type RouteContext } from "./http.js";
import { plural } from "../factory/numbers.js";

const STATES: Record<ConfigVersion["state"], readonly [StatusTone, string]> = {
  draft: ["you", "Waiting for you"],
  approved: ["wait", "Approved"],
  deployed: ["done", "Deployed"],
  superseded: ["off", "Superseded"],
  rejected: ["off", "Rejected"],
};

/** Where a version came from, in words: its author, unless the author is a job or the owner. */
const ORIGINS: Readonly<Record<string, string>> = {
  improver: "nightly proposal",
  hephaestus: "starter skill from an update",
  owner: "you",
  install: "the install",
};

const SEP = " &middot; ";
/** How many versions History lists before it asks. */
const SHOWN = 20;
const PICKED_UP = "Workers pick it up once their running threads finish.";

function href(id: number): string {
  return `/settings/versions/${String(id)}`;
}

function origin(version: ConfigVersion): string {
  return escapeHtml(ORIGINS[version.author] ?? version.author);
}

/** Whether a version is the improver's proposal, the one kind that cites threads as evidence. */
function citesThreads(version: ConfigVersion): boolean {
  return version.author === "improver";
}

function facts(parts: readonly string[]): string {
  return `<div class="facts">${parts.filter((part) => part !== "").join("")}</div>`;
}

function fact(key: string, html: string): string {
  return `<span><span class="k">${key}</span>${html}</span>`;
}

/** The Versions tab, each version's page, and the actions that move a version between states. */
export function versionRoutes(factory: FactoryPages): Route[] {
  const { store, deploys } = factory;
  return [
    {
      method: "GET",
      path: /^\/settings\/versions$/,
      handle: (context) => {
        list(context);
      },
    },
    {
      method: "GET",
      path: /^\/settings\/versions\/(\d+)$/,
      handle: (context) => {
        show(context);
      },
    },
    {
      method: "POST",
      path: /^\/settings\/versions\/(\d+)\/(approve|reject|revert|deploy)$/,
      handle: (context) => {
        act(context);
      },
    },
    {
      method: "GET",
      path: /^\/api\/config\/versions$/,
      handle: ({ response }) => {
        sendJson(response, 200, store.list().map(summary));
      },
    },
    {
      method: "GET",
      path: /^\/api\/config\/versions\/(\d+)$/,
      handle: ({ response, params }) => {
        const version = find(Number(params[0]));
        if (version === undefined) sendJson(response, 404, { error: "not found" });
        else {
          sendJson(response, 200, {
            version: { ...version, document: versionedConfig(version.document) },
            diff: store.diff(version.id),
          });
        }
      },
    },
  ];

  function find(id: number): ConfigVersion | undefined {
    try {
      return store.get(id);
    } catch (error) {
      if (error instanceof VersionNotFoundError) return undefined;
      throw error;
    }
  }

  function notFound(context: RouteContext): void {
    configPage(
      context,
      "No such version",
      empty('No such config version. <a href="/settings/versions">Back to versions</a>'),
      {
        status: 404,
        crumbs: [["Settings", "/settings"], ["Versions", "/settings/versions"], ["Not found"]],
      },
    );
  }

  function list(context: RouteContext): void {
    const now = factory.now ?? Date.now;
    const read = context.store.read("versions", () => {
      const versions = store.list();
      return {
        versions,
        scripts: factory.scripts?.waiting() ?? [],
        deployed: store.deployed(),
        waiting: versions
          .filter((version) => version.state === "draft")
          .map((version) => ({
            version,
            changes: diffBlocks(store.diff(version.id)).length,
            evidence: citesThreads(version) ? factory.mcp.evidence(version.id).length : undefined,
          })),
      };
    });
    if (!read.ok) {
      configTab(factory, context, "versions", context.store.banner);
      return;
    }
    const { versions, scripts, deployed, waiting } = read.value;
    const head = facts([
      repoFact(factory),
      deployed === undefined ? "" : fact("deployed", `v${String(deployed.id)}`),
    ]);
    const waits =
      waiting.length + scripts.length === 0
        ? ""
        : section({
            title: "Waiting for you",
            count: waiting.length + scripts.length,
            you: true,
            body: rowList([
              ...waiting.map(({ version, changes, evidence }) => ({
                title: `v${String(version.id)} ${version.title}`.trim(),
                href: href(version.id),
                sub: [
                  origin(version),
                  when(version.createdAt, now()),
                  [
                    plural(changes, "change"),
                    ...(evidence === undefined ? [] : [plural(evidence, "evidence thread")]),
                  ].join(", "),
                ].join(SEP),
                aside: `<a class="btn" href="${href(version.id)}">Review</a>`,
              })),
              ...scripts.map((proposal) => scriptRow(proposal, now())),
            ]),
          });
    const past = versions.filter((version) => version.state !== "draft");
    const all = context.url.searchParams.get("all") === "1";
    const shown = all ? past : past.slice(0, SHOWN);
    const older = past.length - shown.length;
    const history = section({
      title: "History",
      body:
        shown.length === 0
          ? empty("No version deployed or decided yet.")
          : `${rowList(
              shown.map((version) => ({
                title: `v${String(version.id)} ${version.title}`.trim(),
                href: href(version.id),
                wholeRow: true,
                sub: `${origin(version)}${SEP}${when(version.createdAt, now())}`,
                aside: statusText(...STATES[version.state]),
              })),
            )}${older > 0 ? `<a class="more-link" href="/settings/versions?all=1">Show ${String(older)} older</a>` : ""}`,
    });
    configTab(factory, context, "versions", `${head}${waits}${history}`);
  }

  function show(context: RouteContext): void {
    const now = factory.now ?? Date.now;
    const { url } = context;
    const id = Number(context.params[0]);
    const read = context.store.read("a config version", () => {
      const version = find(id);
      return version === undefined
        ? undefined
        : {
            version,
            diff: store.diff(version.id),
            evidence: citesThreads(version) ? factory.mcp.evidence(version.id) : undefined,
            revertible:
              (version.state === "deployed" || version.state === "superseded") &&
              version.parentId !== null &&
              store.canRevert(version.id),
          };
    });
    const v = `v${String(id)}`;
    const crumbs: [string, string?][] = [
      ["Settings", "/settings"],
      ["Versions", "/settings/versions"],
      [v],
    ];
    if (!read.ok) {
      configPage(context, `Version ${String(id)}`, context.store.banner, { heading: v, crumbs });
      return;
    }
    if (read.value === undefined) {
      notFound(context);
      return;
    }
    const { version, diff, evidence, revertible } = read.value;
    const here = href(version.id);
    const draft = version.state === "draft";
    const actions: string[] = [];
    const items: Parameters<typeof menu>[0][number][] = [];
    const dialogs: string[] = [];
    let waiting = "";
    if (draft) {
      const label = deploys === undefined ? "Approve" : "Approve and deploy";
      waiting = calloutHtml(
        "warn",
        "Waiting for you",
        deploys === undefined
          ? `Approving marks ${v} approved. Nothing here deploys it.`
          : `Approving deploys ${v} to every worker.`,
        `${dialogButton("approve-version", label, { variant: "primary" })}${dialogButton("reject-version", "Reject", { variant: "danger" })}`,
      );
      dialogs.push(
        dialog({
          id: "approve-version",
          title: `Approve ${v}`,
          body:
            deploys === undefined
              ? `<p>Approve config ${v}?</p>`
              : `<p>Approve config ${v} and deploy it to every worker?</p><p class="muted">${PICKED_UP}</p>`,
          action: `${here}/approve`,
          submit: `${label} ${v}`,
        }),
        dialog({
          id: "reject-version",
          title: `Reject ${v}`,
          body: `<p>Reject config ${v}? It will never deploy.</p>`,
          action: `${here}/reject`,
          submit: `Reject ${v}`,
          danger: true,
        }),
      );
    }
    if (deploys !== undefined && (version.state === "approved" || version.state === "deployed")) {
      const again = version.state === "deployed";
      // A second start joins the deploy under way, so the button would do nothing.
      const busy = deploys.has(version.id);
      actions.push(
        dialogButton("deploy-version", again ? "Deploy again" : "Deploy", {
          ...(again ? {} : { variant: "primary" as const }),
          ...(busy
            ? { disabled: true, title: `Version ${String(version.id)} is deploying now.` }
            : {}),
        }),
      );
      dialogs.push(
        dialog({
          id: "deploy-version",
          title: `Deploy ${v}`,
          body: `<p>Deploy config ${v} to every worker${again ? " again" : ""}?</p><p class="muted">${PICKED_UP}</p>`,
          action: `${here}/deploy`,
          submit: `Deploy ${v}`,
        }),
      );
    }
    // Reverting a version that changes nothing would make an empty draft, so the menu leaves it out.
    if (revertible && version.parentId !== null) {
      items.push({
        label: `Revert to v${String(version.parentId)}`,
        dialog: "revert-version",
        danger: true,
      });
      dialogs.push(
        dialog({
          id: "revert-version",
          title: `Revert ${v}`,
          body: `<p>Create a draft that undoes the changes of ${v}?</p><p class="muted">Changes a later version changed again are left as they are. Nothing deploys until you approve the draft.</p>`,
          action: `${here}/revert`,
          submit: "Create the revert draft",
        }),
      );
    }
    const conflicts = Number(url.searchParams.get("conflicts") ?? "0");
    const notes =
      Number.isInteger(conflicts) && conflicts > 0
        ? calloutHtml(
            "info",
            "Some changes were left as they are",
            `${String(conflicts)} ${conflicts === 1 ? "change was" : "changes were"} left as ${conflicts === 1 ? "it is" : "they are"}, because a later version changed ${conflicts === 1 ? "it" : "them"} again.`,
          )
        : "";
    const line = facts([
      draft ? "" : statusText(...STATES[version.state]),
      fact(
        isProposal(version) ? "from" : "by",
        `${origin(version)}, ${when(version.createdAt, now())}`,
      ),
      version.parentId === null
        ? ""
        : fact("built on", `<a href="${href(version.parentId)}">v${String(version.parentId)}</a>`),
    ]);
    const threads =
      evidence === undefined
        ? ""
        : section({
            title: "Evidence threads",
            count: evidence.length,
            body:
              evidence.length === 0
                ? empty("The proposal cites no threads.")
                : rowList(
                    evidence.map((item) => ({
                      title: `${item.threadId} on ${item.environmentId}`,
                      href: threadHref(item),
                      wholeRow: true,
                      sub: item.note === "" ? undefined : escapeHtml(item.note),
                    })),
                  ),
          });
    // A rejected version never deploys, so its whole config is not worth a look.
    const whole =
      version.state === "rejected"
        ? ""
        : fold(
            draft ? `Show the whole config as ${v} would deploy it` : "Show the whole config",
            `<pre class="block">${escapeHtml(JSON.stringify(versionedConfig(version.document), null, 2))}</pre>`,
          );
    const head = `${actions.join("")}${menu(items)}`;
    configPage(
      context,
      `Version ${String(version.id)}`,
      `${line}${notes}${waiting}${description(version)}${section({
        title: "Changes",
        count: diffBlocks(diff).length,
        body: changeDiffs(diff),
      })}${whole}${threads}${dialogs.join("")}`,
      {
        heading: `${v} ${version.title}`.trim(),
        ...(head === "" ? {} : { actions: head }),
        crumbs,
      },
    );
  }

  function act(context: RouteContext): void {
    const { response, params } = context;
    const id = Number(params[0]);
    const action = params[1];
    if (find(id) === undefined || (action === "deploy" && deploys === undefined)) {
      notFound(context);
      return;
    }
    const here = href(id);
    const refuse = (title: string, error: unknown): void => {
      refusal(context, 409, title, ownerReason(error), here, `Back to version ${String(id)}`);
    };
    if (action === "deploy") {
      try {
        if (deploys !== undefined) deployVersion(store, deploys, id);
        redirect(response, here);
      } catch (error) {
        refuse("Not deployed", error);
      }
      return;
    }
    try {
      if (action === "revert") {
        const { version, conflicts } = store.revert(id, "owner");
        redirect(response, `${href(version.id)}?conflicts=${String(conflicts.length)}`);
        return;
      }
      // Approval starts the deploy, which runs in the background; a failed one can be retried from the page.
      if (action === "reject") store.reject(id);
      else approveVersion(store, deploys, id);
    } catch (error) {
      refuse("Not allowed", error);
      return;
    }
    redirect(response, here);
  }
}

function summary(version: ConfigVersion): Omit<ConfigVersion, "document"> {
  return {
    id: version.id,
    parentId: version.parentId,
    state: version.state,
    author: version.author,
    title: version.title,
    message: version.message,
    createdAt: version.createdAt,
  };
}
