import type { ScriptProposal } from "../factory/script-proposals.js";
import { configPage, refusal } from "./config-page.js";
import { threadHref, type FactoryPages } from "./factory.js";
import {
  buttonLink,
  calloutHtml,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  keyValues,
  rowList,
  section,
  statusText,
  when,
  type Row,
  type StatusTone,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import { markdownHtml } from "./markdown.js";
import { ownerReason } from "./workers.js";

const STATES: Record<ScriptProposal["state"], readonly [StatusTone, string]> = {
  draft: ["you", "Waiting for you"],
  filed: ["done", "Issue filed"],
  rejected: ["off", "Rejected"],
};

function href(id: number): string {
  return `/settings/scripts/${String(id)}`;
}

function issueLink(repo: string, number: number): string {
  return `<a href="https://github.com/${escapeHtml(repo)}/issues/${String(number)}">${escapeHtml(repo)}#${String(number)}</a>`;
}

/** A script proposal's row in a list of what waits for the owner. */
export function scriptRow(proposal: ScriptProposal, now: number): Row {
  return {
    title: proposal.title,
    href: href(proposal.id),
    sub: [
      `script for ${escapeHtml(proposal.repo)}`,
      when(proposal.createdAt, now),
      `${String(proposal.tasks.length)} tasks`,
    ].join(" &middot; "),
    clamp: true,
    aside: buttonLink(href(proposal.id), "Review"),
  };
}

/** Each script proposal's page, and the approval that files its issue or the rejection. */
export function scriptRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "GET",
      path: /^\/settings\/scripts\/(\d+)$/,
      handle: (context) => {
        show(context);
      },
    },
    {
      method: "POST",
      path: /^\/settings\/scripts\/(\d+)\/(approve|reject)$/,
      handle: (context) => act(context),
    },
  ];

  function crumbs(label: string): [string, string?][] {
    return [["Settings", "/settings"], ["Versions", "/settings/versions"], [label]];
  }

  function notFound(context: RouteContext): void {
    configPage(
      context,
      "No such script proposal",
      empty('No such script proposal. <a href="/settings/versions">Back to versions</a>'),
      { status: 404, crumbs: crumbs("Not found") },
    );
  }

  function show(context: RouteContext): void {
    const now = factory.now ?? Date.now;
    const id = Number(context.params[0]);
    const scripts = factory.scripts;
    const read = context.store.read("a script proposal", () => {
      const proposal = scripts?.find(id);
      return proposal === undefined || scripts === undefined
        ? undefined
        : { proposal, evidence: scripts.evidence(id), issue: scripts.issue(id) };
    });
    if (!read.ok) {
      configPage(context, "Script proposal", context.store.banner, {
        crumbs: crumbs("Script proposal"),
      });
      return;
    }
    if (read.value === undefined) {
      notFound(context);
      return;
    }
    const { proposal, evidence, issue } = read.value;
    const here = href(proposal.id);
    const draft = proposal.state === "draft";
    const waiting = draft
      ? calloutHtml(
          "warn",
          "Waiting for you",
          `Approving files the issue below on ${escapeHtml(proposal.repo)}, and the factory takes it as a task. Nothing is filed until you approve.`,
          `${dialogButton("approve-script", "Approve and file the issue", { variant: "primary" })}${dialogButton("reject-script", "Reject", { variant: "danger" })}`,
        ) +
        dialog({
          id: "approve-script",
          title: "File the issue",
          body: `<p>File the issue for this script on ${escapeHtml(proposal.repo)}? The factory takes it as a task.</p>`,
          action: `${here}/approve`,
          submit: "File the issue",
        }) +
        dialog({
          id: "reject-script",
          title: "Reject the script",
          body: "<p>Reject this script? Nothing is filed.</p>",
          action: `${here}/reject`,
          submit: "Reject",
          danger: true,
        })
      : "";
    const details = keyValues([
      ["Status", statusText(...STATES[proposal.state])],
      ["Project", escapeHtml(proposal.repo)],
      ["Proposed", when(proposal.createdAt, now())],
      ...(proposal.issueNumber === null
        ? []
        : [["Issue", issueLink(proposal.repo, proposal.issueNumber)] as const]),
    ]);
    const threads = section({
      title: "Evidence threads",
      count: evidence.length,
      body: rowList(
        evidence.map((item) => ({
          title: `${item.threadId} on ${item.environmentId}`,
          href: threadHref(item),
          wholeRow: true,
          sub: item.note === "" ? undefined : escapeHtml(item.note),
        })),
      ),
    });
    configPage(
      context,
      proposal.title,
      `${details}${waiting}${section({
        title: draft ? "The issue it files" : "The issue",
        body: `<div class="issue-body">${markdownHtml(issue.body)}</div>`,
      })}${threads}`,
      { heading: proposal.title, crumbs: crumbs("Script proposal") },
    );
  }

  async function act(context: RouteContext): Promise<void> {
    const { response, params } = context;
    const id = Number(params[0]);
    const scripts = factory.scripts;
    if (scripts?.find(id) === undefined) {
      notFound(context);
      return;
    }
    const here = href(id);
    try {
      if (params[1] === "reject") scripts.reject(id);
      else await scripts.approve(id);
    } catch (error) {
      refusal(
        context,
        409,
        params[1] === "reject" ? "Not rejected" : "Not filed",
        ownerReason(error),
        here,
        "Back to the script proposal",
      );
      return;
    }
    redirect(response, here);
  }
}
