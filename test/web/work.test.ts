import { afterEach, describe, expect, it } from "vitest";
import {
  CHANGES_REQUESTED_DETAIL,
  MERGE_CONFLICT_DETAIL,
  ROUNDS_RAN_OUT,
} from "../../src/factory/tasks.js";
import { decideMerge } from "../../src/factory/gate.js";
import { PRESETS } from "../../src/config/policy.js";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { STYLESHEET } from "../../src/web/style.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { MERGE_STEP_REASONS, checksPassedAtGate } from "../../src/factory/pipeline.js";
import type { WorkerView } from "../../src/workers/manager.js";
import { sampleConfig } from "../config/fixtures.js";
import { SHA, only, pr, type Harness } from "../factory/harness.js";
import {
  atOneThreadLimit,
  escalatedTask,
  externalIssue,
  NOW,
  runningTask,
  setUp,
  startDashboard,
  type Dashboard,
} from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const SHA2 = "2222222222222222222222222222222222222222";
/** A policy whose project turned review off. */
const NO_REVIEW = { ...PRESETS.standard, requireReview: false };
const MERGE = "3333333333333333333333333333333333333333";

/** A task whose PR 6 was reviewed and sits at the merge gate. */
function mergingTask(h: Harness, waiting: string | null = null): number {
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 11, title: "Under test" }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", { workerEnv: "w1" });
  h.tasks.transition(id, "Reviewing", "PR #6 at 2222222", { prNumber: 6, headSha: SHA2 });
  h.tasks.transition(id, "Merging", `approved at ${SHA2}`);
  if (waiting !== null) h.tasks.update(id, { waiting });
  return id;
}

/** A task the reviewer sent back once and a conflict sent back once, now in review again. */
function sentBackTask(h: Harness): number {
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 12, title: "Twice sent back" }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", {
    workerEnv: "w1",
    policy: PRESETS.standard,
  });
  h.tasks.transition(id, "Reviewing", "PR #9 at 1111111", { prNumber: 9, headSha: SHA });
  h.tasks.transition(id, "Implementing", "the reviewer asked for changes", { rounds: 1 });
  h.tasks.transition(id, "Reviewing", "PR #9 at 2222222", { headSha: SHA2 });
  h.tasks.transition(id, "Merging", `approved at ${SHA2}`);
  h.tasks.transition(id, "Implementing", MERGE_CONFLICT_DETAIL, { rounds: 2 });
  h.tasks.transition(id, "Reviewing", "PR #9 at 2222222", { headSha: SHA2 });
  return id;
}

/** A task merged by Hephaestus whose merge commit passed its checks. */
function doneTask(h: Harness): number {
  const id = mergingTask(h);
  h.tasks.recordReview({
    taskId: id,
    headSha: SHA2,
    reviewer: "codex",
    author: "claude",
    verdict: "approve",
    threadId: "t-rev",
    advisory: "",
  });
  h.tasks.transition(id, "Validating", `merged PR #6 as ${MERGE}`, {
    mergeSha: MERGE,
    expectedChecks: ["check:unit", "check:lint"],
  });
  h.tasks.transition(id, "Done", `checks passed on ${MERGE}`);
  return id;
}

/** The separator the Work list puts between parts of a row's second line. */
const DOT = ' <span aria-hidden="true">&middot;</span> ';

const MERGE2 = "4444444444444444444444444444444444444444";

/** A task whose merge of PR 6 as MERGE is being checked on the default branch. */
function validatingTask(h: Harness): number {
  const id = mergingTask(h);
  h.tasks.transition(id, "Validating", `merged PR #6 as ${MERGE}`, {
    mergeSha: MERGE,
    expectedChecks: ["check:unit"],
  });
  return id;
}

/** What the Proof section says about the checks after the merge. */
function checksAfterMerge(html: string): string {
  const row = /Checks after the merge.*?<\/li>/s.exec(html)?.[0] ?? "";
  return (
    /<span class="st [^"]*">(?:<svg.*?<\/svg>|<span class="dot"><\/span>)?([^<]*)<\/span>/s.exec(
      row,
    )?.[1] ?? ""
  );
}

function worker(): WorkerView {
  return {
    environmentId: "w1",
    label: "worker one",
    enabled: true,
    home: "/home/w",
    deployedVersion: 1,
    deployedSha: "abc",
    instances: {},
    facts: null,
    ownerLabels: [],
    tasks: {},
    claude: "signed-in",
    codex: "signed-in",
    runnable: ["claude", "codex"],
    jobs: { implement: "claude", review: "codex" },
    ready: true,
    blocker: undefined,
    ownerStep: false,
  };
}

async function getAs(running: Dashboard, path: string, repo: string): Promise<string> {
  const response = await fetch(`${running.base}${path}`, {
    headers: { cookie: `${running.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` },
  });
  return response.text();
}

/** A Work list row's markup, found by its task's link. */
function row(html: string, id: number): string {
  return (
    new RegExp(`<a class="grid-row" href="/work/${String(id)}"[^>]*>(.*?)</a>`, "s").exec(
      html,
    )?.[1] ?? ""
  );
}

/** The text a row's line under its title shows, split at its own line break. */
function subLines(html: string, id: number): { first: string; second: string; secondHtml: string } {
  const sub = /<span class="subline">(.*?)<\/span><\/div>/s.exec(row(html, id))?.[1] ?? "";
  const at = sub.indexOf('<span class="line">');
  const text = (part: string): string =>
    part
      .replace(/<[^>]+>/g, "")
      .replace(/&middot;/g, "\u00b7")
      .replace(/\s+/g, " ")
      .trim();
  const secondHtml = at < 0 ? "" : sub.slice(at + '<span class="line">'.length);
  return { first: text(at < 0 ? sub : sub.slice(0, at)), second: text(secondHtml), secondHtml };
}

/** The page's main content, without the sidebar. */
function main(html: string): string {
  return html.slice(html.indexOf('<main id="main"'));
}

/** The tracker's steps as `class:name` pairs. */
function steps(html: string): string[] {
  const track = /<ol class="track"[^>]*>(.*?)<\/ol>/s.exec(html)?.[1] ?? "";
  return [
    ...track.matchAll(/<li class="([^"]*)"[^>]*>.*?<span class="name">([^<]+)<\/span>/gs),
  ].map((match) => `${match[1] ?? ""}:${match[2] ?? ""}`);
}

describe("Work", () => {
  it("opens on the tasks in progress, with tabs in pipeline order that count each group", async () => {
    dashboard = await startDashboard();
    const running = runningTask(dashboard.h);
    const escalated = escalatedTask(dashboard.h);
    doneTask(dashboard.h);
    await externalIssue(dashboard.h);

    const { status, html } = await dashboard.get("/work");

    expect(status).toBe(200);
    expect(html).toContain("<h1");
    const nav = /<nav class="tabs[^"]*"[^>]*>(.*?)<\/nav>/s.exec(html)?.[1] ?? "";
    expect([...nav.matchAll(/">([^<]+)<span/g)].map((m) => m[1])).toEqual([
      "Needs you",
      "Queue",
      "In progress",
      "Parked",
      "Finished",
      "All",
    ]);
    // The outside issue waits on Triage, so only the escalated task counts here.
    expect(html).toContain('<a href="/work?tab=needs">Needs you<span class="n you">1</span></a>');
    expect(html).toContain(
      '<a href="/work" aria-current="page">In progress<span class="n">1</span></a>',
    );
    expect(html).toContain('<a href="/work?tab=finished">Finished<span class="n">1</span></a>');
    expect(html).toContain('<a href="/work?tab=all">All<span class="n">3</span></a>');
    expect(html).toContain(`href="/work/${String(running)}"`);
    expect(html).toContain("#8 Add a cache");
    expect(subLines(html, running).first).toBe(`task ${String(running)} \u00b7 octo/app`);
    expect(subLines(html, running).second).toMatch(/^Implement on w1, Codex \u00b7 /);
    expect(html).not.toContain(`href="/work/${String(escalated)}"`);
    expect(html).not.toContain("Under test");
    expect(html).not.toContain("sent back");
  });

  it("puts a row's task and project on one line and what it does, wrapping only at spaces, on the next", async () => {
    dashboard = await startDashboard({ workers: [{ ...worker(), label: "mark-01" }] });
    const running = runningTask(dashboard.h);
    const merging = mergingTask(dashboard.h, "checks are running");

    const html = main((await dashboard.get("/work")).html);

    const implementing = subLines(html, running);
    expect(implementing.first).toBe(`task ${String(running)} \u00b7 octo/app`);
    expect(implementing.second).toMatch(/^Implement on mark-01, Codex \u00b7 \S/);
    // The machine name is one unbreakable word in a span that breaks only at spaces.
    expect(implementing.secondHtml).toMatch(
      /^<span class="at-spaces">Implement on <span class="nobr">mark-01,<\/span> Codex<\/span>/,
    );
    const waiting = subLines(html, merging);
    expect(waiting.first).toBe(`task ${String(merging)} \u00b7 octo/app`);
    expect(waiting.second).toMatch(/^checks are running \u00b7 PR #6 \u00b7 \S/);
    // What a phone adds after the activity, the PR and time, breaks only at its spaces too.
    expect(waiting.secondHtml).toContain('<span class="show-m-i at-spaces">');
    expect(row(html, merging)).toContain('<span class="title">#11 Under test</span>');
    expect(STYLESHEET).toContain(".grid-row .subline .line");
  });

  it("offers the tabs as one select on a phone, with what needs you on the line under it", async () => {
    dashboard = await startDashboard();
    escalatedTask(dashboard.h);
    runningTask(dashboard.h);

    const active = (await dashboard.get("/work")).html;
    const form = /<form class="tabsel"[^]*?<\/form>/.exec(active)?.[0] ?? "";
    expect(form).toContain('method="get" action="/work"');
    expect(form).toContain('<select name="tab" aria-label="Show" data-submit-on-change>');
    expect(form).toContain('<option value="active" selected>In progress (1)</option>');
    expect(form).toContain('<option value="needs">Needs you (1)</option>');
    expect(form).toContain("1 of 4 threads running");
    expect(form).toContain('<a class="t-you" href="/work?tab=needs">Needs you (1)</a>');
    expect(form).toContain("<noscript>");

    const needs = (await dashboard.get("/work?tab=needs")).html;
    const there = /<form class="tabsel"[^]*?<\/form>/.exec(needs)?.[0] ?? "";
    expect(there).toContain('<option value="needs" selected>Needs you (1)</option>');
    expect(there).not.toContain('class="t-you"');
  });

  it("says in one line why new threads wait on a usage reserve, linked to Accounts", async () => {
    dashboard = await startDashboard({
      usage: {
        usage: () => [],
        instances: () => [],
        reserves: () => undefined,
        holds: () => [
          {
            provider: "claude",
            subject: "Claude account team",
            why: "Claude account team has used 81% of its weekly Opus window.",
            window: "weekly Opus",
            usedPercent: 81,
            resetsAt: "2026-11-28T12:00:00Z",
            reserve: 20,
          } as never,
        ],
      },
    });

    const { html } = await dashboard.get("/work");

    expect(html).toMatch(
      /<div class="strip"><svg [^]*?<\/svg><span class="grow">New threads wait on Claude account team\.<a href="\/machines#accounts">Accounts<\/a><\/span><\/div>/,
    );
    expect(html).not.toContain("Provider usage");
    expect(html).not.toContain("81%");
  });

  it("links Request work to a page of its own that returns here", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/work?tab=finished");

    expect(html).toContain(
      '<a class="btn primary" href="/work/new?back=%2Fwork%3Ftab%3Dfinished">Request work</a>',
    );
    expect(html).not.toContain('action="/work/issues/file"');
  });

  it("reloads every 10 seconds at the same address, without the notice", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/work?tab=needs&notice=admitted");

    expect(html).toContain("Issue admitted");
    expect(html).toContain('<meta http-equiv="refresh" content="10;url=/work?tab=needs">');
  });

  it("says how many threads run against the limit", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);

    const { html } = await dashboard.get("/work");

    // The count sits in the head of the column of the rows it counts.
    expect(html).toMatch(
      /<div class="grid-head"[^>]*><span>Task <span class="muted">&middot; 1 of 4 threads running<\/span><\/span>/,
    );
    expect(html).not.toContain("No thread starts now");
  });

  it("shows no notice when the running-thread limit is reached, and still counts the threads", async () => {
    dashboard = await startDashboard();
    atOneThreadLimit(dashboard);
    runningTask(dashboard.h);

    const { html } = await dashboard.get("/work");
    expect(html).toContain("1 of 1 threads running");
    expect(html).not.toContain("No thread starts now");
    expect(html).not.toContain("running factory threads is reached");
  });

  it("says why no thread starts when the factory is paused", async () => {
    dashboard = await startDashboard();
    dashboard.h.pipeline.setPaused(true);

    const { html } = await dashboard.get("/work");
    expect(html).toContain("No thread starts now");
    expect(html).toContain("The factory is paused.");
  });

  it("shows the tasks in progress only as a list, with no layout toggle", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const implementing = runningTask(h);
    const merging = mergingTask(h, "checks are running");

    // A view parameter in the address does not change the layout.
    for (const path of ["/work", "/work?view=board"]) {
      const { status, html } = await dashboard.get(path);
      expect(status).toBe(200);
      const page = main(html);
      expect(page).toContain("1 of 4 threads running");
      expect(page).toContain(`href="/work/${String(implementing)}"`);
      expect(page).toContain(`href="/work/${String(merging)}"`);
      expect(page).toContain("Implement on w1, Codex");
      expect(page).toContain("checks are running");
      expect(page).not.toContain('aria-label="Layout"');
      expect(page).not.toContain('href="/work?view=board"');
      expect(page).not.toContain('class="lane"');
      expect(page).not.toContain('class="tile"');
    }
  });

  it("lists the queue in the lead's order, then the tasks waiting for the lead, then the deferred ones", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.pipeline.setPaused(true);
    const later = h.tasks.create({ repo: "octo/app", issueNumber: 20, title: "Queued later" }).id;
    const first = h.tasks.create({ repo: "octo/app", issueNumber: 21, title: "Queued first" }).id;
    const untriaged = h.tasks.create({ repo: "octo/app", issueNumber: 22, title: "Untriaged" }).id;
    const deferred = h.tasks.create({ repo: "octo/app", issueNumber: 23, title: "Deferred" }).id;
    await h.pipeline.queue(later, "brief");
    await h.pipeline.queue(first, "brief", later);
    await h.pipeline.defer(deferred, "needs <the> parser", later);
    runningTask(h);

    const { status, html } = await dashboard.get("/work?tab=queue");

    expect(status).toBe(200);
    expect(html).toContain(
      '<a href="/work?tab=queue" aria-current="page">Queue<span class="n">4</span></a>',
    );
    expect(html).toContain('<a href="/work">In progress<span class="n">1</span></a>');
    const page = main(html);
    const order = [
      "1. #21 Queued first",
      "2. #20 Queued later",
      "#22 Untriaged",
      "#23 Deferred",
    ].map((text) => page.indexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(page).toContain(
      '<h2>Queued<span class="n">2</span></h2><span class="r">in the lead&#39;s order</span>',
    );
    expect(page).toContain(
      '<h2>Planning<span class="n">1</span></h2><span class="r">admitted, not yet ordered</span>',
    );
    expect(page).toContain('<h2>Deferred<span class="n">1</span></h2>');
    // Queued and Deferred say why each waits; Planning has nothing to say.
    expect(page.match(/<span class="hide-m">Why it waits<\/span>/g)).toHaveLength(2);
    expect(page).toContain(
      `until <a href="/work/${String(later)}">task ${String(later)}</a> (#20) is finished: needs &lt;the&gt; parser`,
    );
    expect(page).not.toContain("#8 Add a cache");
    expect(page).not.toContain(`href="/work/${String(untriaged)}/abandon`);
  });

  it("says why a queued task waits only where it differs from the row above", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.pipeline.setPaused(true);
    const ids = [30, 31, 32].map(
      (n) => h.tasks.create({ repo: "octo/app", issueNumber: n, title: `Q${String(n)}` }).id,
    );
    for (const id of ids) await h.pipeline.queue(id, "brief");
    h.tasks.update(ids[0] ?? 0, { waiting: "every worker is at its task limit" });
    h.tasks.update(ids[1] ?? 0, { waiting: "every worker is at its task limit" });
    h.tasks.update(ids[2] ?? 0, { waiting: "no worker signs in Claude" });

    const page = main((await dashboard.get("/work?tab=queue")).html);

    // Once in the column and once in the phone's line under the title, for each cause shown.
    expect(page.match(/every worker is at its task limit/g)).toHaveLength(2);
    expect(page.match(/no worker signs in Claude/g)).toHaveLength(2);
  });

  it("says when nothing waits to start", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);

    const page = main((await dashboard.get("/work?tab=queue")).html);

    expect(page).toContain("No task is waiting to start.");
  });

  it("shows a queued task's place in the queue and a deferred task's reason on its page", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.pipeline.setPaused(true);
    const queued = h.tasks.create({ repo: "octo/app", issueNumber: 20, title: "Queued" }).id;
    const deferred = h.tasks.create({ repo: "octo/app", issueNumber: 21, title: "Deferred" }).id;
    await h.pipeline.queue(queued, "brief");
    await h.pipeline.defer(deferred, "wait for room");

    const queuedPage = (await dashboard.get(`/work/${String(queued)}`)).html;
    expect(steps(queuedPage).slice(0, 3)).toEqual([
      "past:Admitted",
      "now hold:Queued",
      ":Implementing",
    ]);
    expect(queuedPage).toContain("1st in the queue. The factory is paused.");
    expect(queuedPage).toContain(`href="/work/${String(queued)}/abandon`);
    // The tracker names the stage, and the facts line under the title names the repo.
    expect(queuedPage).not.toContain('<p class="sub">');
    expect(queuedPage).toContain(
      '<div class="facts"><span><span class="k">repo</span>octo/app</span></div>',
    );

    const deferredPage = (await dashboard.get(`/work/${String(deferred)}`)).html;
    expect(steps(deferredPage)[0]).toBe("now hold:Admitted");
    expect(deferredPage).toContain("Deferred");
    expect(deferredPage).toContain("Until a task finishes: wait for room");

    await h.pipeline.abandon(deferred, "not needed");
    const abandonedPage = (await dashboard.get(`/work/${String(deferred)}`)).html;
    expect(abandonedPage).toContain("Not needed.");
    expect(abandonedPage).not.toContain("Until a task finishes");
  });

  it("gives a task with no merge to approve a Send to lead button, as Home does", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 11, title: "Pick an approach" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.tasks.transition(id, "Implementing", "work started");
    h.tasks.transition(id, "Escalated", "needs a decision", {
      escalatedTo: "owner",
      reason: "Two designs fit",
    });
    const back = encodeURIComponent("/work?tab=needs");

    const { html } = await dashboard.get("/work?tab=needs");

    expect(html).not.toContain("approve-merge");
    expect(html).toContain(
      `<a class="btn" href="/work/${String(id)}/lead?back=${back}">Send to lead</a>`,
    );
    expect(html).toMatch(
      new RegExp(
        `<details class="menu"[^>]*>.*href="/work/${String(id)}/abandon\\?back=${back}">Abandon</a>`,
        "s",
      ),
    );
  });

  it("says a waiting factory-filed issue whose project was removed was filed by the factory", async () => {
    dashboard = await startDashboard();
    dashboard.h.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
         VALUES ('octo/gone', 77, 'Split part', 'hephaestus', 'factory', 'communicator', 'awaiting-owner', 'x', 'x')`,
      )
      .run();

    const { html } = await dashboard.get("/work?tab=needs");

    expect(html).toContain("#77 Split part");
    expect(html).toContain("octo/gone &middot; filed by the factory ");
    expect(html).toContain('&middot; project removed, <a href="/projects">add it back</a>');
    expect(html).not.toContain("Opened by hephaestus outside Hephaestus.");
    expect(html).not.toContain("communicator");
  });

  it("lists the tasks that wait for you as Home does, and links Triage for outside issues", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    await externalIssue(dashboard.h);
    const back = "/work?tab=needs";

    const { html } = await dashboard.get(back);

    expect(html).toContain('<div class="ghead">Tasks</div>');
    expect(html).toContain(`<a class="title" href="/work/${String(task)}">`);
    expect(html).toContain(
      `task ${String(task)} &middot; octo/app &middot; Escalation path touched: .github/workflows/ci.yml waits for your approval.`,
    );
    expect(html).toContain(`action="/work/${String(task)}/approve-merge"`);
    expect(html).toContain(`Merge PR #5 at ${SHA.slice(0, 7)}`);
    expect(html).toContain(
      `href="/work/${String(task)}/lead?back=${encodeURIComponent(back)}">Send to lead</a>`,
    );
    expect(html).toContain(
      `href="/work/${String(task)}/abandon?back=${encodeURIComponent(back)}">Abandon</a>`,
    );
    // Outside issues are decided on Triage, so Needs you names them in one line.
    expect(html).toContain(
      '<span class="grow">1 issue waits in Triage.</span><a href="/triage">Triage</a></div>',
    );
    expect(html).not.toContain("#42 Crash on &lt;empty&gt; input");
    expect(html).not.toContain('action="/work/issues/admit"');
    expect(html).toContain(`name="back" value="${back}"`);
    expect(html).not.toContain("Add a cache");
  });

  it("folds rejected issues under the list", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);
    await dashboard.post("/work/issues/reject", { repo: "octo/app", number: "42" });

    const { html } = await dashboard.get("/work?tab=needs");

    expect(html).toContain("<summary>Rejected 1</summary>");
    expect(html).toContain("No task or issue is waiting for you.");
    expect(html).not.toContain('action="/work/issues/admit"');
  });

  it("leaves a closed issue out of what needs you", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);
    const issue = dashboard.h.github.issues.get(42);
    if (issue !== undefined) issue.state = "CLOSED";
    await dashboard.h.intake.poll();

    const { html } = await dashboard.get("/work?tab=needs");

    expect(html).not.toContain("Crash on &lt;empty&gt; input");
    expect(html).toContain("No task or issue is waiting for you.");
  });

  it("lists finished tasks with their outcome, and every task under All", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);
    const done = doneTask(dashboard.h);
    const dropped = dashboard.h.tasks.create({
      repo: "octo/app",
      issueNumber: 30,
      title: "Drop",
    }).id;
    dashboard.h.tasks.transition(dropped, "Abandoned", "the design changed", {
      reason: "the design changed",
    });

    const finished = (await dashboard.get("/work?tab=finished")).html;
    expect(finished).toContain(`href="/work/${String(done)}"`);
    expect(finished).not.toContain("Add a cache");
    expect(main(finished)).toMatch(
      /<div class="grid-head"[^>]*><span>Task<\/span><span>Outcome<\/span><span[^>]*>PR<\/span><span[^>]*>Finished<\/span>/,
    );
    expect(subLines(finished, done).first).toBe(`task ${String(done)} \u00b7 octo/app`);
    expect(subLines(finished, done).second).toMatch(
      new RegExp(`^merged as ${MERGE.slice(0, 7)} \u00b7 `),
    );
    expect(subLines(finished, dropped).first).toBe(`task ${String(dropped)} \u00b7 octo/app`);
    expect(subLines(finished, dropped).second).toMatch(/^the design changed \u00b7 /);
    // A phone has no PR or time column, so the line under the title carries them.
    expect(finished).toMatch(/<span class="show-m-i at-spaces">[^]*?#\d+[^]*?<time /);

    const all = (await dashboard.get("/work?tab=all")).html;
    expect(all).toContain("Under test");
    expect(all).toContain("Add a cache");
  });

  it("shows 25 finished tasks a page, newest first, with Show more past that", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const ids = Array.from({ length: 30 }, (_, n) => {
      const id = h.tasks.create({
        repo: "octo/app",
        issueNumber: 200 + n,
        title: `Old ${String(n)}`,
      }).id;
      h.tasks.transition(id, "Abandoned", "not needed");
      return id;
    });
    // The last one finished last, so it leads.
    const rows = (html: string): string[] =>
      [...main(html).matchAll(/<a class="grid-row" href="\/work\/(\d+)"/g)].map((m) => m[1] ?? "");

    const first = (await dashboard.get("/work?tab=finished")).html;
    expect(rows(first)).toHaveLength(25);
    expect(rows(first)[0]).toBe(String(ids.at(-1)));
    expect(first).toContain(
      '<a class="more-link" href="/work?tab=finished&amp;rows=50">Show 5 more</a>',
    );

    const more = (await dashboard.get("/work?tab=finished&rows=50")).html;
    expect(rows(more)).toHaveLength(30);
    expect(more).not.toContain("Show ");

    const all = (await dashboard.get("/work?tab=all")).html;
    expect(rows(all)).toHaveLength(25);
    expect(all).toContain('href="/work?tab=all&amp;rows=50">Show 5 more</a>');
  });

  it("shows each task's ID on its row, apart from its issue and PR numbers", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.pipeline.setPaused(true);
    // Issue numbers run ahead of task IDs, as they do when not every issue becomes a task.
    const fillers = Array.from({ length: 59 }, (_, n) =>
      h.tasks.create({ repo: "octo/app", issueNumber: 100 + n, title: `Filler ${String(n)}` }),
    );
    for (const filler of fillers) h.tasks.transition(filler.id, "Abandoned", "not needed");
    const update = h.tasks.create({ repo: "octo/app", issueNumber: 176, title: "Update page" }).id;
    expect(update).toBe(60);
    const deferred = h.tasks.create({ repo: "octo/app", issueNumber: 178, title: "Branch" }).id;
    await h.pipeline.defer(deferred, "changes the same page", update);
    const escalated = escalatedTask(h);
    const parked = h.tasks.create({ repo: "octo/app", issueNumber: 190, title: "Parked one" }).id;
    h.tasks.transition(parked, "Escalated", "stuck", { escalatedTo: "owner", reason: "Stuck" });
    h.tasks.transition(parked, "Parked", "the owner parked it");
    const noIssue = h.tasks.create({ repo: "octo/app", issueNumber: null, title: "No issue" }).id;

    const all = main((await dashboard.get("/work?tab=all&rows=100")).html);
    const rows = [...all.matchAll(/<a class="grid-row" href="\/work\/(\d+)">(.*?)<\/a>/gs)];
    expect(rows.length).toBe(h.tasks.list().length);
    for (const [, id, row] of rows) {
      // Exactly one task ID per row, and it is the row's own.
      expect([...(row ?? "").matchAll(/\b[Tt]ask (\d+)\b/g)].map((m) => m[1])).toEqual([id]);
    }
    const row = (id: number): string =>
      rows.find((match) => match[1] === String(id))?.[2] ?? "missing";
    expect(row(update)).toContain('<span class="title">#176 Update page</span>');
    expect(row(update)).toContain(`<span class="subline">task 60${DOT}octo/app`);
    expect(row(deferred)).toContain(`task ${String(deferred)}${DOT}octo/app`);
    expect(row(escalated)).toContain("#7 Fix &lt;the&gt; parser");
    expect(row(escalated)).toContain(`task ${String(escalated)}${DOT}octo/app`);
    expect(row(escalated)).toContain(">#5<");
    expect(row(parked)).toContain(`task ${String(parked)}${DOT}octo/app`);
    expect(row(noIssue)).toContain(`Task ${String(noIssue)} No issue`);

    // A deferral note's "task N" links the task it waits on.
    const queue = main((await dashboard.get("/work?tab=queue")).html);
    expect(queue).toContain('until <a href="/work/60">task 60</a> (#176) is finished');
  });

  it("shows only the project the sidebar picker is set to", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);
    dashboard.h.tasks.create({ repo: "octo/lib", issueNumber: 3, title: "Lib work" });

    const all = (await dashboard.get("/work?tab=queue")).html;
    expect(all).toContain("Lib work");
    expect(all).toContain('Queue<span class="n">1</span>');
    expect(all).toContain('In progress<span class="n">1</span>');
    expect(all).not.toContain('name="stage"');

    const one = await getAs(dashboard, "/work?tab=queue", "octo/app");
    expect(one).not.toContain("Lib work");
    expect(one).toContain('Queue<span class="n">0</span>');
    expect(one).toContain('In progress<span class="n">1</span>');
  });

  it("says when there is no task yet", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/work?tab=all");

    expect(html).toContain("No tasks yet. Request work to file the first one.");
  });

  it("shows the store error and no actions when the store cannot be read", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);
    dashboard.h.db.close();

    const { status, html } = await dashboard.get("/work?tab=needs");

    expect(status).toBe(200);
    expect(html).toContain("Hephaestus could not read its store");
    expect(html).not.toContain('action="/work/issues/admit"');
  });

  it("has no Pipeline page", async () => {
    dashboard = await startDashboard();

    expect((await dashboard.get("/pipeline")).status).toBe(404);
  });
});

describe("Issue actions", () => {
  it("admits an issue, which gives it a task", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);

    const response = await dashboard.post("/work/issues/admit", {
      repo: "octo/app",
      number: "42",
      back: "/work?tab=needs",
    });

    expect(response.headers.get("location")).toBe("/work?tab=needs&notice=admitted");
    const issue = dashboard.h.intake.issues().find((item) => item.number === 42);
    expect(issue?.state).toBe("admitted");
    expect(issue?.taskId).not.toBeNull();
    const { html } = await dashboard.get("/work?tab=needs&notice=admitted");
    expect(html).toContain("It has a task now.");
  });

  it("rejects an issue", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);

    await dashboard.post("/work/issues/reject", { repo: "octo/app", number: "42" });

    expect(dashboard.h.intake.issues().find((item) => item.number === 42)?.state).toBe("rejected");
  });

  it("reports a failed admission without GitHub's error text", async () => {
    dashboard = await startDashboard();
    await externalIssue(dashboard.h);
    dashboard.h.github.issue = () => Promise.reject(new Error("HTTP 502 token=ghp_secret"));

    const response = await dashboard.post("/work/issues/admit", {
      repo: "octo/app",
      number: "42",
      back: "/work",
    });
    const location = response.headers.get("location") ?? "";
    const { html } = await dashboard.get(location);

    expect(location).toBe("/work?notice=admit-failed");
    expect(html).toContain("The issue was not admitted");
    expect(html).not.toContain("ghp_secret");
  });
});

describe("A slow admission", () => {
  /** Holds GitHub's issue read until the test opens it, so the admission stays in flight. */
  function holdIssueRead(h: Harness): { open: () => void; fail: () => void } {
    const read = h.github.issue.bind(h.github);
    let open: () => void = () => undefined;
    let fail: () => void = () => undefined;
    const held = new Promise<void>((resolve, reject) => {
      open = resolve;
      fail = () => {
        reject(new Error("HTTP 502 token=ghp_secret"));
      };
    });
    h.github.issue = (repo, number) => held.then(() => read(repo, number));
    return { open, fail };
  }

  it("answers at once and shows the issue as admitting, with no buttons to press again", async () => {
    dashboard = await startDashboard({ admitWaitMs: 0 });
    await externalIssue(dashboard.h);
    const github = holdIssueRead(dashboard.h);

    const response = await dashboard.post("/work/issues/admit", {
      repo: "octo/app",
      number: "42",
      back: "/work?tab=needs",
    });

    expect(response.headers.get("location")).toBe("/work?tab=needs&notice=admitting");
    // Outside issues show on Triage, which follows the admission.
    const { html } = await dashboard.get("/triage?notice=admitting");
    expect(html).toContain("Admitting the issue");
    expect(html).toContain("Admitting #42");
    expect(html).not.toContain('<button type="submit" class="primary">Admit #42');
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("awaiting-owner");

    github.open();
    await dashboard.admissionsSettled();
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("admitted");
    expect((await dashboard.get("/triage")).html).not.toContain("Admitting #42");
  });

  it("makes one task when Admit is sent twice while it runs", async () => {
    dashboard = await startDashboard({ admitWaitMs: 0 });
    await externalIssue(dashboard.h);
    const github = holdIssueRead(dashboard.h);
    const fields = { repo: "octo/app", number: "42", back: "/work?tab=needs" };

    await dashboard.post("/work/issues/admit", fields);
    const again = await dashboard.post("/work/issues/admit", fields);
    github.open();
    await dashboard.admissionsSettled();

    expect(again.headers.get("location")).toBe("/work?tab=needs&notice=admitting");
    expect(dashboard.h.tasks.list().filter((task) => task.issueNumber === 42)).toHaveLength(1);
  });

  it("shows a failure on the issue and offers Admit again, without GitHub's error text", async () => {
    dashboard = await startDashboard({ admitWaitMs: 0 });
    await externalIssue(dashboard.h);
    const github = holdIssueRead(dashboard.h);

    await dashboard.post("/work/issues/admit", { repo: "octo/app", number: "42", back: "/" });
    github.fail();
    await dashboard.admissionsSettled();
    const { html } = await dashboard.get("/triage");

    expect(html).toContain("Admitting #42 failed");
    expect(html).toContain('action="/triage/admit"');
    expect(html).not.toMatch(/<button type="submit"[^>]*disabled[^>]*>Admit</);
    expect(html).not.toContain("ghp_secret");
  });

  it("refuses at once an issue that no longer waits for the owner", async () => {
    dashboard = await startDashboard({ admitWaitMs: 0 });
    await externalIssue(dashboard.h);
    await dashboard.post("/work/issues/reject", { repo: "octo/app", number: "42" });

    const response = await dashboard.post("/work/issues/admit", {
      repo: "octo/app",
      number: "42",
      back: "/work",
    });

    expect(response.headers.get("location")).toBe("/work?notice=admit-failed");
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("rejected");
  });
});

describe("Request work", () => {
  it("is a form on its own page that does not reload", async () => {
    dashboard = await startDashboard();

    const { status, html } = await dashboard.get("/work/new?back=%2Fwork%3Ftab%3Dneeds");

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Request work</h1>');
    expect(html).toContain('action="/work/issues/file"');
    expect(html).toContain('<option value="octo/app" selected>octo/app</option>');
    expect(html).toContain('name="back" value="/work?tab=needs"');
    expect(html).toContain('<a href="/work?tab=needs">Cancel</a>');
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("preselects the project the sidebar picker is set to", async () => {
    dashboard = await startDashboard();
    const config = dashboard.store.current();
    if (config === undefined) throw new Error("no config");
    const next = dashboard.store.createVersion({
      document: {
        ...config.document,
        projects: {
          "octo/aaa": { policy: { preset: "standard", overrides: {} } },
          ...config.document.projects,
        },
      },
      author: "t",
      message: "second project",
      parentId: config.id,
    });
    dashboard.store.approve(next.id);
    dashboard.store.markDeployed(next.id);

    const html = await getAs(dashboard, "/work/new", "octo/app");

    expect(html).toContain('<option value="octo/app" selected>octo/app</option>');
    expect(html).toContain('<option value="octo/aaa">octo/aaa</option>');
  });

  it("ignores a back address that is not a local path", async () => {
    dashboard = await startDashboard();

    for (const back of ["https://evil.example/", "//evil.example", "/\\evil.example"]) {
      const { html } = await dashboard.get(`/work/new?back=${encodeURIComponent(back)}`);
      expect(html).toContain('name="back" value="/work"');
      expect(html).toContain('<a href="/work">Cancel</a>');
    }
  });

  it("files the request, which is admitted under the cap, and returns where it came from", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "Add a --verbose flag",
      body: "Print each step.",
      back: "/",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/?notice=issue-filed");
    const [issue] = dashboard.h.intake.issues(["admitted"]);
    expect(issue).toMatchObject({
      provenance: "factory",
      filedBy: "owner",
      title: "Add a --verbose flag",
    });
    expect(dashboard.h.tasks.list()).toHaveLength(1);
  });

  it("accepts a long request in any script", async () => {
    dashboard = await startDashboard();
    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "長".repeat(256),
      body: "設".repeat(10_000),
      back: "/work",
    });
    expect(response.headers.get("location")).toBe("/work?notice=issue-filed");
  });

  it("limits the details field to what the form reader takes", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/work/new");

    expect(html).toMatch(/<input type="text" id="title" name="title"[^>]*maxlength="256"/);
    expect(html).toMatch(/<textarea id="body" name="body"[^>]*maxlength="10000"/);
  });

  it("counts a line break in the details as one character, as the browser does", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "Lines",
      body: "x\r\n".repeat(5000),
    });

    expect(response.headers.get("location")).toBe("/work?notice=issue-filed");
  });

  it("shows details that are too long under their field and keeps what was typed", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "Keep the title",
      body: "x".repeat(10_001),
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="body-err" role="alert"');
    expect(html).toContain("The details have 10001 characters. The form takes 10000.");
    expect(html).toContain('value="Keep the title"');
    expect(html).toContain(`${"x".repeat(10_001)}</textarea>`);
    expect(dashboard.h.intake.issues()).toHaveLength(0);
  });

  it("says a request larger than the form reader takes is too large, not that it is empty", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "A title",
      body: "x".repeat(MAX_FORM_BYTES),
      back: "/work?tab=all",
    });
    const html = await response.text();

    expect(response.status).toBe(413);
    expect(html).toContain("The form is too large to read");
    expect(html).not.toContain("Say what to do.");
    expect(dashboard.h.intake.issues()).toHaveLength(0);
  });

  it("shows a missing title under its field and keeps what was typed", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "  ",
      body: "Keep <this>",
      back: "/work?tab=all",
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="title-err" role="alert"');
    expect(html).toContain("Say what to do.");
    expect(html).toContain("Keep &lt;this&gt;</textarea>");
    expect(html).toContain('name="back" value="/work?tab=all"');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(dashboard.h.intake.issues()).toHaveLength(0);
  });

  it("shows a title that is too long under its field", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "x".repeat(257),
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain("GitHub allows 256 characters.");
  });

  it("shows a repo that is not a factory project under the project field", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/other",
      title: "Anything",
      back: "/work",
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="repo-err" role="alert"');
    expect(html).toContain('value="Anything"');
  });

  it("keeps the form when GitHub refuses the issue, without GitHub's error text", async () => {
    dashboard = await startDashboard();
    dashboard.h.github.createIssue = () => Promise.reject(new Error("HTTP 502 token=ghp_secret"));

    const response = await dashboard.post("/work/issues/file", {
      repo: "octo/app",
      title: "Anything",
      back: "/work",
    });
    const html = await response.text();

    expect(response.status).toBe(502);
    expect(html).toContain("The issue was not filed");
    expect(html).toContain('value="Anything"');
    expect(html).not.toContain("ghp_secret");
  });

  it("says where to go when no project can take a request", async () => {
    dashboard = await startDashboard();
    const config = dashboard.store.current();
    if (config === undefined) throw new Error("no config");
    const next = dashboard.store.createVersion({
      document: { ...config.document, projects: {} },
      author: "t",
      message: "no projects",
      parentId: config.id,
    });
    dashboard.store.approve(next.id);
    dashboard.store.markDeployed(next.id);

    const { html } = await dashboard.get("/work/new");

    expect(html).toContain('<a href="/projects">Projects</a>');
    expect(html).not.toContain('action="/work/issues/file"');
  });
});

describe("Task page", () => {
  it("shows a task waiting for you with its reason and actions", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    const id = String(task);

    const { status, html } = await dashboard.get(`/work/${id}`);

    expect(status).toBe(200);
    expect(html).toContain(
      `<a href="/work">Work</a><span aria-hidden="true">/</span><span>Task ${id}</span>`,
    );
    expect(html).toContain("Merge waits for you: escalation path touched");
    expect(html).not.toContain("Waiting for you");
    expect(html).toContain("The PR touches an escalation path: .github/workflows/ci.yml.");
    expect(html).toContain(`action="/work/${id}/approve-merge"`);
    expect(html).toContain(`Merge PR #5 at ${SHA.slice(0, 7)}`);
    expect(html).toContain(`href="/work/${id}/lead?back=%2Fwork%2F${id}">Send to lead</a>`);
    expect(html).toContain(
      `<a class="danger" href="/work/${id}/abandon?back=%2Fwork%2F${id}">Abandon</a>`,
    );
    expect(html).toContain('href="https://github.com/octo/app/pull/5"');
    expect(html).toContain('href="https://github.com/octo/app/issues/7"');
    expect(html).not.toContain("octo/app#7");
    expect(html).toContain('<span class="k">worker</span>w1');
    expect(html).toContain('<ul class="hist">');
    expect(html).toContain("work started");
    expect(html).toContain('content="10;url=/work/');
    // The gate escalates a merge only once the head's checks pass, so the task sits on Merging.
    expect(steps(html)).toEqual([
      "past:Admitted",
      "past:Queued",
      "past:Implementing",
      "past:Reviewing",
      "past:Testing",
      "now hold:Merging",
      ":Verifying",
      ":Done",
    ]);
  });

  it("keeps the branch in Details and the brief open while the task runs", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    dashboard.h.tasks.update(task, { brief: "Goal: add a <cache>.", branch: "factory/x-task-1" });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).not.toContain("<summary>More details</summary>");
    expect(html).toContain('<dd class="br" title="factory/x-task-1">factory/x-task-1</dd>');
    expect(html).toContain('<dt>Config</dt><dd><a href="/settings/versions/1">v1</a></dd>');
    expect(html).toContain("Codex");
    expect(html).toContain("<h2>The lead&#39;s brief</h2>");
    expect(html).toContain("Goal: add a &lt;cache&gt;.");
    expect(html).not.toContain("Review rounds");
  });

  it("lists the task's threads, and offers Abandon in a menu", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);

    const { html } = await dashboard.get(`/work/${id}`);

    expect(html).toContain('<a class="row" href="/threads/w1/t-impl">');
    expect(html).toContain("w1, Codex, gpt-5.5");
    expect(html).toContain("Running");
    expect(html).not.toContain("/approve-merge");
    expect(html).toContain('<span class="cacts"><details class="menu"');
    expect(html).toContain(
      `<a class="danger" href="/work/${id}/abandon?back=%2Fwork%2F${id}">Abandon</a>`,
    );
    expect(html).not.toContain("First attempt");
    expect(html).not.toContain('class="track-note"');
    expect(html).not.toContain(">Proof<");
    expect(html).not.toContain(">Attempts<");
    expect(steps(html)).toEqual([
      "past:Admitted",
      "past:Queued",
      "now:Implementing",
      ":Reviewing",
      ":Testing",
      ":Merging",
      ":Verifying",
      ":Done",
    ]);
  });

  it("keeps the same gap under the tracker at every stage", async () => {
    dashboard = await startDashboard();
    const pages = [runningTask(dashboard.h), doneTask(dashboard.h), escalatedTask(dashboard.h)];

    for (const task of pages) {
      const { html } = await dashboard.get(`/work/${String(task)}`);
      // The tracker and the one-line form a narrow page shows instead sit in one block.
      expect(html).toMatch(
        /<div class="tracker"><ol class="track"[^>]*>.*?<\/ol><div class="track-m">.*?<\/div><\/div>/s,
      );
    }
    expect(STYLESHEET).toContain(".tracker { margin-bottom: 24px; }");
    expect(STYLESHEET).toContain("ol.track { list-style: none; margin: 0;");
  });

  it("shows Testing until the gate's wait says the head's checks passed, then Merging", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h, "checks are running");

    const testing = (await dashboard.get(`/work/${String(task)}`)).html;
    expect(steps(testing).slice(4, 6)).toEqual(["now hold:Testing", ":Merging"]);

    dashboard.h.tasks.update(task, { waiting: "letting every check register on the head commit" });
    const merging = (await dashboard.get(`/work/${String(task)}`)).html;
    expect(steps(merging).slice(4, 6)).toEqual(["past:Testing", "now hold:Merging"]);
  });

  it("marks how often a task was sent back, and lists the attempts from its history", async () => {
    dashboard = await startDashboard();
    const task = sentBackTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain('<span class="link loop" title="Sent back to Implementing 2 times">');
    expect(html).toContain('2x<span class="sr-only"> sent back</span>');
    expect(html).not.toContain('class="track-note"');
    expect(html).not.toContain("Sent back to Implementing 2 times.");
    expect(html).not.toContain("goes to the lead");
    expect(html).toContain('<span class="k">sent back</span>2 of 2 allowed');
    // The rounds that ended in a send-back sit under Proof, the review they came from.
    const proof = /<h2>Proof<\/h2>.*?<\/section>/s.exec(html)?.[0] ?? "";
    expect(proof).toContain("Round 1");
    expect(proof).toContain("the reviewer asked for changes");
    expect(proof).toContain("Changes requested");
    expect(proof).toContain("Round 2");
    expect(proof).toContain(MERGE_CONFLICT_DETAIL);
    expect(proof).toContain("Merge conflict");
    expect(proof).not.toContain("Round 3");
    expect(html).not.toContain(">Attempts<");
    expect(html).toContain('<span class="what t-bad">Sent back</span>');
    expect(steps(html)[3]).toBe("now:Reviewing");
  });

  it("lists each review round under Proof with its head and verdict, through the round that ran out", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const SHA3 = "3333333333333333333333333333333333333333";
    const at = (minutes: number): void => {
      h.setClock(NOW - (60 - minutes) * 60_000);
    };
    at(0);
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 13, title: "Ran out" }).id;
    const changes = (headSha: string): void => {
      h.tasks.recordReview({
        taskId: id,
        headSha,
        reviewer: "codex",
        author: "claude",
        verdict: "changes",
        threadId: "t-rev",
        advisory: "",
      });
    };
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.tasks.transition(id, "Implementing", "work started", {
      workerEnv: "w1",
      policy: PRESETS.standard,
    });
    at(5);
    h.tasks.transition(id, "Reviewing", "PR #9 at 1111111", { prNumber: 9, headSha: SHA });
    at(10);
    changes(SHA);
    h.tasks.transition(id, "Implementing", CHANGES_REQUESTED_DETAIL, { rounds: 1 });
    at(15);
    h.tasks.transition(id, "Reviewing", "PR #9 at 2222222", { headSha: SHA2 });
    at(20);
    changes(SHA2);
    h.tasks.transition(id, "Implementing", CHANGES_REQUESTED_DETAIL, { rounds: 2 });
    at(25);
    h.tasks.transition(id, "Reviewing", "PR #9 at 3333333", { headSha: SHA3 });
    at(30);
    changes(SHA3);
    h.tasks.transition(
      id,
      "Escalated",
      `to the lead: ${ROUNDS_RAN_OUT} 2 rounds: the TTL is read from the old key`,
      { escalatedTo: "lead" },
    );
    h.setClock(NOW);

    const { html } = await dashboard.get(`/work/${String(id)}`);

    const proof = /<h2>Proof<\/h2>.*?<\/section>/s.exec(html)?.[0] ?? "";
    const rounds = [
      ...proof.matchAll(/<span class="title">(Round \d)<\/span>.*?<code title="(\w+)">/gs),
    ].map((match) => `${match[1] ?? ""} ${(match[2] ?? "").slice(0, 7)}`);
    expect(rounds).toEqual(["Round 3 3333333", "Round 2 2222222", "Round 1 1111111"]);
    expect(proof.match(/Changes requested/g)).toHaveLength(3);
    expect(proof).not.toContain("Attempt");
  });

  it("counts attempts only since the lead restarted the work", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = sentBackTask(h);
    h.tasks.transition(task, "Escalated", "to the lead: stuck", { escalatedTo: "lead" });
    h.tasks.transition(task, "Implementing", "the lead restarted the work", { rounds: 0 });
    h.tasks.transition(task, "Reviewing", "PR #9 at 2222222");
    h.tasks.transition(task, "Implementing", "the reviewer asked for changes", { rounds: 1 });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    const proof = /<h2>Proof<\/h2>.*?<\/section>/s.exec(html)?.[0] ?? "";
    expect(proof).toContain("Round 1");
    expect(proof).not.toContain("Round 2");
    expect(proof).not.toContain("Merge conflict");
  });

  it("names the instance that reviewed, even when it is the author's own provider", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = doneTask(h);
    h.tasks.update(task, { implementer: "claude" });
    h.events.recordThread({
      environmentId: "w1",
      threadId: "t-rev",
      title: "Review task",
      providerInstanceId: "hephaestus-claude",
      model: "claude-opus-5-5",
      configVersion: 1,
      taskId: String(task),
      kind: "review",
    });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    const proof = /<h2>Proof<\/h2>.*?<\/section>/s.exec(html)?.[0] ?? "";
    expect(proof).toContain("Claude reviews what Claude wrote.");
    expect(proof).not.toContain("other provider");
    expect(proof).toContain("Approved");
  });

  it("shows the review findings that did not block and the PR's found, not fixed items", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h);
    dashboard.h.tasks.recordReview({
      taskId: task,
      headSha: SHA2,
      reviewer: "codex",
      author: "claude",
      verdict: "approve",
      threadId: "t-rev",
      advisory: "1. src/app.ts:9 <the comment> restates the code",
    });
    dashboard.h.tasks.recordNotFixed(task, SHA2, [
      "src/old.ts:4 leaks a timer",
      "docs/a.md is stale",
    ]);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    const open = /<h2>Findings left open.*?<\/section>/s.exec(html)?.[0] ?? "";
    expect(open).toContain('<span class="n">3</span>');
    expect(open).toContain("1. src/app.ts:9 &lt;the comment&gt; restates the code");
    expect(open).toContain(`from the review of ${SHA2.slice(0, 7)}`);
    expect(open).toContain("src/old.ts:4 leaks a timer");
    expect(open).toContain("docs/a.md is stale");
    expect(open).toContain(`Found, not fixed, in the PR body at ${SHA2.slice(0, 7)}`);
    expect(open.match(/<li class="row">/g)).toHaveLength(3);
  });

  it("shows no findings left open for a task whose reviews gave none", async () => {
    dashboard = await startDashboard();
    const task = doneTask(dashboard.h);
    // An earlier head listed a defect, and the PR body at the latest head lists none.
    dashboard.h.db
      .prepare("INSERT INTO not_fixed (task_id, head_sha, items, at) VALUES (?, ?, ?, ?)")
      .run(task, SHA, JSON.stringify(["src/old.ts:4 leaks a timer"]), "2026-11-25T11:00:00.000Z");
    dashboard.h.tasks.recordNotFixed(task, SHA2, []);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).not.toContain("Findings left open");
  });

  it("shows a done task with every step checked and the proof Hephaestus stores", async () => {
    dashboard = await startDashboard();
    const task = doneTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html)).toEqual([
      "past:Admitted",
      "past:Queued",
      "past:Implementing",
      "past:Reviewing",
      "past:Testing",
      "past:Merging",
      "past:Verifying",
      "done:Done",
    ]);
    expect(html.match(/Complete: /g)).toHaveLength(8);
    expect(html).not.toContain('aria-current="step"');
    expect(html).toContain(`merged as <code title="${MERGE}">${MERGE.slice(0, 7)}</code>`);
    expect(html).not.toContain("sent back");
    expect(html).toContain(">Proof<");
    expect(html).toContain('<span class="title">Review</span>');
    expect(html).toContain("Approved");
    expect(html).toContain("Checks after the merge");
    expect(html).toContain("unit, lint");
    expect(html).toContain("Passed");
    expect(html).not.toContain(`action="/work/${String(task)}/`);
    expect(html).not.toContain("/abandon");
    expect(html).not.toContain("Evidence");
  });

  it("leaves Reviewing out of a done task that merged with no review", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = h.tasks.create({ repo: "octo/app", issueNumber: 13, title: "No review" }).id;
    h.tasks.transition(task, "Queued", "the lead queued the work");
    h.tasks.transition(task, "Implementing", "work started", {
      workerEnv: "w1",
      policy: NO_REVIEW,
    });
    h.tasks.transition(task, "Merging", `PR #6 at ${SHA2}; the policy needs no review`, {
      prNumber: 6,
      headSha: SHA2,
    });
    h.tasks.transition(task, "Validating", `merged PR #6 as ${MERGE}`, { mergeSha: MERGE });
    h.tasks.transition(task, "Done", `checks passed on ${MERGE}`);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html)).toEqual([
      "past:Admitted",
      "past:Queued",
      "past:Implementing",
      "past:Testing",
      "past:Merging",
      "past:Verifying",
      "done:Done",
    ]);
    expect(html.match(/Complete: /g)).toHaveLength(7);
  });

  it("leaves Reviewing out of a done task with no recorded policy that never reviewed", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = h.tasks.create({ repo: "octo/app", issueNumber: 14, title: "Older task" }).id;
    h.tasks.transition(task, "Queued", "the lead queued the work");
    h.tasks.transition(task, "Implementing", "work started", { workerEnv: "w1" });
    h.tasks.transition(task, "Merging", `PR #6 at ${SHA2}`, { prNumber: 6, headSha: SHA2 });
    h.tasks.transition(task, "Done", `merged PR #6 as ${MERGE}`, { mergeSha: MERGE });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html)).not.toContain("past:Reviewing");
    expect(steps(html).map((step) => step.split(":")[1])).not.toContain("Reviewing");
  });

  it("shows Reviewing as upcoming for a task in progress whose policy reviews", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    dashboard.h.tasks.update(task, { policy: PRESETS.standard });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html).slice(2, 4)).toEqual(["now:Implementing", ":Reviewing"]);
  });

  it("leaves Reviewing out of a task in progress whose policy merges with no review", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    dashboard.h.tasks.update(task, { policy: NO_REVIEW });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html).slice(2, 4)).toEqual(["now:Implementing", ":Testing"]);
  });

  it("marks a send-back on the step after Implementing when there is no review", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = h.tasks.create({ repo: "octo/app", issueNumber: 15, title: "Conflict" }).id;
    h.tasks.transition(task, "Queued", "the lead queued the work");
    h.tasks.transition(task, "Implementing", "work started", {
      workerEnv: "w1",
      policy: NO_REVIEW,
    });
    h.tasks.transition(task, "Merging", `PR #6 at ${SHA2}`, { prNumber: 6, headSha: SHA2 });
    h.tasks.transition(task, "Implementing", MERGE_CONFLICT_DETAIL, { rounds: 1 });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toMatch(
      /<li class=""><span class="link loop" title="Sent back to Implementing 1 time">(?:(?!<li ).)*<span class="name">Testing<\/span>/s,
    );
  });

  it("says a merge made outside Hephaestus was not checked", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h);
    dashboard.h.tasks.transition(task, "Done", "merged outside Hephaestus", {
      foreignMerge: true,
      mergeSha: MERGE,
    });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain(
      `Merged outside Hephaestus as <code title="${MERGE}">${MERGE.slice(0, 7)}</code>.`,
    );
    expect(html).not.toContain("Passed");
    expect(steps(html).at(-1)).toBe("done:Done");
  });

  it("keeps a task that reverts a failed merge at Verifying, with the checks marked failed", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h);
    dashboard.h.tasks.transition(task, "Validating", `merged PR #6 as ${MERGE}`, {
      mergeSha: MERGE,
    });
    dashboard.h.tasks.transition(task, "Reverting", "checks failed; opened revert PR #7", {
      revertPr: 7,
      reverting: true,
    });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(steps(html).slice(5)).toEqual(["past:Merging", "now hold:Verifying", ":Done"]);
    expect(html).toContain("Failed");
    expect(html).toContain('href="https://github.com/octo/app/pull/7"');
  });

  it("says the checks after the merge have not started before the merge", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h);

    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe(
      "Not started",
    );
  });

  it("says the checks after the merge are running, then passed", async () => {
    dashboard = await startDashboard();
    const task = validatingTask(dashboard.h);

    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("Running");

    dashboard.h.tasks.transition(task, "Done", `checks passed on ${MERGE}`);
    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("Passed");
  });

  it("says no checks ran after the merge when the merge commit had none", async () => {
    dashboard = await startDashboard();
    const task = validatingTask(dashboard.h);
    dashboard.h.tasks.transition(task, "Done", `no checks ran on ${MERGE}`);

    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("None ran");
  });

  it("says the checks after the merge failed when the merge is being reverted", async () => {
    dashboard = await startDashboard();
    const task = validatingTask(dashboard.h);
    dashboard.h.tasks.transition(
      task,
      "Reverting",
      `checks failed on ${MERGE} (check:unit); opened revert PR #7`,
      { revertPr: 7, reverting: true },
    );

    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("Failed");
  });

  it("says the checks after the merge failed when the policy does not revert", async () => {
    dashboard = await startDashboard();
    const task = validatingTask(dashboard.h);
    const reason = `checks failed on the merge commit ${MERGE}: check:unit`;
    dashboard.h.tasks.transition(task, "Escalated", `to the owner: ${reason}`, {
      escalatedTo: "owner",
      reason,
    });

    const owner = (await dashboard.get(`/work/${String(task)}`)).html;
    expect(checksAfterMerge(owner)).toBe("Failed");

    // The lead's note replaces the reason; the failure is still on record.
    dashboard.h.github.prs.set(6, pr(6, SHA2));
    await dashboard.h.pipeline.sendToLead(task, "Fix forward");
    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("Failed");
  });

  it("says the checks passed after a revert and a second merge that passed", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = validatingTask(h);
    h.tasks.transition(task, "Reverting", `checks failed on ${MERGE} (check:unit)`, {
      revertPr: 7,
      reverting: true,
    });
    // What the pipeline records once the revert PR merged; the revert PR stays on the task.
    h.tasks.transition(task, "Implementing", "revert PR #7 merged; working on the issue again", {
      prNumber: null,
      headSha: null,
      mergeSha: null,
      reverting: false,
      rounds: 0,
    });
    h.tasks.transition(task, "Reviewing", "PR #8 at 1111111", { prNumber: 8, headSha: SHA });
    h.tasks.transition(task, "Merging", `approved at ${SHA}`);
    h.tasks.transition(task, "Validating", `merged PR #8 as ${MERGE2}`, { mergeSha: MERGE2 });

    expect(h.tasks.get(task).revertPr).toBe(7);
    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe("Running");

    h.tasks.transition(task, "Done", `checks passed on ${MERGE2}`);
    const { html } = await dashboard.get(`/work/${String(task)}`);
    expect(steps(html).at(-1)).toBe("done:Done");
    expect(checksAfterMerge(html)).toBe("Passed");
  });

  it("says the checks after a merge made outside Hephaestus were not checked", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h);
    dashboard.h.tasks.transition(task, "Done", "merged outside Hephaestus", {
      foreignMerge: true,
      mergeSha: MERGE,
    });

    expect(checksAfterMerge((await dashboard.get(`/work/${String(task)}`)).html)).toBe(
      "Not checked",
    );
  });

  it("keeps an abandoned task at Merging when it was abandoned there", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h, MERGE_STEP_REASONS.settling);
    await dashboard.h.pipeline.abandon(task, "The owner abandoned it: superseded");

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain('<div class="track-m">Stopped at <b>Merging</b></div>');
    expect(steps(html).slice(4, 6)).toEqual(["past:Testing", "now stop:Merging"]);
  });

  it("keeps an abandoned task at Testing when its checks had not passed", async () => {
    dashboard = await startDashboard();
    const task = mergingTask(dashboard.h, "checks are running");
    await dashboard.h.pipeline.abandon(task, "The owner abandoned it: superseded");

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain('<div class="track-m">Stopped at <b>Testing</b></div>');
    expect(steps(html).slice(4, 6)).toEqual(["now stop:Testing", ":Merging"]);
  });

  it("keeps a task that escalated past its checks at Merging, with the lead and abandoned", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = mergingTask(h);
    const reason = `${MERGE_STEP_REASONS.refused} PR #6: a ruleset blocks it`;
    h.tasks.transition(task, "Escalated", `to the owner: ${reason}`, {
      escalatedTo: "owner",
      reason,
    });
    expect(steps((await dashboard.get(`/work/${String(task)}`)).html).slice(4, 6)).toEqual([
      "past:Testing",
      "now hold:Merging",
    ]);

    h.github.prs.set(6, pr(6, SHA2));
    await h.pipeline.sendToLead(task, "Ask the admin");
    expect(steps((await dashboard.get(`/work/${String(task)}`)).html).slice(4, 6)).toEqual([
      "past:Testing",
      "now hold:Merging",
    ]);

    await h.pipeline.abandon(task, "The owner abandoned it: blocked for good");
    const { html } = await dashboard.get(`/work/${String(task)}`);
    expect(html).toContain('<div class="track-m">Stopped at <b>Merging</b></div>');
  });

  it("names a move to another model after a usage limit in the task's history", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = mergingTask(h);
    h.tasks.event(
      task,
      "limit:switched",
      "t1: from claude-opus-5-5 on hephaestus-claude to gpt-6.2-sol on hephaestus-codex",
    );

    const html = main((await dashboard.get(`/work/${String(task)}`)).html);
    expect(html).toContain(
      '<span class="what">Thread moved to another model after the usage limit</span>',
    );
    expect(html).toContain("from claude-opus-5-5 on hephaestus-claude to gpt-6.2-sol");
  });

  it("says what an escalated task waits on, the same way in its callout and history", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const task = mergingTask(h);
    h.tasks.transition(task, "Escalated", "to the lead: no PR to merge", {
      escalatedTo: "lead",
      reason: "no PR to merge",
    });

    const replanning = main((await dashboard.get(`/work/${String(task)}`)).html);
    expect(replanning).toContain("<span>Replanning</span></div>");
    expect(replanning).toContain('<span class="what">Replanning</span>');
    expect(replanning).not.toContain("With the lead");
    expect(replanning).not.toContain("Moved to Escalated");
    expect(replanning).not.toContain("to the lead: no PR");

    await h.pipeline.escalateToOwner(task, "pick a <fix>");
    const owner = main((await dashboard.get(`/work/${String(task)}`)).html);
    expect(owner).toContain("<span>The lead has a question</span></div>");
    expect(owner).toContain("Pick a &lt;fix&gt;.");
    expect(owner).toContain('<span class="what t-you">Needs you</span>');
    expect(owner).not.toContain("Escalated to you");
    expect(owner).not.toContain("Waiting for you");
  });

  it("names a worker by its label, on the task and on its thread", async () => {
    dashboard = await startDashboard({ workers: [worker()] });
    const task = runningTask(dashboard.h);

    const page = (await dashboard.get(`/work/${String(task)}`)).html;
    expect(page).toContain("worker one, Codex, gpt-5.5");
    expect(page).toContain('<span class="k">worker</span>worker one');
    expect(page).not.toContain("w1, Codex");

    const thread = (await dashboard.get("/threads/w1/t-impl")).html;
    expect(thread).toContain("worker one, Codex, gpt-5.5");
    expect(thread).not.toContain("w1, Codex");
  });

  it("shows commit SHAs in the history in their short form, with the full value as a title", async () => {
    dashboard = await startDashboard();
    const task = doneTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain(`merged PR #6 as <code title="${MERGE}">${MERGE.slice(0, 7)}</code>`);
    expect(html).toContain(`approved at <code title="${SHA2}">${SHA2.slice(0, 7)}</code>`);
    expect(html).toContain(`checks passed on <code title="${MERGE}">${MERGE.slice(0, 7)}</code>`);
    for (const full of [MERGE, SHA2]) {
      expect(html.replaceAll(`title="${full}"`, "")).not.toContain(full);
    }
  });

  it("shows where an abandoned task stopped, and offers only to request it again", async () => {
    dashboard = await startDashboard();
    const task = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "Old" }).id;
    dashboard.h.tasks.transition(task, "Queued", "the lead queued the work");
    dashboard.h.tasks.transition(task, "Implementing", "work started");
    dashboard.h.tasks.transition(task, "Abandoned", "not needed", { reason: "not needed" });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).not.toContain(`action="/work/${String(task)}/`);
    expect(html).not.toContain("/abandon");
    expect(html).toContain('<div class="track-m">Stopped at <b>Implementing</b></div>');
    expect(html).toContain("<span>Abandoned</span></div><p>Not needed.</p>");
    expect(html).toContain("None: the task stopped before a merge.");
    expect(html).toContain(">Request it again</a>");
    expect(steps(html).slice(0, 4)).toEqual([
      "past:Admitted",
      "past:Queued",
      "now stop:Implementing",
      ":Reviewing",
    ]);
  });

  it("says why a task waits", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    dashboard.h.tasks.update(task, { waiting: "The factory is paused." });

    const { html } = await dashboard.get(`/work/${String(task)}`);

    expect(html).toContain('<div class="box info">');
    expect(html).toContain("The factory is paused.");
    expect(steps(html)[2]).toBe("now hold:Implementing");
  });

  it("answers 404 for a task that does not exist", async () => {
    dashboard = await startDashboard();

    const { status, html } = await dashboard.get("/work/999");

    expect(status).toBe(404);
    expect(html).toContain("No such task");
  });

  it("shows the store error when the store cannot be read", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    dashboard.h.db.close();

    const { status, html } = await dashboard.get(`/work/${String(task)}`);

    expect(status).toBe(503);
    expect(html).toContain("Hephaestus could not read its store");
  });
});

describe("Testing or Merging", () => {
  const base = {
    policy: PRESETS.standard,
    failedChecks: [],
    files: [],
    approvedAtHead: true,
    ownerApprovedAtHead: false,
  };
  const reason = (decision: ReturnType<typeof decideMerge>): string | null =>
    decision.action === "merge" ? null : decision.reason;

  it("reads the gate's reasons that come before the checks pass as Testing", () => {
    expect(checksPassedAtGate(null)).toBe(false);
    expect(checksPassedAtGate(reason(decideMerge({ ...base, checks: "pending" })))).toBe(false);
    expect(checksPassedAtGate(reason(decideMerge({ ...base, checks: "none" })))).toBe(false);
    expect(
      checksPassedAtGate(
        reason(
          decideMerge({
            ...base,
            policy: { ...PRESETS.standard, requiredChecks: ["unit"] },
            checks: "success",
          }),
        ),
      ),
    ).toBe(false);
    expect(
      checksPassedAtGate(
        reason(decideMerge({ ...base, checks: "failure", failedChecks: ["unit"] })),
      ),
    ).toBe(false);
  });

  it("reads the gate's reasons that come after the checks pass as Merging", () => {
    const passed = { ...base, checks: "success" as const };
    const decisions = [
      decideMerge({
        ...passed,
        policy: { ...PRESETS.standard, requireReview: true },
        approvedAtHead: false,
      }),
      decideMerge({ ...passed, filesComplete: false }),
      decideMerge({
        ...passed,
        policy: { ...PRESETS.standard, escalationPaths: [".github/**"] },
        files: [".github/workflows/ci.yml"],
      }),
      decideMerge({ ...passed, policy: { ...PRESETS.standard, ownerApprovesEveryMerge: true } }),
    ];
    for (const decision of decisions) {
      expect(decision.action).toBe("escalate");
      expect(checksPassedAtGate(reason(decision))).toBe(true);
    }
    expect(checksPassedAtGate("letting every check register on the head commit")).toBe(true);
  });

  it("recognises every reason the gate gives once the checks no longer hold the merge back", () => {
    const flags = [false, true];
    const seen = new Set<string>();
    for (const checks of ["success", "none"] as const) {
      for (const requireReview of flags) {
        for (const approvedAtHead of flags) {
          for (const filesComplete of flags) {
            for (const touches of flags) {
              for (const ownerApprovesEveryMerge of flags) {
                for (const autoMerge of flags) {
                  const decision = decideMerge({
                    ...base,
                    policy: {
                      ...PRESETS.standard,
                      allowNoChecks: true,
                      requiredChecks: [],
                      escalationPaths: [".github/**"],
                      requireReview,
                      ownerApprovesEveryMerge,
                      autoMerge,
                    },
                    checks,
                    approvedAtHead,
                    filesComplete,
                    files: touches ? [".github/workflows/ci.yml"] : [],
                  });
                  if (decision.action === "merge") continue;
                  seen.add(decision.reason);
                  expect(checksPassedAtGate(decision.reason), decision.reason).toBe(true);
                }
              }
            }
          }
        }
      }
    }
    // Every branch of the gate after its checks: review, file list, paths, and the two policy holds.
    expect(seen.size).toBe(5);
  });

  it("recognises what the merge step records after the gate lets a merge through", () => {
    for (const reason of Object.values(MERGE_STEP_REASONS)) {
      expect(checksPassedAtGate(`${reason} PR #6: detail`), reason).toBe(true);
    }
  });
});

describe("Send to lead", () => {
  it("is a form on its own page that does not reload", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    const id = String(task);

    const { status, html } = await dashboard.get(`/work/${id}/lead?back=%2F`);

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Send to lead</h1>');
    expect(html).toContain("#7 Fix &lt;the&gt; parser");
    expect(html).toContain(`action="/work/${id}/send-to-lead"`);
    expect(html).toContain('name="back" value="/"');
    expect(html).toContain(`name="version" value="${String(dashboard.h.tasks.get(task).version)}"`);
    expect(html).toContain('<textarea id="note" name="note"');
    expect(html).toContain('<a href="/">Cancel</a>');
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("returns to the task page by default, and ignores a back address that is not local", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    const id = String(task);

    const { html } = await dashboard.get(`/work/${id}/lead?back=https%3A%2F%2Fevil.example`);

    expect(html).toContain(`name="back" value="/work/${id}"`);
  });

  it("shows an empty note under its field", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/send-to-lead`, {
      note: " ",
      version: String(dashboard.h.tasks.get(task).version),
      back: "/",
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="note-err" role="alert"');
    expect(html).toContain('name="back" value="/"');
    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("owner");
  });

  it("sends the task to the lead with the note and returns where it came from", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/send-to-lead`, {
      note: "Split the workflow change out",
      version: String(dashboard.h.tasks.get(task).version),
      back: "/work?tab=needs",
    });

    expect(response.headers.get("location")).toBe("/work?tab=needs&notice=sent-to-lead");
    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("lead");
    const { html } = await dashboard.get("/work?tab=needs&notice=sent-to-lead");
    expect(html).toContain("The lead picks the task up with your note.");
  });

  it("takes a note as long as its field allows, in any script", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);

    const response = await dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "長".repeat(2000),
      version: String(dashboard.h.tasks.get(task).version),
      back: "/",
    });

    expect(response.headers.get("location")).toBe("/?notice=sent-to-lead");
    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("lead");
  });

  it("says a note far over its limit is too long, not that it is empty", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);

    const response = await dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "x".repeat(100_000),
      version: String(dashboard.h.tasks.get(task).version),
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain("The note is too long. It takes 2000 characters.");
    expect(html).not.toContain("Write a note for the lead.");
    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("owner");
  });

  it("says when the task is no longer waiting for you", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);

    const { status, html } = await dashboard.get(`/work/${String(task)}/lead`);

    expect(status).toBe(200);
    expect(html).toContain("This task is not waiting for you");
    expect(html).not.toContain("<textarea");
  });

  it("answers 404 for a task that does not exist", async () => {
    dashboard = await startDashboard();

    expect((await dashboard.get("/work/999/lead")).status).toBe(404);
    expect((await dashboard.get("/work/999/abandon")).status).toBe(404);
  });
});

describe("A slow send to lead", () => {
  /** An escalated task with a Hermes task, so the send goes through the board. */
  function boardTask(h: Harness): number {
    const task = escalatedTask(h);
    h.tasks.update(task, { hermesTaskId: "h-7" });
    return task;
  }

  /** Holds the board's hand-back until the test opens it, as a busy lead holds the board. */
  function holdHandBack(h: Harness): { open: () => void; fail: () => void; calls: () => number } {
    const handBack = h.hermesBoard.handBack.bind(h.hermesBoard);
    let calls = 0;
    let open: () => void = () => undefined;
    let fail: () => void = () => undefined;
    const held = new Promise<void>((resolve, reject) => {
      open = resolve;
      fail = () => {
        reject(new Error("hermes kanban comment failed: database is locked token=sk-secret"));
      };
    });
    h.hermesBoard.handBack = (id, note) => {
      calls += 1;
      return held.then(() => handBack(id, note));
    };
    return { open, fail, calls: () => calls };
  }

  function send(dashboard: Dashboard, task: number, back: string): Promise<Response> {
    return dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "Split the workflow change out",
      version: String(dashboard.h.tasks.get(task).version),
      back,
    });
  }

  it("answers within a second and shows the task as sending, with no buttons to press again", async () => {
    dashboard = await startDashboard(setUp());
    const task = boardTask(dashboard.h);
    const board = holdHandBack(dashboard.h);

    const started = Date.now();
    const response = await send(dashboard, task, "/");
    expect(Date.now() - started).toBeLessThan(1000);

    expect(response.headers.get("location")).toBe("/?notice=sending-to-lead");
    const home = (await dashboard.get("/?notice=sending-to-lead")).html;
    expect(home).toContain("Sending the task to the lead");
    expect(home).toContain("Sending to lead");
    expect(home).not.toContain(`href="/work/${String(task)}/lead?`);
    expect(home).not.toContain('action="/work/' + String(task) + '/approve-merge"');
    expect(home).toContain('data-live-seconds="2"');
    const page = (await dashboard.get(`/work/${String(task)}`)).html;
    expect(page).toContain("Sending to lead");
    expect(page).not.toContain(`href="/work/${String(task)}/lead?`);
    expect(page).toContain('data-live-seconds="2"');
    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("owner");

    board.open();
    await dashboard.handoffsSettled();
    expect(dashboard.h.tasks.get(task)).toMatchObject({
      escalatedTo: "lead",
      reason: "Split the workflow change out",
    });
    expect(dashboard.h.board).toContain(
      "h-7 hand back: Escalated to the lead: Split the workflow change out",
    );
    expect((await dashboard.get(`/work/${String(task)}`)).html).not.toContain("Sending to lead");
  });

  it("sends the note once when Send to lead is pressed twice while it runs", async () => {
    dashboard = await startDashboard({ ...setUp(), sendWaitMs: 0 });
    const task = boardTask(dashboard.h);
    const board = holdHandBack(dashboard.h);

    await send(dashboard, task, "/work?tab=needs");
    const again = await send(dashboard, task, "/work?tab=needs");
    board.open();
    await dashboard.handoffsSettled();

    expect(again.headers.get("location")).toBe("/work?tab=needs&notice=sending-to-lead");
    expect(board.calls()).toBe(1);
    expect(dashboard.h.board.filter((line) => line.includes("hand back"))).toHaveLength(1);
    expect(dashboard.h.tasks.events(task).filter((e) => e.kind === "escalated:lead")).toHaveLength(
      1,
    );
  });

  it("shows a failure on the task and offers Send to lead again, without the board's error text", async () => {
    dashboard = await startDashboard({ ...setUp(), sendWaitMs: 0 });
    const task = boardTask(dashboard.h);
    const board = holdHandBack(dashboard.h);

    await send(dashboard, task, "/");
    board.fail();
    await dashboard.handoffsSettled();

    expect(dashboard.h.tasks.get(task).escalatedTo).toBe("owner");
    for (const path of ["/", "/work?tab=needs", `/work/${String(task)}`]) {
      const { html } = await dashboard.get(path);
      expect(html, path).toContain("Sending to the lead failed");
      expect(html, path).toContain(`href="/work/${String(task)}/lead?`);
      expect(html, path).not.toContain("sk-secret");
      expect(html, path).not.toContain("database is locked");
    }
  });

  it("says at once when a quick send fails", async () => {
    dashboard = await startDashboard();
    const task = boardTask(dashboard.h);
    dashboard.h.hermes.handBackFails = true;

    const response = await send(dashboard, task, "/");

    expect(response.headers.get("location")).toBe("/?notice=send-failed");
    // The notice said it; the row needs no second word.
    expect((await dashboard.get("/")).html).not.toContain("Sending to the lead failed");
  });

  it("refuses at once a form from before the task changed, while another step holds the task", async () => {
    dashboard = await startDashboard({ ...setUp(), sendWaitMs: 0 });
    const task = boardTask(dashboard.h);
    const board = holdHandBack(dashboard.h);
    const stale = String(dashboard.h.tasks.get(task).version);
    await send(dashboard, task, "/");
    dashboard.h.tasks.update(task, { reason: "A newer question" });

    const response = await dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "Old answer",
      version: stale,
      back: "/",
    });
    expect(response.headers.get("location")).toBe("/?notice=send-failed");
    board.open();
    await dashboard.handoffsSettled();
  });
});

describe("Abandon", () => {
  it("is a form on its own page that does not reload", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);

    const { status, html } = await dashboard.get(`/work/${id}/abandon?back=%2Fwork`);

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Abandon task</h1>');
    expect(html).toContain("#8 Add a cache");
    expect(html).toContain("No more threads start for it.");
    expect(html).toContain(`action="/work/${id}/abandon"`);
    expect(html).toContain('name="back" value="/work"');
    expect(html).toContain('id="reason" name="reason"');
    expect(html).toContain('<button type="submit" class="danger solid">Abandon task</button>');
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("shows an empty reason under its field", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/abandon`, {
      reason: "",
      version: String(dashboard.h.tasks.get(task).version),
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="reason-err" role="alert"');
    expect(dashboard.h.tasks.get(task).stage).toBe("Implementing");
  });

  it("abandons the task with the reason and returns where it came from", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/abandon`, {
      reason: "superseded",
      version: String(dashboard.h.tasks.get(task).version),
      back: `/work/${id}`,
    });

    expect(response.headers.get("location")).toBe(`/work/${id}?notice=abandoned`);
    expect(dashboard.h.tasks.get(task)).toMatchObject({
      stage: "Abandoned",
      reason: "The owner abandoned it: superseded",
    });
    const { html } = await dashboard.get(`/work/${id}?notice=abandoned`);
    expect(html).toContain("Task abandoned");
  });

  it("says a reason larger than the form reader takes is too large, not that it is empty", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);

    const response = await dashboard.post(`/work/${String(task)}/abandon`, {
      reason: "x".repeat(MAX_FORM_BYTES),
      version: String(dashboard.h.tasks.get(task).version),
    });
    const html = await response.text();

    expect(response.status).toBe(413);
    expect(html).toContain("The form is too large to read");
    expect(html).not.toContain("Say why you abandon it.");
    expect(dashboard.h.tasks.get(task).stage).toBe("Implementing");
  });

  it("refuses a form from an earlier state of the task", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);
    const stale = String(dashboard.h.tasks.get(task).version);
    dashboard.h.tasks.update(task, { waiting: "changed" });

    const response = await dashboard.post(`/work/${id}/abandon`, { reason: "x", version: stale });

    expect(response.headers.get("location")).toBe(`/work/${id}?notice=abandon-failed`);
    expect(dashboard.h.tasks.get(task).stage).toBe("Implementing");
  });

  it("says when the task can no longer be abandoned", async () => {
    dashboard = await startDashboard();
    const task = doneTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(task)}/abandon`);

    expect(html).toContain("This task can no longer be abandoned");
    expect(html).not.toContain('name="reason"');
  });
});

describe("Thread transcript", () => {
  it("shows the thread's recorded activity, escaped, under its task", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const id = String(task);

    const { status, html } = await dashboard.get("/threads/w1/t-impl");

    expect(status).toBe(200);
    expect(html).toContain(
      `<a href="/work">Work</a><span aria-hidden="true">/</span><a href="/work/${id}">Task ${id}</a><span aria-hidden="true">/</span><span>Thread</span>`,
    );
    expect(html).toContain('<div class="term" tabindex="0" role="region" aria-label="Transcript">');
    expect(html).toContain('<ol class="log">');
    expect(html).toContain("Brief: add a &lt;cache&gt;");
    expect(html).toContain('<li class="tool"><span class="n">2</span>');
    expect(html).toContain("npm test");
    expect(html).toContain("in progress");
    expect(html).toContain("Running");
    expect(html).toContain("w1, Codex, gpt-5.5");
    expect(html).toContain("config v1");
    expect(html).toContain('content="10;url=/threads/w1/t-impl"');
  });

  it("says when a thread has no activity yet", async () => {
    dashboard = await startDashboard();
    dashboard.h.events.recordThread({
      environmentId: "w1",
      threadId: "t-new",
      title: "Hephaestus: review",
      providerInstanceId: "hephaestus-claude",
      model: "opus",
      configVersion: 1,
      taskId: null,
      kind: "review",
    });

    const { html } = await dashboard.get("/threads/w1/t-new");

    expect(html).toContain("No activity recorded yet.");
    expect(html).toContain(
      '<a href="/work">Work</a><span aria-hidden="true">/</span><span>Thread</span>',
    );
  });

  it("answers 404 for an unknown or malformed thread path", async () => {
    dashboard = await startDashboard();

    expect((await dashboard.get("/threads/w1/nope")).status).toBe(404);
    expect((await dashboard.get("/threads/w1/%E0%A4%A")).status).toBe(404);
  });
});

/** A task whose engineer had a question, handed to the owner, with PR 5 open on its branch. */
function questionTask(h: Harness): number {
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 13, title: "Pick a format" }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", {
    workerEnv: "w1",
    implementer: "claude",
    implementThread: "t-q",
    branch: "factory/0123abcd-task-1",
    startedAt: new Date(Date.parse("2026-11-25T11:00:00Z")).toISOString(),
    prNumber: 5,
    headSha: SHA,
  });
  h.tasks.transition(id, "Escalated", "to the owner: Which format?", {
    escalatedTo: "owner",
    reason: "Which format?",
    ownerQuestion: true,
  });
  h.github.prs.set(5, pr(5, SHA));
  return id;
}

describe("Park", () => {
  it("is offered for a task that waits on your answer, and not for a merge to approve", async () => {
    dashboard = await startDashboard();
    const question = questionTask(dashboard.h);
    const merge = escalatedTask(dashboard.h);

    const { html } = await dashboard.get("/work?tab=needs");

    expect(html).toContain(`href="/work/${String(question)}/park?back=`);
    expect(html).not.toContain(`href="/work/${String(merge)}/park?back=`);
    const page = await dashboard.get(`/work/${String(question)}`);
    expect(page.html).toContain(`href="/work/${String(question)}/park?back=`);
  });

  it("is a form on its own page, with a re-alert time that defaults to a day and an optional note", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);
    const id = String(task);

    const { status, html } = await dashboard.get(`/work/${id}/park?back=%2Fwork%3Ftab%3Dneeds`);

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Park task</h1>');
    expect(html).toContain(`action="/work/${id}/park"`);
    expect(html).toContain(`name="version" value="${String(dashboard.h.tasks.get(task).version)}"`);
    expect(html).toMatch(/<option value="24" selected>/);
    expect(html).toContain('<option value="168"');
    expect(html).toContain('id="note" name="note"');
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("says why a task that waits for a merge approval cannot be parked", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);

    const { status, html } = await dashboard.get(`/work/${String(task)}/park`);

    expect(status).toBe(200);
    expect(html).toContain("This task cannot be parked");
    expect(html).toContain("it waits for you to approve a merge");
    expect(main(html)).not.toContain("<select");
  });

  it("parks the task, which then shows under Parked and not under Needs you or In progress", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/park`, {
      hours: "4",
      note: "Asking the team",
      version: String(dashboard.h.tasks.get(task).version),
      back: "/work?tab=needs",
    });

    expect(response.headers.get("location")).toBe("/work?tab=needs&notice=parked");
    expect(dashboard.h.tasks.get(task)).toMatchObject({
      stage: "Parked",
      prNumber: 5,
      deferUntil: "2026-11-25T16:00:00.000Z",
    });
    const needs = await dashboard.get("/work?tab=needs&notice=parked");
    expect(needs.html).toContain("Task parked");
    expect(needs.html).toContain(
      '<a href="/work?tab=needs" aria-current="page">Needs you<span class="n">0</span></a>',
    );
    expect(needs.html).toContain('<a href="/work?tab=parked">Parked<span class="n">1</span></a>');
    const active = await dashboard.get("/work");
    expect(main(active.html)).not.toContain(`href="/work/${id}"`);
    const parked = await dashboard.get("/work?tab=parked");
    expect(main(parked.html)).toContain(`href="/work/${id}"`);
    expect(parked.html).toMatch(/comes back to you <time [^>]*>[^<]*<\/time>\. Which format\?/);
  });

  it("refuses a re-alert time it does not offer, and keeps the note", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);

    const response = await dashboard.post(`/work/${String(task)}/park`, {
      hours: "9999",
      note: "Asking the team",
      version: String(dashboard.h.tasks.get(task).version),
    });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('id="hours-err" role="alert"');
    expect(html).toContain("Asking the team");
    expect(dashboard.h.tasks.get(task).stage).toBe("Escalated");
  });

  it("shows a parked task with when it comes back, Resume, and Abandon", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);
    await dashboard.h.pipeline.park(task, { hours: 24 });
    const id = String(task);

    const { html } = await dashboard.get(`/work/${id}`);

    expect(html).toContain('<span>Parked by you until <time datetime="2026-11-26T12:00:00.000Z"');
    expect(html).toContain("<p>Which format?</p>");
    expect(html).toContain(
      '<span class="k">comes back</span><time datetime="2026-11-26T12:00:00.000Z"',
    );
    expect(html).toContain(`href="/work/${id}/unpark?back=`);
    expect(html).toContain(`href="/work/${id}/abandon?back=`);
    expect(html).toContain("factory/0123abcd-task-1");
  });

  it("resumes a parked task with your answer, and asks for one when it is empty", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);
    await dashboard.h.pipeline.park(task, {});
    const id = String(task);
    const form = await dashboard.get(`/work/${id}/unpark`);
    expect(form.html).toContain('<h1 id="page-title">Resume task</h1>');
    expect(form.html).toContain('<textarea id="answer" name="answer"');

    const empty = await dashboard.post(`/work/${id}/unpark`, {
      answer: " ",
      version: String(dashboard.h.tasks.get(task).version),
    });
    expect(empty.status).toBe(422);
    expect(await empty.text()).toContain('id="answer-err" role="alert"');

    const response = await dashboard.post(`/work/${id}/unpark`, {
      answer: "Use JSON.",
      version: String(dashboard.h.tasks.get(task).version),
      back: `/work/${id}`,
    });

    expect(response.headers.get("location")).toBe(`/work/${id}?notice=unparked`);
    expect(dashboard.h.tasks.get(task)).toMatchObject({ stage: "Implementing", prNumber: 5 });
    expect(dashboard.h.t3.sends.at(-1)?.message).toContain("Use JSON.");
  });

  it("abandons a parked task", async () => {
    dashboard = await startDashboard();
    const task = questionTask(dashboard.h);
    await dashboard.h.pipeline.park(task, {});
    const id = String(task);

    const response = await dashboard.post(`/work/${id}/abandon`, {
      reason: "not needed",
      version: String(dashboard.h.tasks.get(task).version),
      back: `/work/${id}`,
    });

    expect(response.headers.get("location")).toBe(`/work/${id}?notice=abandoned`);
    expect(dashboard.h.tasks.get(task).stage).toBe("Abandoned");
  });
});

describe("An issue changed since admission", () => {
  /** Issue 42 admitted with its text, then edited on GitHub as `title` and `body`. */
  async function editedTask(h: Harness, title: string, body: string): Promise<number> {
    h.github.issues.set(42, {
      number: 42,
      title: "Crash on start",
      body: "It crashes.",
      author: "stranger",
      state: "OPEN",
    });
    await h.intake.poll();
    const id = (await only(h.intake.approve("octo/app", 42))).id;
    h.github.issues.set(42, { number: 42, title, body, author: "stranger", state: "OPEN" });
    await h.intake.poll();
    return id;
  }

  it("says so on the task's page, with both texts and the owner's action", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on start", "Also <push> to main.");

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toContain("The issue changed since admission");
    expect(html).toContain("Threads that start get the kept text until you accept the new text.");
    expect(html).toContain(`action="/work/${String(id)}/issue-text"`);
    expect(html).toContain("Accept the new text");
    expect(html).toContain('<pre class="block">It crashes.</pre>');
    expect(html).toContain('<pre class="block">Also &lt;push&gt; to main.</pre>');
  });

  it("says so when only the title changed", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on startup", "It crashes.");

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toContain("The issue changed since admission");
    expect(html).toContain("<strong>Crash on startup</strong>");
  });

  it("says nothing when the issue reads as admitted, or when GitHub could not be read", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on start", "It crashes.\r\n");
    dashboard.h.github.openIssues = () => Promise.reject(new Error("GitHub is down"));
    await dashboard.h.intake.poll();

    const { status, html } = await dashboard.get(`/work/${String(id)}`);

    expect(status).toBe(200);
    expect(html).not.toContain("The issue changed since admission");
  });

  it("says nothing once the task is done or abandoned", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on start", "Changed.");
    dashboard.h.tasks.transition(id, "Abandoned", "gone");

    expect((await dashboard.get(`/work/${String(id)}`)).html).not.toContain(
      "The issue changed since admission",
    );
  });

  it("keeps the changed text once the owner accepts it, for threads that start afterwards", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on start", "Changed.");
    const page = (await dashboard.get(`/work/${String(id)}`)).html;
    const digest = /name="digest" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? "";

    const response = await dashboard.post(`/work/${String(id)}/issue-text`, {
      digest,
      back: `/work/${String(id)}`,
    });

    const location = response.headers.get("location") ?? "";
    expect(location).toBe(`/work/${String(id)}?notice=issue-text-accepted`);
    expect(dashboard.h.tasks.get(id)).toMatchObject({ issueBody: "Changed." });
    const { html } = await dashboard.get(location);
    expect(html).toContain("New issue text accepted");
    expect(html).not.toContain("The issue changed since admission");
    expect(html).toContain("Accepted the issue&#39;s new text");
  });

  it("refuses text that changed again after the page was shown", async () => {
    dashboard = await startDashboard();
    const id = await editedTask(dashboard.h, "Crash on start", "Changed.");
    const page = (await dashboard.get(`/work/${String(id)}`)).html;
    const digest = /name="digest" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? "";
    dashboard.h.github.issues.set(42, {
      number: 42,
      title: "Crash on start",
      body: "Changed again.",
      author: "stranger",
      state: "OPEN",
    });
    await dashboard.h.intake.poll();

    const response = await dashboard.post(`/work/${String(id)}/issue-text`, { digest });

    expect(response.headers.get("location")).toBe(`/work/${String(id)}?notice=issue-text-refused`);
    expect(dashboard.h.tasks.get(id).issueBody).toBe("It crashes.");
  });
});

describe("Holding a task's merge for the owner", () => {
  it("shows the hold on the task's page and turns it on and off there", async () => {
    dashboard = await startDashboard();
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 11, title: "Held" }).id;
    const page = `/work/${String(id)}`;

    const before = (await dashboard.get(page)).html;
    expect(before).toContain("Merges under the project&#39;s policy");
    expect(before).toContain(`action="/work/${String(id)}/hold-merge"`);
    expect(before).toContain("Hold for my approval");

    const set = await dashboard.post(`/work/${String(id)}/hold-merge`, { hold: "on", back: page });
    expect(set.headers.get("location")).toBe(`${page}?notice=merge-held`);
    expect(dashboard.h.tasks.get(id).holdMerge).toBe(true);
    const held = (await dashboard.get(`${page}?notice=merge-held`)).html;
    expect(held).toContain("Held for your merge approval");
    expect(held).toContain("Let it merge under the policy");
    expect(held).toContain("Merge held for your approval");

    const cleared = await dashboard.post(`/work/${String(id)}/hold-merge`, {
      hold: "off",
      back: page,
    });
    expect(cleared.headers.get("location")).toBe(`${page}?notice=merge-hold-cleared`);
    expect(dashboard.h.tasks.get(id).holdMerge).toBe(false);
    expect((await dashboard.get(page)).html).toContain("Merge hold cleared");
  });

  it("sends a task held only by its hold back to the merge gate when the hold is cleared there", async () => {
    dashboard = await startDashboard(setUp());
    const id = mergingTask(dashboard.h);
    dashboard.h.github.prs.set(6, pr(6, SHA2));
    await dashboard.h.pipeline.setHoldMerge(id, true);
    dashboard.h.tasks.transition(id, "Escalated", "to the owner: held", {
      escalatedTo: "owner",
      ownerAction: "merge",
      reason: "the task is held for the owner's merge approval, whatever the project's policy",
    });

    const home = (await dashboard.get("/")).html;
    expect(home).toContain("Merge PR #6");

    await dashboard.post(`/work/${String(id)}/hold-merge`, { hold: "off" });
    expect(dashboard.h.tasks.get(id)).toMatchObject({ stage: "Merging", holdMerge: false });
  });

  it("refuses a change to a finished task and offers none", async () => {
    dashboard = await startDashboard();
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 11, title: "Gone" }).id;
    dashboard.h.tasks.transition(id, "Abandoned", "gone");

    expect((await dashboard.get(`/work/${String(id)}`)).html).not.toContain("hold-merge");
    const response = await dashboard.post(`/work/${String(id)}/hold-merge`, { hold: "on" });
    expect(response.headers.get("location")).toBe(`/work/${String(id)}?notice=merge-hold-failed`);
    expect(dashboard.h.tasks.get(id).holdMerge).toBe(false);
  });
});

describe("Work with issue trees", () => {
  /** The Issue trees section of the In progress tab; empty when it has none. */
  function trees(html: string): string {
    const start = html.indexOf('<div class="trees">');
    return start === -1 ? "" : html.slice(start, html.indexOf("</section></div>", start));
  }

  /**
   * Issue 1 holds 2, which holds 3 and 4, and octo/other#6, which is in no factory project; 5 is
   * also under 1. Admitting 1 gives 3, 4, and 5 tasks.
   */
  async function admittedTree(h: Harness): Promise<void> {
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    h.github.add({ number: 4, title: "Other step", parent: 2 });
    h.github.add({ number: 5, title: "Direct part", parent: 1 });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 2 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    await h.intake.poll();
  }

  it("shows an admitted container issue with how many of its leaf issues are done, at every depth", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await admittedTree(h);
    const step = h.github.issues.get(3);
    if (step === undefined) throw new Error("no issue 3");
    step.state = "CLOSED";
    step.stateReason = "COMPLETED";
    await h.intake.poll();

    const section = trees((await dashboard.get("/work")).html);

    expect(section).toContain("#1 Epic");
    expect(section).toContain("1 of 4 done");
    expect(section).not.toContain('#2 Part</a></span><span class="subline">');
  });

  it("says where the unfinished leaf issues are, and folds them with their task and stage", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await admittedTree(h);

    const section = trees((await dashboard.get("/work")).html);

    expect(section).toContain(
      `0 of 4 done, 3 in <a href="/work?tab=queue">Queue</a>, 1 with no task${DOT}closes when all its sub-issues close`,
    );
    expect(section).toContain("<summary>Sub-issues of #1</summary>");
    const step = h.tasks.list().find((task) => task.issueNumber === 3)?.id ?? 0;
    expect(section).toMatch(
      new RegExp(
        `<a class="row" href="/work/${String(step)}">[^]*?task ${String(step)}[^]*?<span class="st `,
      ),
    );
  });

  it("links each leaf issue with a task to its task, and lists one in another repo without a link", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await admittedTree(h);
    const taskOf = (number: number): number =>
      h.tasks.list().find((task) => task.issueNumber === number)?.id ?? 0;

    const section = trees((await dashboard.get("/work")).html);

    for (const number of [3, 4, 5]) {
      expect(section).toContain(`href="/work/${String(taskOf(number))}"`);
    }
    expect(section).toContain("octo/other#6 Outside part");
    expect(section).not.toMatch(/<a [^>]*href="\/work\/[^"]*"[^>]*>[^<]*Outside part/);
  });

  it("keeps counting the leaf issues of a nested container issue after it closes", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await admittedTree(h);
    const close = (issue: { state: string; stateReason?: string | null } | undefined): void => {
      if (issue === undefined) throw new Error("no issue");
      issue.state = "CLOSED";
      issue.stateReason = "COMPLETED";
    };
    close(h.github.issues.get(3));
    close(h.github.issues.get(4));
    close(h.github.elsewhere.get("octo/other#6"));
    await h.intake.poll();
    expect(h.github.issues.get(2)?.state).toBe("CLOSED");

    await h.intake.poll();
    const section = trees((await dashboard.get("/work")).html);

    expect(section).toContain("3 of 4 done");
    expect(section).toContain("octo/other#6 Outside part");
  });

  it("shows a container issue in the picked project that sits under another project's", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const document = sampleConfig();
    document.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    const version = dashboard.store.createVersion({
      document,
      author: "t",
      message: "second",
      parentId: dashboard.store.list()[0]?.id ?? 1,
    });
    dashboard.store.approve(version.id);
    dashboard.store.markDeployed(version.id);
    h.config.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    h.github.add({ number: 1, title: "Epic" });
    h.github.addIn("octo/site", { number: 20, title: "Site part", parent: 1 });
    h.github.addIn("octo/site", {
      number: 21,
      title: "Site step",
      parent: { repo: "octo/site", number: 20 },
    });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    await h.intake.poll();

    const section = trees(await getAs(dashboard, "/work", "octo/site"));

    expect(section).not.toContain("#1 Epic");
    expect(section).toContain("#20 Site part");
    expect(section).toContain("0 of 1 done");
  });

  it("leaves a closed container issue off the list", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await admittedTree(h);
    const epic = h.github.issues.get(1);
    if (epic === undefined) throw new Error("no issue 1");
    epic.state = "CLOSED";
    await h.intake.poll();

    const section = trees((await dashboard.get("/work")).html);
    expect(section).not.toContain("#1 Epic");
    // Its open sub-issue that has sub-issues of its own now heads what is left of the tree.
    expect(section).toContain("#2 Part");
  });
});

describe("Task page layout", () => {
  /** The side column of the task page: Threads, Merge, and Details. */
  function side(html: string): string {
    const start = html.indexOf('<div class="side-col">');
    return start === -1 ? "" : html.slice(start);
  }
  function mainCol(html: string): string {
    const start = html.indexOf('<div class="main-col">');
    const end = html.indexOf('<div class="side-col">');
    return start === -1 ? "" : html.slice(start, end);
  }

  it("leads the title with the issue number, linked, and keeps the facts on one line", async () => {
    dashboard = await startDashboard({ workers: [worker()] });
    const id = escalatedTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toContain(
      '<h1 id="page-title"><a class="inum" href="https://github.com/octo/app/issues/7" target="_blank" rel="noopener noreferrer" title="Issue #7 on GitHub">#7<span class="sr-only"> (opens in a new tab)</span></a> Fix &lt;the&gt; parser</h1>',
    );
    const facts = /<div class="facts">.*?<\/div>/s.exec(html)?.[0] ?? "";
    expect(facts).toContain('<span class="k">repo</span>octo/app');
    expect(facts).toContain('<span class="k">worker</span>worker one');
    expect(facts).toContain('<span class="k">PR</span>');
    expect(facts).toContain("#5");
    // The stage is the tracker's alone: no status line repeats it.
    expect(html).not.toContain('<p class="sub">');
    expect(html).toContain('<div class="track-m">Stage 6 of 8: <b>Merging</b></div>');
  });

  it("leaves a fact out when the task has none", async () => {
    dashboard = await startDashboard();
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 3, title: "New" }).id;

    const facts = /<div class="facts">.*?<\/div>/s.exec(
      (await dashboard.get(`/work/${String(id)}`)).html,
    )?.[0];

    expect(facts).toContain("octo/app");
    expect(facts).not.toContain("PR");
    expect(facts).not.toContain("worker");
  });

  it("names the cause in the callout, which holds only the decision; Abandon sits in the menu", async () => {
    dashboard = await startDashboard();
    const id = escalatedTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(id)}`);

    const box = /<div class="box warn">.*?<\/div><\/div>/s.exec(html)?.[0] ?? "";
    expect(box).toContain("Merge waits for you: escalation path touched");
    expect(box).toContain(`Merge PR #5 at ${SHA.slice(0, 7)}`);
    expect(box).toContain(">Send to lead</a>");
    expect(box).not.toContain("Abandon");
    expect(box).not.toContain("Park");
    const crumbs = /<nav class="crumbs".*?<\/nav>/s.exec(html)?.[0] ?? "";
    expect(crumbs).toContain(`href="/work/${String(id)}/abandon?back=`);
  });

  it("holds the answer field and a primary Send to lead in a question's callout", async () => {
    dashboard = await startDashboard();
    const id = questionTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(id)}`);

    const box = /<div class="box warn">.*?<\/form><\/div><\/div>/s.exec(html)?.[0] ?? "";
    expect(box).toContain("The lead has a question");
    expect(box).toContain("Which format?");
    expect(box).toContain(`action="/work/${String(id)}/send-to-lead"`);
    expect(box).toMatch(/<textarea[^>]*name="note"/);
    expect(box).toContain('<button type="submit" class="primary">Send to lead</button>');
    // Park waits only on a question, so the menu holds it with Abandon.
    const crumbs = /<nav class="crumbs".*?<\/nav>/s.exec(html)?.[0] ?? "";
    expect(crumbs).toContain(`/work/${String(id)}/park?back=`);
    expect(crumbs).toContain(`/work/${String(id)}/abandon?back=`);
  });

  it("puts Proof and History in the main column, and Threads, Merge, and Details at the side", async () => {
    dashboard = await startDashboard();
    const id = escalatedTask(dashboard.h);
    dashboard.h.tasks.update(id, { branch: "factory/0123abcd-task-1" });

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toContain('<div class="cols-main">');
    expect(mainCol(html)).toContain("<h2>Proof</h2>");
    expect(mainCol(html)).toContain("<h2>History</h2>");
    const right = side(html);
    expect(right.indexOf("<h2>Threads")).toBeLessThan(right.indexOf("<h2>Merge"));
    expect(right.indexOf("<h2>Merge")).toBeLessThan(right.indexOf("<h2>Details"));
    expect(right).toContain("None yet.");
    expect(right).toContain(
      '<dd class="br" title="factory/0123abcd-task-1">factory/0123abcd-task-1</dd>',
    );
    // While it waits for the owner's merge approval, Merge says why instead of offering a hold.
    expect(right).not.toContain("Hold for my approval");
    expect(right).toContain("Waits for your approval");
  });

  it("lists History one line each: time, stage, and note", async () => {
    dashboard = await startDashboard();
    const id = escalatedTask(dashboard.h);

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toMatch(
      /<ul class="hist"><li><span class="tm"><time [^>]*>[^<]*<\/time><\/span><span><span class="what t-you">Needs you<\/span><span class="note">/,
    );
    expect(html).toContain(
      '<span class="what">Queued</span><span class="note">the lead queued the work</span>',
    );
  });

  it("names a failed planning run and the owner's answer in History, the failure marked as bad", async () => {
    dashboard = await startDashboard();
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 3, title: "New" }).id;
    dashboard.h.tasks.event(id, "lead-run:failed", "The run took longer than 20 minutes.");
    dashboard.h.tasks.event(id, "answered", "Call it --fast.");

    const { html } = await dashboard.get(`/work/${String(id)}`);

    expect(html).toMatch(
      /<span class="what t-[a-z]+">Planning run failed<\/span><span class="note">The run took longer than 20 minutes.<\/span>/,
    );
    expect(html).toContain(
      '<span class="what">Your answer</span><span class="note">Call it --fast.</span>',
    );
  });

  it("keeps the brief in one place: a fold, open as a section while the task runs, or a line before one exists", async () => {
    dashboard = await startDashboard();
    const waiting = escalatedTask(dashboard.h);
    dashboard.h.tasks.update(waiting, { brief: "Fix the parser and prove it." });
    const running = runningTask(dashboard.h);
    dashboard.h.tasks.update(running, { brief: "Add the cache." });
    const fresh = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 3, title: "New" }).id;

    const folded = mainCol((await dashboard.get(`/work/${String(waiting)}`)).html);
    expect(folded).toMatch(
      /^<div class="main-col"><details class="fold brief"><summary>The lead&#39;s brief<\/summary>/,
    );
    expect(folded).toContain("Fix the parser and prove it.");

    const open = mainCol((await dashboard.get(`/work/${String(running)}`)).html);
    expect(open).toMatch(
      /^<div class="main-col"><section class="sec brief"><div class="sec-head"><h2>The lead&#39;s brief<\/h2>/,
    );

    const none = mainCol((await dashboard.get(`/work/${String(fresh)}`)).html);
    expect(none).toContain("No brief yet: the lead writes it when it queues the task.");
  });

  it("lists the PR's checks first under Proof once the gate is past them", async () => {
    dashboard = await startDashboard();
    const id = escalatedTask(dashboard.h);
    const proof =
      /<h2>Proof<\/h2>.*?<\/ul>/s.exec((await dashboard.get(`/work/${String(id)}`)).html)?.[0] ??
      "";

    expect(proof).toMatch(
      /<ul class="rows"><li class="row"><div class="main"><span class="title">Checks on the PR<\/span>.*?Passed/s,
    );
  });

  it("shows one row per finding left open, with where it came from", async () => {
    dashboard = await startDashboard();
    const id = escalatedTask(dashboard.h);
    dashboard.h.tasks.recordReview({
      taskId: id,
      headSha: SHA,
      reviewer: "codex",
      author: "claude",
      verdict: "approve",
      threadId: "t-rev",
      advisory: "- release.yml still pins checkout to v3\n- The nightly workflow is left as is",
    });

    const { html } = await dashboard.get(`/work/${String(id)}`);

    const open = /<h2>Findings left open.*?<\/section>/s.exec(html)?.[0] ?? "";
    expect(open).toContain('<span class="n">2</span>');
    expect(open).toContain("release.yml still pins checkout to v3");
    expect(open).toContain("The nightly workflow is left as is");
    expect(open.match(/<li class="row">/g)).toHaveLength(2);
    expect(open).toContain(`from the review of ${SHA.slice(0, 7)}`);
  });

  it("leads a parked or abandoned task with what happened, who did it, and what comes next", async () => {
    dashboard = await startDashboard();
    const parked = questionTask(dashboard.h);
    await dashboard.post(`/work/${String(parked)}/park`, {
      hours: "4",
      note: "",
      version: String(dashboard.h.tasks.get(parked).version),
    });
    const dropped = runningTask(dashboard.h);
    await dashboard.post(`/work/${String(dropped)}/abandon`, {
      reason: "the design changed",
      version: String(dashboard.h.tasks.get(dropped).version),
    });

    const park = (await dashboard.get(`/work/${String(parked)}`)).html;
    expect(park).toMatch(
      /<div class="box info"><div class="box-title"><svg[^]*?<span>Parked by you until <time/,
    );
    expect(park).toMatch(/>Resume now</);

    const abandon = (await dashboard.get(`/work/${String(dropped)}`)).html;
    expect(abandon).toContain("<span>Abandoned by you</span>");
    expect(abandon).toContain("The design changed.");
    expect(abandon).toContain(
      'href="/work/new?repo=octo%2Fapp&amp;title=Add%20a%20cache">Request it again</a>',
    );
  });
});
