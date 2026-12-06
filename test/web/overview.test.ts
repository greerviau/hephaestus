import { afterEach, describe, expect, it } from "vitest";
import type { WorkerView } from "../../src/workers/manager.js";
import { MERGE, SHA, implementResult, pr, reviewResult } from "../factory/harness.js";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { STYLESHEET } from "../../src/web/style.js";
import { sampleConfig } from "../config/fixtures.js";
import {
  atOneThreadLimit,
  escalatedTask,
  externalIssue,
  linked,
  readyWorker,
  runningTask,
  setUp,
  signInWorker,
  startDashboard,
  type Dashboard,
} from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** The setup row of the sign-in step, done. */
const SIGNED_IN = /<li class="row done">(?:(?!<\/li>).)*Sign the worker in<\/span><\/div><\/li>/;

/** The page as the owner sees it with the sidebar's project picker set to `repo`. */
async function getFor(running: Dashboard, repo: string): Promise<string> {
  const response = await fetch(`${running.base}/`, {
    headers: { cookie: `${running.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` },
  });
  return response.text();
}

describe("Home", () => {
  it("groups what needs the owner as Work does, with Triage, In progress, and System after it", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      environments: { environments: () => Promise.resolve(linked(3)) },
      workers: [readyWorker(), { ...signInWorker(), environmentId: "w2", label: "worker two" }],
    });
    const { h, store } = dashboard;
    const task = escalatedTask(h);
    await externalIssue(h);
    h.tasks.notify("Reverted PR #9 in octo/app", task);
    const deployed = store.list()[0];
    store.createVersion({
      document: deployed?.document ?? ({} as never),
      author: "improver",
      message: "Tighten the review skill",
      parentId: deployed?.id ?? 1,
    });

    const { status, html } = await dashboard.get("/");

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Home</h1>');
    // The task, the proposal, worker one's expiring link, and worker two's sign-in; the
    // outside issue is Triage's and the notice is the System section's.
    expect(html).toContain('<h2>Needs you<span class="n you">4</span></h2>');
    const groups = [...html.matchAll(/<div class="ghead">([^<]+)<\/div>/g)].map((m) => m[1]);
    expect(groups).toEqual(["Tasks", "Config", "Machines"]);
    expect(html).toContain("#7 Fix &lt;the&gt; parser");
    expect(html).toContain(`task ${String(task)} &middot; octo/app &middot; `);
    expect(html).toContain(`action="/work/${String(task)}/approve-merge"`);
    expect(html).toContain(`name="headSha" value="${SHA}"`);
    expect(html).toContain("Merge PR #5 at 1111111");
    // An action that needs typed text is a page of its own: this page reloads.
    expect(html).toContain(`href="/work/${String(task)}/lead?back=%2F"`);
    expect(html).toContain(`href="/work/${String(task)}/abandon?back=%2F"`);
    expect(html).not.toContain('type="text"');
    // Outside issues are decided on Triage: Home sums them up in a section of their own.
    expect(html).toContain('<h2>Triage<span class="n you">1</span></h2>');
    expect(html).toContain('<a class="btn" href="/triage">Triage issues</a>');
    expect(html).not.toContain("Crash on &lt;empty&gt; input");
    expect(html).not.toContain('action="/work/issues/admit"');
    expect(html).toContain("v2 Tighten the review skill");
    expect(html).toContain('<a class="btn" href="/settings/versions/2">Review</a>');
    expect(html).toContain('<a class="title" href="/machines?open=w1">worker one</a>');
    expect(html).toContain("The T3 link expires in 3 days.");
    expect(html).toContain('<a class="title" href="/machines?open=w2">worker two</a>');
    // The same words as the worker's row on Machines.
    expect(html).toContain("Claude: sign in.");
    expect(html).not.toContain("Sign in Claude.");
    expect(html).toContain('<a class="btn" href="/machines?open=w2">Open</a>');
    // The notice is under System, in a fold, and counts toward nothing.
    const system = /<h2>System<\/h2>[\s\S]*$/.exec(html)?.[0] ?? "";
    expect(system).toContain("Reverted PR #9 in octo/app");
    expect(system).toContain("/dismiss");
    for (const old of ["/environments", "/improvement", "/pipeline", "/messaging", "/proposals"]) {
      expect(html).not.toContain(`href="${old}`);
    }
  });

  it("leads each task's line with the cause of its escalation", async () => {
    dashboard = await startDashboard(setUp());
    const task = escalatedTask(dashboard.h);
    dashboard.h.tasks.update(task, {
      reason: "the PR touches an escalation path: .github/workflows/ci.yml",
    });
    const asked = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 9, title: "Pick" }).id;
    dashboard.h.tasks.transition(asked, "Queued", "the lead queued the work");
    dashboard.h.tasks.transition(asked, "Escalated", "to the owner: Which cache?", {
      escalatedTo: "owner",
      reason: "Which cache should it use?",
      ownerQuestion: true,
    });

    const { html } = await dashboard.get("/");

    expect(html).toContain(
      "Escalation path touched: .github/workflows/ci.yml waits for your approval.",
    );
    expect(html).toContain("Question from the lead: Which cache should it use?");
  });

  it("lists each deploy requirement a PR declares in its merge entry", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    h.github.issues.set(5, {
      number: 5,
      title: "Add a cache",
      body: "",
      author: "owner",
      state: "OPEN",
    });
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 5, title: "Add a cache" }).id;
    await h.pipeline.queue(id, "brief");
    h.github.prs.set(
      5,
      pr(5, SHA, {
        body: "## Deploy requirements\n\n- Set the CACHE_URL secret\n- Start a Redis service\n",
      }),
    );
    h.finish("t1", implementResult(5, SHA));
    await h.pipeline.tick();
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();

    const { html } = await dashboard.get("/");

    expect(html).toContain(
      "Deploy requirements to approve: Set the CACHE_URL secret; Start a Redis service.",
    );
    expect(html).toContain(`action="/work/${String(id)}/approve-merge"`);
  });

  it("offers a task with no merge to approve its other actions", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 11, title: "Pick an approach" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.tasks.transition(id, "Implementing", "work started");
    h.tasks.transition(id, "Escalated", "needs a decision", {
      escalatedTo: "owner",
      reason: "Two designs fit",
    });

    const { html } = await dashboard.get("/");

    expect(html).toContain('<h2>Needs you<span class="n you">1</span></h2>');
    expect(html).toContain("Two designs fit.");
    expect(html).not.toContain("approve-merge");
    // Merge is a list's one primary; sending back to the lead is not the default answer.
    expect(html).toContain(`<a class="btn" href="/work/${String(id)}/lead?back=%2F">`);
    expect(html).toContain(`href="/work/${String(id)}/abandon?back=%2F"`);
  });

  it("shows tasks in progress with their running threads, and the latest finished ones", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const running = runningTask(h);
    const done = h.tasks.create({ repo: "octo/app", issueNumber: 10, title: "Shipped work" }).id;
    h.tasks.transition(done, "Abandoned", "not needed");

    const { html } = await dashboard.get("/");

    expect(html).toContain("<h2>Needs you</h2>");
    expect(html).toContain('<span class="muted">1 running, 0 waiting</span>');
    expect(html).not.toContain('<p class="sub">');
    expect(html).not.toContain("the T3 link expires");
    expect(html).toContain(`<a class="row" href="/work/${String(running)}">`);
    expect(html).toContain("Implement on worker one, Codex");
    expect(html).toContain(`<a class="row" href="/work/${String(done)}">`);
    expect(html).toContain("#10 Shipped work");
    expect(html).toContain('<a href="/work?tab=finished">All 1 finished</a>');
    expect(html).toContain('<a href="/work">Open work</a>');
  });

  it("puts a progress row's project on one line and its activity, wrapping only at spaces, on the next", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      workers: [{ ...readyWorker(), label: "mark-01" }],
    });
    const running = runningTask(dashboard.h);

    const { html } = await dashboard.get("/");

    expect(html).toContain(
      `<a class="row" href="/work/${String(running)}"><div class="main"><span class="title">#8 Add a cache</span><span class="subline">task ${String(running)} <span aria-hidden="true">&middot;</span> octo/app<span class="line"><span class="at-spaces">Implement on <span class="nobr">mark-01,</span> Codex</span></span></span></div>`,
    );
  });

  it("heads a progress row's second line with its task id and repo, as the Work page does", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      workers: [{ ...readyWorker(), label: "mark-01" }],
    });
    const running = runningTask(dashboard.h);
    const head = `task ${String(running)} <span aria-hidden="true">&middot;</span> octo/app`;

    const home = (await dashboard.get("/")).html;
    const work = (await dashboard.get("/work?tab=active")).html;

    expect(work).toContain(`<span class="subline">${head}`);
    expect(home).toContain(
      `<a class="row" href="/work/${String(running)}"><div class="main"><span class="title">#8 Add a cache</span><span class="subline">${head}<span class="line"><span class="at-spaces">Implement on <span class="nobr">mark-01,</span> Codex</span></span></span></div>`,
    );
    const progress = home.slice(
      home.indexOf("<h2>In progress"),
      home.indexOf("<h2>Recently finished"),
    );
    expect(progress.split("octo/app")).toHaveLength(2);
    expect(progress).toContain(">Implementing<");
  });

  it("wraps a progress row's activity at spaces only, never inside a machine name", () => {
    // The subline breaks anywhere and browsers break after a hyphen; both must be off here.
    expect(STYLESHEET).toContain(".row .subline .line { display: block; }");
    expect(STYLESHEET).toContain(".at-spaces { overflow-wrap: normal; }");
    expect(STYLESHEET).toContain(".at-spaces .nobr { white-space: nowrap; }");
  });

  it("shows why a task went back to the lead on its progress row's second line", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const id = h.tasks.create({ repo: "octo/other", issueNumber: 3, title: "With the lead" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.tasks.transition(id, "Implementing", "work started");
    h.tasks.transition(id, "Escalated", "needs the lead", {
      escalatedTo: "lead",
      reason: "Stuck on a <flaky> test",
    });

    const { html } = await dashboard.get("/");

    expect(html).toContain(
      `<span class="subline">task ${String(id)} <span aria-hidden="true">&middot;</span> octo/other<span class="line">Stuck on a &lt;flaky&gt; test</span></span>`,
    );
  });

  it("leaves queued and admitted tasks out of In progress and out of its counts", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const running = runningTask(h);
    const held = h.tasks.create({ repo: "octo/app", issueNumber: 9, title: "Held by a limit" }).id;
    h.tasks.transition(held, "Queued", "the lead queued the work", {
      waiting: "The limit of 2 running factory threads is reached.",
    });
    const queued = h.tasks.create({ repo: "octo/app", issueNumber: 10, title: "Next up" }).id;
    h.tasks.transition(queued, "Queued", "the lead queued the work");
    const admitted = h.tasks.create({
      repo: "octo/app",
      issueNumber: 11,
      title: "Just admitted",
    }).id;
    const resumed = h.tasks.create({ repo: "octo/app", issueNumber: 12, title: "Resuming" }).id;
    h.tasks.transition(resumed, "Queued", "the lead queued the work");
    h.tasks.transition(resumed, "Implementing", "work started", {
      waiting: "The limit of 1 thread on worker one is reached.",
    });

    const { html } = await dashboard.get("/");

    expect(html).toContain('<h2>In progress<span class="n">2</span></h2>');
    expect(html).toContain('<span class="muted">1 running, 1 waiting</span>');
    expect(html).toContain(`<a class="row" href="/work/${String(running)}">`);
    expect(html).toContain(`<a class="row" href="/work/${String(resumed)}">`);
    expect(html).toContain("The limit of 1 thread on worker one is reached.");
    for (const id of [held, queued, admitted]) {
      expect(html).not.toContain(`href="/work/${String(id)}"`);
    }
    expect(html).not.toContain("The limit of 2 running factory threads is reached.");
  });

  it("shows the empty In progress state when tasks are only queued, and lists one once it starts", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 9, title: "Queued work" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work", {
      waiting: "The limit of 1 thread on worker one is reached.",
    });

    const queued = (await dashboard.get("/")).html;
    expect(queued).toContain("No tasks in progress.");
    expect(queued).toContain('<h2>In progress<span class="n">0</span></h2>');
    expect(queued).not.toContain("running, ");

    h.tasks.transition(id, "Implementing", "work started", { waiting: null });
    const started = (await dashboard.get("/")).html;
    expect(started).not.toContain("No tasks in progress.");
    expect(started).toContain(`<a class="row" href="/work/${String(id)}">`);
    expect(started).toContain('<span class="muted">1 running, 0 waiting</span>');
  });

  it("lists the same tasks in progress as the Work page's In progress tab", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    runningTask(h);
    escalatedTask(h);
    const queued = h.tasks.create({ repo: "octo/app", issueNumber: 9, title: "Queued work" }).id;
    h.tasks.transition(queued, "Queued", "the lead queued the work");
    h.tasks.create({ repo: "octo/app", issueNumber: 10, title: "Just admitted" });
    const lead = h.tasks.create({ repo: "octo/other", issueNumber: 3, title: "With the lead" }).id;
    h.tasks.transition(lead, "Queued", "the lead queued the work");
    h.tasks.transition(lead, "Implementing", "work started");
    h.tasks.transition(lead, "Escalated", "needs the lead", {
      escalatedTo: "lead",
      reason: "Stuck",
    });

    const ids = (html: string): string[] =>
      [
        ...new Set([...html.matchAll(/href="\/work\/(\d+)"/g)].map((match) => match[1] ?? "")),
      ].sort();
    const homeRows = (html: string): string[] =>
      ids(html.slice(html.indexOf("<h2>In progress"), html.indexOf("<h2>Recently finished")));
    const workRows = (html: string): string[] => ids(html.slice(html.indexOf("<main")));

    const home = homeRows((await dashboard.get("/")).html);
    expect(home).toEqual(workRows((await dashboard.get("/work?tab=active")).html));
    expect(home).toHaveLength(2);

    const response = await fetch(`${dashboard.base}/work?tab=active`, {
      headers: {
        cookie: `${dashboard.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent("octo/app")}`,
      },
    });
    const app = homeRows(await getFor(dashboard, "octo/app"));
    expect(app).toEqual(workRows(await response.text()));
    expect(app).toHaveLength(1);
  });

  it("says when nothing needs the owner and nothing is running", async () => {
    dashboard = await startDashboard(setUp());

    const { status, html } = await dashboard.get("/");

    expect(status).toBe(200);
    expect(html).toContain(
      "Nothing needs you. Issues to triage, escalations, proposals, and machine problems show here.",
    );
    expect(html).not.toContain("<h2>Triage");
    expect(html).toContain("No tasks in progress.");
    expect(html).toContain("Finished tasks appear here");
  });

  it("narrows tasks to the chosen project and keeps factory-wide items", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    escalatedTask(h);
    runningTask(h);
    const other = h.tasks.create({ repo: "octo/other", issueNumber: 3, title: "Elsewhere" }).id;
    h.tasks.transition(other, "Queued", "the lead queued the work");
    h.tasks.transition(other, "Implementing", "work started");
    const gone = h.tasks.create({ repo: "octo/other", issueNumber: 4, title: "Dropped" }).id;
    h.tasks.transition(gone, "Abandoned", "not needed");
    const asked = h.tasks.create({ repo: "octo/other", issueNumber: 5, title: "Their call" }).id;
    h.tasks.transition(asked, "Queued", "the lead queued the work");
    h.tasks.transition(asked, "Implementing", "work started");
    h.tasks.transition(asked, "Escalated", "needs a decision", {
      escalatedTo: "owner",
      reason: "Two designs fit",
    });
    h.tasks.notify("Something factory-wide happened");

    const all = (await dashboard.get("/")).html;
    expect(all).toContain("#3 Elsewhere");
    expect(all).toContain("#4 Dropped");
    expect(all).toContain("#5 Their call");
    expect(all).toContain('<h2>Needs you<span class="n you">2</span></h2>');

    const filtered = await getFor(dashboard, "octo/app");
    expect(filtered).toContain("#7 Fix &lt;the&gt; parser");
    expect(filtered).toContain("#8 Add a cache");
    expect(filtered).not.toContain("#3 Elsewhere");
    expect(filtered).not.toContain("#4 Dropped");
    expect(filtered).not.toContain("#5 Their call");
    expect(filtered).toContain("Something factory-wide happened");
    expect(filtered).toContain('<h2>Needs you<span class="n you">1</span></h2>');
    expect(filtered).toContain("Finished tasks appear here");
  });

  it("badges Home with the chosen project's count, and none when only another project needs the owner", async () => {
    dashboard = await startDashboard(setUp());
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
    escalatedTask(dashboard.h);
    await externalIssue(dashboard.h);

    const other = await getFor(dashboard, "octo/site");
    expect(other).toContain("Nothing needs you.");
    expect(other).not.toContain("need you</span></span>");

    const mine = await getFor(dashboard, "octo/app");
    expect(mine).toContain('<h2>Needs you<span class="n you">1</span></h2>');
    // The outside issue is counted on Triage, not on Home.
    expect(mine).toContain('<span class="count">1<span class="sr-only"> need you</span></span>');
    expect(mine).toContain('<span class="count">1<span class="sr-only"> wait</span></span>');
  });

  it("counts an audit finding in Home's Triage row", async () => {
    dashboard = await startDashboard(setUp());
    await dashboard.h.intake.fileFinding(
      "octo/app",
      "Design drift",
      "Branch name built twice",
      "## Problem\n\nTwo modules build it.\n\n## Acceptance criteria\n\n1. One module builds it.",
    );

    const { html } = await dashboard.get("/");

    expect(html).toContain('<h2>Triage<span class="n you">1</span></h2>');
  });

  it("leaves out a notification about another project's task, and counts notices toward nothing", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const mine = runningTask(h);
    const other = h.tasks.create({ repo: "octo/other", issueNumber: 3, title: "Elsewhere" }).id;
    h.tasks.transition(other, "Queued", "the lead queued the work");
    h.tasks.transition(other, "Implementing", "work started");
    h.tasks.notify("Reverted PR #4 in octo/other", other);
    h.tasks.notify("Reverted PR #2 in octo/app", mine);
    h.tasks.notify("Something factory-wide happened");

    const all = (await dashboard.get("/")).html;
    expect(all).toContain("Reverted PR #4 in octo/other");
    expect(all).toContain("3 notices, latest ");
    expect(all).not.toContain("<h2>Needs you<span");
    expect(all).not.toContain('class="count"');

    const filtered = await getFor(dashboard, "octo/app");
    expect(filtered).not.toContain("Reverted PR #4 in octo/other");
    expect(filtered).toContain("Reverted PR #2 in octo/app");
    expect(filtered).toContain("Something factory-wide happened");
    expect(filtered).toContain("2 notices, latest ");
  });

  it("folds the notices under System, each with Dismiss, and dismisses all of them at once", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    h.tasks.notify("First thing");
    h.tasks.notify("Second thing");
    const ids = h.tasks.notifications().map((item) => String(item.id));

    const { html } = await dashboard.get("/");

    const fold = /<details class="fold notices">[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";
    expect(fold).toMatch(/<summary>2 notices, latest <time [^>]*>[^<]*<\/time><\/summary>/);
    expect(fold).toContain("First thing");
    expect(fold.split('action="/notifications/').length - 1).toBe(3);
    expect(fold).toContain('<button type="submit">Dismiss all 2</button>');
    for (const id of ids) {
      expect(fold).toContain(`<input type="hidden" name="id" value="${id}">`);
    }

    const response = await dashboard.post(
      "/notifications/dismiss-all",
      Object.fromEntries([["back", "/"]]),
    );
    expect(response.status).toBe(303);
    // A form that names no notice dismisses none.
    expect(h.tasks.notifications()).toHaveLength(2);
    const body = new URLSearchParams([["back", "/"], ...ids.map((id) => ["id", id])]);
    const all = await fetch(`${dashboard.base}/notifications/dismiss-all`, {
      method: "POST",
      headers: { cookie: dashboard.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "manual",
    });
    expect(all.headers.get("location")).toBe("/?notice=dismissed-all");
    expect(h.tasks.notifications()).toEqual([]);
  });

  it("shows an update under System with Update now and Details", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      version: () => ({ commit: "abcdef1234", behind: 4, command: "hephaestus update" }),
      updater: { start: () => undefined, status: () => ({ running: false }) },
    });

    const { html } = await dashboard.get("/");

    const system = /<h2>System<\/h2>[\s\S]*$/.exec(html)?.[0] ?? "";
    expect(system).toContain("Update available");
    expect(system).toContain("4 new commits on origin/main. Updating restarts the service.");
    expect(system).toMatch(
      /<form class="inline" method="post" action="\/update"><button type="submit">Update now<\/button><\/form>/,
    );
    expect(system).toContain('<a href="/update">Details</a>');
  });

  it("names a failed deploy under System, with Retry and Details", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      deploy: () => Promise.reject(new Error("push failed")),
    });
    const version = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "next",
      parentId: dashboard.store.list()[0]?.id ?? 1,
    });
    dashboard.store.approve(version.id);
    await dashboard.post(`/settings/versions/${String(version.id)}/deploy`, { back: "/" });
    await dashboard.deploysSettled();

    const { html } = await dashboard.get("/");

    const system = /<h2>System<\/h2>[\s\S]*$/.exec(html)?.[0] ?? "";
    expect(system).toContain(`Deploying v${String(version.id)} failed`);
    expect(system).toContain(`action="/settings/versions/${String(version.id)}/deploy"`);
    expect(system).toContain(`<a href="/settings/versions/${String(version.id)}">Details</a>`);
  });

  it("does not act on a form larger than it reads", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/factory/pause", {
      back: "/",
      junk: "x".repeat(MAX_FORM_BYTES),
    });

    expect(response.status).toBe(413);
    expect(await response.text()).toContain("The form is too large to read");
    expect(dashboard.h.pipeline.paused()).toBe(false);
  });

  it("reloads itself every 10 seconds", async () => {
    dashboard = await startDashboard(setUp());

    expect((await dashboard.get("/")).html).toContain(
      '<meta http-equiv="refresh" content="10;url=/">',
    );
  });

  it("shows no notice when the running-thread limit is reached", async () => {
    dashboard = await startDashboard();
    atOneThreadLimit(dashboard);
    runningTask(dashboard.h);
    expect(dashboard.h.pipeline.blockedBecause(undefined)).toMatch(/running factory threads/);

    const { html } = await dashboard.get("/");

    expect(html).not.toContain("No factory thread starts now");
    expect(html).not.toContain("running factory threads is reached");
  });

  it("opens with the paused callout, whose Resume is the one primary", async () => {
    dashboard = await startDashboard(setUp());

    const running = (await dashboard.get("/")).html;
    expect(running).toContain('action="/factory/pause"');
    expect(running).not.toContain("The factory is paused");
    const paused = await dashboard.post("/factory/pause", { back: "/" });
    expect(paused.status).toBe(303);
    expect(paused.headers.get("location")).toBe("/?notice=paused");
    expect(dashboard.h.pipeline.paused()).toBe(true);
    // The result of pausing and the standing state are one box, not two.
    for (const path of ["/?notice=paused", "/"]) {
      const html = (await dashboard.get(path)).html;
      expect(html.split("The factory is paused").length - 1).toBe(1);
      expect(html).toContain('<div class="box warn">');
      expect(html).toMatch(
        /<form class="inline" method="post" action="\/factory\/resume"><input type="hidden" name="back" value="\/"><button type="submit" class="primary">Resume<\/button><\/form>/,
      );
    }

    await dashboard.post("/factory/resume", { back: "/" });
    expect(dashboard.h.pipeline.paused()).toBe(false);
  });

  it("approves a merge at the head commit, and refuses a stale one", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);

    const stale = await dashboard.post(`/work/${String(task)}/approve-merge`, {
      headSha: "f".repeat(40),
      action: "merge",
      back: "/",
    });
    expect(stale.headers.get("location")).toBe("/?notice=merge-refused");
    expect(dashboard.h.tasks.get(task).stage).toBe("Escalated");

    const approved = await dashboard.post(`/work/${String(task)}/approve-merge`, {
      headSha: SHA,
      action: "merge",
      back: "/",
    });
    expect(approved.headers.get("location")).toBe("/?notice=merge-approved");
    expect(dashboard.h.tasks.get(task)).toMatchObject({ stage: "Merging", ownerApprovedSha: SHA });
  });

  it("sends a task to the lead and abandons one", async () => {
    dashboard = await startDashboard(setUp());
    const task = escalatedTask(dashboard.h);

    await dashboard.h.pipeline.escalateToOwner(task, "Decide on the CI change");
    const { html } = await dashboard.get("/");
    expect(html).toContain("Decide on the CI change");
    const version = String(dashboard.h.tasks.get(task).version);
    await dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "Split the CI change out",
      version,
    });
    expect(dashboard.h.tasks.get(task)).toMatchObject({
      escalatedTo: "lead",
      reason: "Split the CI change out",
    });
    // The escalation's notification does not bring the task back to Needs you.
    expect(dashboard.h.tasks.notifications().map((item) => item.kind)).toContain("escalation");
    expect((await dashboard.get("/")).html).not.toContain("needs you: ");

    const abandoned = await dashboard.post(`/work/${String(task)}/abandon`, {
      reason: "Not needed",
      version: String(dashboard.h.tasks.get(task).version),
    });
    expect(abandoned.headers.get("location")).toBe(`/work/${String(task)}?notice=abandoned`);
    expect(dashboard.h.tasks.get(task).stage).toBe("Abandoned");
  });

  it("says the PR already merged when sending its task to the lead settles the merge instead", async () => {
    dashboard = await startDashboard();
    const task = escalatedTask(dashboard.h);
    // Hephaestus merged PR 5, and the reply was lost.
    dashboard.h.github.prs.set(5, pr(5, SHA, { state: "MERGED", mergeSha: MERGE }));
    dashboard.h.github.ownMerges.add(MERGE);

    const response = await dashboard.post(`/work/${String(task)}/send-to-lead`, {
      note: "Start over",
      version: String(dashboard.h.tasks.get(task).version),
      back: "/",
    });
    expect(response.headers.get("location")).toBe("/?notice=merge-validating");
    expect(dashboard.h.tasks.get(task).stage).toBe("Merging");
  });

  it("shows only the setup steps until each is done, then hides them", async () => {
    dashboard = await startDashboard();
    escalatedTask(dashboard.h);
    const fresh = (await dashboard.get("/")).html;
    expect(fresh).toContain('<h1 id="page-title">Home</h1>');
    expect(fresh).toContain("<h2>Set up the factory</h2>");
    expect(fresh).toContain("2 of 6 done");
    // Projects and the deployed config are done; the first step left is the next one.
    expect(fresh.split('<li class="row done">').length - 1).toBe(2);
    expect(fresh).toContain(
      '<li class="row"><div class="main"><span class="title">1. Name the config repo</span><span class="subline">A private repo for config versions. Created if missing.</span></div><div class="aside"><a class="btn primary" href="/settings/versions">Name the repo</a></div></li>',
    );
    // Signing in waits for a worker, so its button is off and says why.
    expect(fresh).toContain(
      '<button type="button" disabled title="Add a worker first">Sign in</button>',
    );
    expect(fresh).toContain('<a class="btn" href="/settings/models/planning">Choose a model</a>');
    expect(fresh).toContain('<a href="/settings/chat">connect a chat</a>');
    // Only the steps show, even with a task waiting.
    expect(fresh).not.toContain("Needs you");
    expect(fresh).not.toContain("In progress");
    expect(fresh).not.toContain("<h2>System");
    await dashboard.close();

    dashboard = await startDashboard({ workers: [signInWorker()] });
    const blocked = (await dashboard.get("/")).html;
    expect(blocked).toContain("worker one: Sign in Claude.");
    await dashboard.close();

    dashboard = await startDashboard(setUp());
    const ready = (await dashboard.get("/")).html;
    expect(ready).not.toContain("Set up the factory");
    expect(ready).toContain('<h1 id="page-title">Home</h1>');
    await dashboard.close();

    // A routine redeploy leaves a signed-in worker not ready; its sign-in step stays done.
    dashboard = await startDashboard({
      ...setUp(),
      workers: [{ ...readyWorker(), ready: false, blocker: "Deploying version 2." }],
    });
    expect((await dashboard.get("/")).html).not.toContain("Set up the factory");
  });

  it("counts a check stopped by a usage limit as signed in and says the limit was reached", async () => {
    const limited: WorkerView = {
      ...readyWorker(),
      codex: "limited",
      ready: false,
      blocker:
        "Codex reached its provider's usage limit, so its check could not run. Hephaestus checks again at 09:00 UTC.",
      ownerStep: false,
    };
    dashboard = await startDashboard({ workers: [limited] });
    const html = (await dashboard.get("/")).html;
    expect(html).toMatch(SIGNED_IN);
    expect(html).not.toContain("Sign in Claude and Codex.");
    expect(html).toContain("worker one: usage limit reached");
    expect(html).toContain(
      "Codex reached its provider&#39;s usage limit, so its check could not run. Hephaestus checks again at 09:00 UTC.",
    );
    await dashboard.close();

    // Once setup is done, Home still says the limit was reached.
    dashboard = await startDashboard({ ...setUp(), workers: [limited] });
    const home = (await dashboard.get("/")).html;
    expect(home).toContain('<h1 id="page-title">Home</h1>');
    expect(home).toContain("worker one: usage limit reached");
    await dashboard.close();

    // A real missing sign-in on the other instance still leaves the step to do.
    dashboard = await startDashboard({
      workers: [{ ...limited, claude: "signed-out", blocker: "Sign in Claude.", ownerStep: true }],
    });
    const signedOut = (await dashboard.get("/")).html;
    expect(signedOut).not.toMatch(SIGNED_IN);
    expect(signedOut).toContain("worker one: Sign in Claude.");
    await dashboard.close();

    // A state the check could not settle is neither signed in nor a usage limit.
    dashboard = await startDashboard({
      workers: [{ ...limited, codex: "unknown", blocker: "Sign in Codex.", ownerStep: true }],
    });
    const unknown = (await dashboard.get("/")).html;
    expect(unknown).not.toMatch(SIGNED_IN);
    expect(unknown).not.toContain("usage limit reached");
  });

  it("groups workers that reached a usage limit with the same message into one notice", async () => {
    const limited = (environmentId: string, label: string): WorkerView => ({
      ...readyWorker(),
      environmentId,
      label,
      codex: "limited",
      ready: false,
      ownerStep: false,
    });
    const codexText =
      "Codex reached the provider&#39;s usage limit, so the sign-in check could not run. Hephaestus checks again on its own.";
    const boxes = (html: string): string[] =>
      [...html.matchAll(/<div class="box-title">.*?<span>([^<]*)<\/span>/g)]
        .map((match) => match[1] ?? "")
        .filter((title) => /usage limit reached/i.test(title));

    const claudeOnThree = {
      ...limited("w3", "worker three"),
      codex: "signed-in",
      claude: "limited",
    } as const;
    dashboard = await startDashboard({
      ...setUp(),
      workers: [
        limited("w1", "worker one"),
        claudeOnThree,
        { ...limited("w4", "worker four"), enabled: false },
        limited("w2", "worker two"),
      ],
    });
    const grouped = (await dashboard.get("/")).html;
    expect(boxes(grouped)).toEqual([
      "Usage limit reached: worker one, worker two",
      "worker three: usage limit reached",
    ]);
    expect(grouped.split(codexText).length - 1).toBe(1);
    expect(grouped).toContain(
      "Claude reached the provider&#39;s usage limit, so the sign-in check could not run.",
    );
    await dashboard.close();

    // The setup checklist groups them the same way.
    dashboard = await startDashboard({
      workers: [limited("w1", "worker one"), limited("w2", "worker two")],
    });
    const setup = (await dashboard.get("/")).html;
    expect(setup).toContain("<h2>Set up the factory</h2>");
    expect(boxes(setup)).toEqual(["Usage limit reached: worker one, worker two"]);
    await dashboard.close();

    // A worker whose limit cleared leaves the group, and the last one leaves no notice.
    dashboard = await startDashboard({
      ...setUp(),
      workers: [
        limited("w1", "worker one"),
        { ...readyWorker(), environmentId: "w2", label: "worker two" },
      ],
    });
    const one = (await dashboard.get("/")).html;
    expect(boxes(one)).toEqual(["worker one: usage limit reached"]);
    expect(one).toContain(codexText);
    await dashboard.close();

    dashboard = await startDashboard({
      ...setUp(),
      workers: [readyWorker(), { ...readyWorker(), environmentId: "w2", label: "worker two" }],
    });
    expect(boxes((await dashboard.get("/")).html)).toEqual([]);
  });

  it.each([
    ["Claude", "claude", "codex", "Codex"],
    ["Codex", "codex", "claude", "Claude"],
  ] as const)(
    "counts a worker as signed in once %s alone works, with the jobs left on their defaults",
    async (_name, provider, unused, unusedName) => {
      // The worker manager runs both jobs on the one provider the worker signed in.
      const only: WorkerView = {
        ...readyWorker(),
        [unused]: "signed-out",
        jobs: { implement: provider, review: provider },
      };
      dashboard = await startDashboard({ workers: [only] });
      const html = (await dashboard.get("/")).html;
      expect(html).toMatch(SIGNED_IN);
      expect(html).not.toContain(unusedName);
    },
  );

  it("still waits for a provider a job names, and names only the step needed", async () => {
    const document = sampleConfig();
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    // Review names Codex, so Claude alone does not finish the step.
    const claudeOnly: WorkerView = {
      ...readyWorker(),
      codex: "signed-out",
      jobs: { implement: "claude", review: "codex" },
      ready: false,
      blocker: undefined,
    };
    dashboard = await startDashboard({ workers: [claudeOnly] });
    const named = dashboard.store.createVersion({
      document,
      author: "t",
      message: "",
      parentId: 1,
    });
    dashboard.store.approve(named.id);
    dashboard.store.markDeployed(named.id);
    const html = (await dashboard.get("/")).html;
    expect(html).not.toMatch(SIGNED_IN);
    expect(html).toContain("Sign in Codex.");
    expect(html).not.toContain("Sign in Claude");
  });

  it("names only the provider a job names while nothing is signed in", async () => {
    const document = sampleConfig();
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    dashboard = await startDashboard({ workers: [{ ...signInWorker(), blocker: undefined }] });
    const named = dashboard.store.createVersion({
      document,
      author: "t",
      message: "",
      parentId: 1,
    });
    dashboard.store.approve(named.id);
    dashboard.store.markDeployed(named.id);
    const html = (await dashboard.get("/")).html;
    expect(html).toContain("Sign in Codex.");
    expect(html).not.toContain("Sign in Claude");
  });

  it("asks for either provider before any worker is added", async () => {
    dashboard = await startDashboard({ workers: [] });
    const html = (await dashboard.get("/")).html;
    expect(html).toContain("Sign in Claude or Codex.");
    expect(html).not.toContain("Sign in .");
  });

  it("asks for either provider before any is signed in", async () => {
    dashboard = await startDashboard({ workers: [{ ...signInWorker(), blocker: undefined }] });
    const html = (await dashboard.get("/")).html;
    expect(html).not.toMatch(SIGNED_IN);
    expect(html).toContain("Sign in Claude or Codex.");
    expect(html).not.toContain("Sign in Claude and Codex.");
  });

  it("dismisses a notification", async () => {
    dashboard = await startDashboard();
    dashboard.h.tasks.notify("Something happened");
    const [first] = dashboard.h.tasks.notifications();

    await dashboard.post(`/notifications/${String(first?.id)}/dismiss`, { back: "/" });

    expect(dashboard.h.tasks.notifications()).toEqual([]);
  });

  it("shows the store error banner and turns actions off when the store cannot be read", async () => {
    dashboard = await startDashboard();
    escalatedTask(dashboard.h);
    dashboard.h.db.close();

    const { status, html } = await dashboard.get("/");

    expect(status).toBe(200);
    expect(html).toContain("Hephaestus could not read its store");
    expect(html).not.toContain("database connection is not open");
    expect(html).not.toContain('action="/factory/pause"');
    expect(html).toContain("Tasks could not be read.");
    expect(html).not.toContain("approve-merge");
  });

  it("shows the T3 error banner without upstream text", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      environments: { environments: () => Promise.reject(new Error("401 Bearer secret-token")) },
    });

    const { html } = await dashboard.get("/");

    expect(html).toContain("T3 could not be reached");
    expect(html).not.toContain("secret-token");
  });

  it("shows T3 sections as loading and refreshes while T3 has not answered", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      environments: { environments: () => new Promise(() => undefined) },
      t3WaitMs: 20,
    });

    const { status, html } = await dashboard.get("/");

    expect(status).toBe(200);
    expect(html).toContain('<meta http-equiv="refresh" content="5;url=/">');
    expect(html).toContain("Checking T3 links...");
    // With T3 unread the page cannot count what needs the owner.
    expect(html).toContain("<h2>Needs you</h2>");
  });

  it("refuses actions from another origin", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/factory/pause`, {
      method: "POST",
      headers: { cookie: dashboard.cookie, origin: "http://evil.example" },
      redirect: "manual",
    });

    expect(response.status).toBe(403);
    expect(dashboard.h.pipeline.paused()).toBe(false);
  });
});
