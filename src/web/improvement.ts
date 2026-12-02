import { diffValues, type Change } from "../config/diff.js";
import { edits, type Op } from "../config/text-diff.js";
import { VersionNotFoundError, isProposal, type ConfigVersion } from "../config/store.js";
import { STORE_ERROR, notice, read, threadHref, withNotice, type FactoryPages } from "./factory.js";
import {
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  layout,
  pageHead,
  rowList,
  section,
  statusText,
  when,
  type StatusTone,
} from "./html.js";
import { approveVersion } from "./versions.js";
import { redirect, sendHtml, type Route, type RouteContext } from "./http.js";

const STATES: Record<ConfigVersion["state"], readonly [StatusTone, string]> = {
  draft: ["you", "Waiting for you"],
  approved: ["wait", "Approved"],
  deployed: ["done", "Deployed"],
  superseded: ["off", "Superseded"],
  rejected: ["bad", "Rejected"],
};

const SEP = " &middot; ";
const APPROVE_DIALOG = "approve-proposal";
const REJECT_DIALOG = "reject-proposal";

function stateText(version: ConfigVersion): string {
  return statusText(...STATES[version.state]);
}

function count(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? "" : "s"}`;
}

/** A value as the lines a diff shows: text by its own lines, anything else as JSON. */
function lines(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return JSON.stringify(value, null, 2).split("\n");
  if (value === "") return [];
  const all = value.replace(/\r\n?/g, "\n").split("\n");
  // A final newline ends the last line; it does not start an empty one.
  if (all.at(-1) === "") all.pop();
  return all;
}

function isFolder(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The changes split down to their text leaves. A whole skill added or removed
 * arrives as one change holding an object of files; shown as JSON its text
 * would be one escaped line, so each file gets its own diff instead.
 */
export function diffBlocks(changes: readonly Change[]): Change[] {
  return changes.flatMap((change): Change[] => {
    const { before, after } = change;
    const folders =
      (isFolder(before) || before === undefined) &&
      (isFolder(after) || after === undefined) &&
      (isFolder(before) || isFolder(after));
    if (!folders) return [change];
    const leaves = diffValues(before ?? {}, after ?? {}, change.path);
    return leaves.length === 0 ? [change] : diffBlocks(leaves);
  });
}

/** Unchanged runs between two changes up to this long are shown; longer ones are counted. */
const SHOWN_RUN = 5;

/**
 * A config version's changes, one diff per changed text or value. Each text
 * is compared line by line, so only the lines that differ are marked. Lines
 * that open or close both sides unchanged are counted instead of shown, so a
 * one-line edit to a long instruction text reads as one line.
 */
export function changeDiffs(changes: readonly Change[]): string {
  if (changes.length === 0) return empty("No changes.");
  return diffBlocks(changes)
    .map((change) => {
      const path = escapeHtml(change.path.join("."));
      const ops = edits(lines(change.before), lines(change.after));
      const runs: Op[][] = [];
      for (const op of ops) {
        const last = runs.at(-1);
        if (last?.[0] !== undefined && (last[0].kind === " ") === (op.kind === " ")) last.push(op);
        else runs.push([op]);
      }
      const body = runs
        .map((run, index) => {
          if (run[0]?.kind === " ") {
            const edge = index === 0 || index === runs.length - 1;
            if (edge || run.length > SHOWN_RUN) {
              return `<div class="ln ctx">  ${count(run.length, "unchanged line")}</div>`;
            }
            return run.map((op) => `<div class="ln">  ${escapeHtml(op.text)}</div>`).join("");
          }
          // Removed lines before added ones, as a reader compares old to new.
          const ordered = [
            ...run.filter((op) => op.kind === "-"),
            ...run.filter((op) => op.kind === "+"),
          ];
          return ordered
            .map(
              (op) =>
                `<div class="ln ${op.kind === "-" ? "del" : "add"}">${op.kind} ${escapeHtml(op.text)}</div>`,
            )
            .join("");
        })
        .join("");
      return `<div class="diff"><div class="path">${path}</div>${body === "" ? '<div class="ln ctx">  Empty file.</div>' : body}</div>`;
    })
    .join("");
}

/** What a version does, under its title, unless its message says no more than the title. */
export function description(version: ConfigVersion): string {
  const message = version.message.trim();
  if (message === "" || message === version.title) return "";
  return section({ title: "What it does", body: `<p class="desc">${escapeHtml(message)}</p>` });
}

/** The Self-improvement pages: the improver's proposals with their diff and evidence, and the owner's gate. */
export function improvementRoutes(factory: FactoryPages): Route[] {
  const now = factory.now ?? Date.now;
  const { store } = factory;

  function proposal(id: number): ConfigVersion | undefined {
    try {
      const version = store.get(id);
      return isProposal(version) ? version : undefined;
    } catch (error) {
      if (error instanceof VersionNotFoundError) return undefined;
      throw error;
    }
  }

  function notFound({ response, shell }: RouteContext): void {
    sendHtml(
      response,
      404,
      layout(
        "Not found",
        `${pageHead({ title: "No such proposal" })}${empty("This is not a proposal.")}`,
        {
          section: "/proposals",
          shell,
          crumbs: [["Self-improvement", "/proposals"], ["Not found"]],
        },
      ),
    );
  }

  return [
    {
      method: "GET",
      path: /^\/proposals$/,
      handle: ({ response, url, shell }) => {
        const proposals = read("proposals", () => store.list().filter(isProposal));
        const pending = read("proposal details", () =>
          (proposals.ok ? proposals.value : [])
            .filter((version) => version.state === "draft")
            .map((version) => ({
              version,
              changes: store.diff(version.id).length,
              evidence: factory.mcp.evidence(version.id).length,
            })),
        );
        const failed = !proposals.ok || !pending.ok;

        const waiting = !pending.ok
          ? section({ title: "Waiting for you", body: empty("Proposals could not be read.") })
          : section({
              title: "Waiting for you",
              count: pending.value.length,
              body:
                pending.value.length === 0
                  ? empty("No proposals waiting.")
                  : rowList(
                      pending.value.map(({ version, changes, evidence }) => ({
                        title: `v${String(version.id)} ${version.title}`,
                        href: `/proposals/${String(version.id)}`,
                        wholeRow: true,
                        sub: [
                          `Proposed ${when(version.createdAt, now())}`,
                          count(changes, "change"),
                          count(evidence, "evidence thread"),
                        ].join(SEP),
                        aside: '<span class="btn">Review</span>',
                      })),
                    ),
            });

        const past = proposals.ok
          ? proposals.value.filter((version) => version.state !== "draft")
          : [];
        const history =
          past.length === 0
            ? ""
            : section({
                title: "Past proposals",
                count: past.length,
                body: rowList(
                  past.map((version) => ({
                    title: `v${String(version.id)} ${version.title}`,
                    href: `/config/versions/${String(version.id)}`,
                    wholeRow: true,
                    sub: when(version.createdAt, now()),
                    aside: stateText(version),
                  })),
                ),
              });

        sendHtml(
          response,
          200,
          layout(
            "Self-improvement",
            `${pageHead({ title: "Self-improvement" })}${notice(url)}${failed ? STORE_ERROR : ""}${waiting}${history}`,
            { section: "/proposals", shell },
          ),
        );
      },
    },
    {
      method: "GET",
      path: /^\/proposals\/(\d+)$/,
      handle: (context) => {
        const { response, url, params, shell } = context;
        const id = Number(params[0]);
        const loaded = read("a proposal", () => {
          const version = proposal(id);
          return version === undefined
            ? undefined
            : { version, diff: store.diff(id), evidence: factory.mcp.evidence(id) };
        });
        if (!loaded.ok) {
          sendHtml(
            response,
            200,
            layout("Proposal", `${pageHead({ title: `Proposal v${String(id)}` })}${STORE_ERROR}`, {
              section: "/proposals",
              shell,
              crumbs: [["Self-improvement", "/proposals"], [`v${String(id)}`]],
            }),
          );
          return;
        }
        if (loaded.value === undefined) {
          notFound(context);
          return;
        }
        const { version, diff, evidence } = loaded.value;
        const name = `v${String(id)}`;
        const draft = version.state === "draft";
        const head = pageHead({
          title: `${name} ${version.title}`,
          lede: [
            stateText(version),
            `proposed ${when(version.createdAt, now())}`,
            `built on v${String(version.parentId ?? "-")}`,
          ].join(SEP),
          ...(draft
            ? {
                actions: `${dialogButton(APPROVE_DIALOG, "Approve and deploy", { variant: "primary" })}${dialogButton(REJECT_DIALOG, "Reject")}`,
              }
            : {}),
        });
        const threads =
          evidence.length === 0
            ? empty("The proposal cites no threads.")
            : rowList(
                evidence.map((item) => ({
                  title: `${item.threadId} on ${item.environmentId}`,
                  href: threadHref(item),
                  wholeRow: true,
                  sub: item.note === "" ? undefined : escapeHtml(item.note),
                })),
              );
        const dialogs = draft
          ? `${dialog({
              id: APPROVE_DIALOG,
              title: `Approve ${name}`,
              body: `<p>Deploy config ${name} to every worker?</p><p class="muted">Workers pick it up once their running threads finish.</p>`,
              action: `/proposals/${String(id)}/approve`,
              submit: `Approve and deploy ${name}`,
            })}${dialog({
              id: REJECT_DIALOG,
              title: `Reject ${name}`,
              body: `<p>Reject config ${name}? It will never deploy.</p>`,
              action: `/proposals/${String(id)}/reject`,
              submit: `Reject ${name}`,
              danger: true,
            })}`
          : "";
        sendHtml(
          response,
          200,
          layout(
            `Proposal ${name}`,
            `${head}${notice(url)}${description(version)}${section({ title: "Changes", count: diffBlocks(diff).length, body: changeDiffs(diff) })}${section(
              { title: "Evidence threads", count: evidence.length, body: threads },
            )}${dialogs}`,
            { section: "/proposals", shell, crumbs: [["Self-improvement", "/proposals"], [name]] },
          ),
        );
      },
    },
    {
      method: "POST",
      path: /^\/proposals\/(\d+)\/(approve|reject)$/,
      handle: (context) => {
        const { response, params } = context;
        const id = Number(params[0]);
        if (proposal(id) === undefined) {
          notFound(context);
          return;
        }
        // A refusal returns to the proposal, which shows the state that caused it.
        const refused = withNotice(`/proposals/${String(id)}`, "proposal-refused");
        if (params[1] === "reject") {
          try {
            store.reject(id);
          } catch (error) {
            console.error(`Rejecting proposal ${String(id)} failed`, error);
            redirect(response, refused);
            return;
          }
          redirect(response, withNotice("/proposals", "proposal-rejected"));
          return;
        }
        // The deploy runs in the background; the sidebar shows how it ends.
        let approval;
        try {
          approval = approveVersion(store, factory.deploys, id);
        } catch (error) {
          console.error(`Approving proposal ${String(id)} failed`, error);
          redirect(response, refused);
          return;
        }
        const notice = {
          deploying: "approved",
          approved: "not-deployed",
          "already-deployed": "already-deployed",
        }[approval];
        redirect(response, withNotice("/proposals", notice));
      },
    },
  ];
}
