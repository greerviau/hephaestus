import { afterEach, describe, expect, it } from "vitest";
import type { WorkerView } from "../../src/workers/manager.js";
import { MERGE, SHA, implementResult, pr, reviewResult } from "../factory/harness.js";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { sampleConfig } from "../config/fixtures.js";
import {
  atOneThreadLimit,
  escalatedTask,
  externalIssue,
  linked,
  runningTask,
  startDashboard,
  type Dashboard,
  type DashboardOptions,
} from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function signInWorker(): WorkerView {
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
    claude: "unknown",
    codex: "unknown",
    runnable: [],
    jobs: { implement: "claude", review: "codex" },
    ready: false,
    blocker: "Sign in Claude.",
    ownerStep: true,
  };
}

function readyWorker(): WorkerView {
  return {
    ...signInWorker(),
    claude: "signed-in",
    codex: "signed-in",
    ready: true,
    blocker: undefined,
    ownerStep: false,
  };
}

/** A factory with every setup step done, so Home shows its sections and not the checklist. */
function setUp(): DashboardOptions {
  return {
    configRepo: "octo/hephaestus-config",
    hermesModel: "claude-sonnet-5",
    workers: [readyWorker()],
  };
}

/** The page as the owner sees it with the sidebar's project picker set to `repo`. */
async function getFor(running: Dashboard, repo: string): Promise<string> {
  const response = await fetch(`${running.base}/`, {
    headers: { cookie: `${running.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` },
  });
  return response.text();
}

describe("Home", () => {
  it("counts and lists everything that needs the owner, each with its kind and actions", async () => {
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
    // Escalated task, the outside issues' one row, proposal, expiring link, worker sign-in, notification.
    expect(html).toContain('<h2>Needs you<span class="n">6</span></h2>');
    for (const kind of ["merge", "triage", "proposal", "worker", "notice"]) {
      expect(html).toContain(`<span class="kind">${kind}</span>`);
    }
    expect(html).toContain("#7 Fix &lt;the&gt; parser");
    expect(html).toContain("The PR touches .github/workflows/ci.yml");
    expect(html).toContain(`action="/work/${String(task)}/approve-merge"`);
    expect(html).toContain(`name="headSha" value="${SHA}"`);
    expect(html).toContain("Merge PR #5 at 1111111");
    // An action that needs typed text is a page of its own: this page reloads.
    expect(html).toContain(`href="/work/${String(task)}/lead?back=%2F"`);
    expect(html).toContain(`href="/work/${String(task)}/abandon?back=%2F"`);
    expect(html).not.toContain('type="text"');
    // Outside issues are decided on Triage: Home sums them up in one row.
    expect(html).toContain('<a class="title" href="/triage">1 issue waits for triage</a>');
    expect(html).not.toContain("Crash on &lt;empty&gt; input");
    expect(html).not.toContain('action="/work/issues/admit"');
    expect(html).toContain("Proposal v2: Tighten the review skill");
    expect(html).toContain('href="/proposals/2"');
    expect(html).toContain("worker one: the T3 link expires in 3 days");
    expect(html).toContain("Sign in Claude.");
    expect(html).toContain('href="/workers"');
    expect(html).toContain("Reverted PR #9 in octo/app");
    expect(html).toContain("/dismiss");
    for (const old of ["/environments", "/improvement", "/pipeline", "/settings", "/messaging"]) {
      expect(html).not.toContain(`href="${old}`);
    }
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

    expect(html).toContain('<span class="kind">merge</span>');
    expect(html).toContain(
      "the PR declares deploy requirements: Set the CACHE_URL secret; Start a Redis service",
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

    expect(html).toContain('<h2>Needs you<span class="n">1</span></h2>');
    expect(html).toContain('<span class="kind">task</span>');
    expect(html).not.toContain("approve-merge");
    expect(html).toContain(`<a class="btn primary" href="/work/${String(id)}/lead?back=%2F">`);
    expect(html).toContain(`href="/work/${String(id)}/abandon?back=%2F"`);
  });

  it("shows tasks in progress with their running threads, and the latest finished ones", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    const running = runningTask(h);
    const done = h.tasks.create({ repo: "octo/app", issueNumber: 10, title: "Shipped work" }).id;
    h.tasks.transition(done, "Abandoned", "not needed");

    const { html } = await dashboard.get("/");

    expect(html).toContain('<h2>Needs you<span class="n">0</span></h2>');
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
    expect(html).toContain("Nothing needs you. The factory asks here when it does.");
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
    expect(all).toContain('<h2>Needs you<span class="n">3</span></h2>');

    const filtered = await getFor(dashboard, "octo/app");
    expect(filtered).toContain("#7 Fix &lt;the&gt; parser");
    expect(filtered).toContain("#8 Add a cache");
    expect(filtered).not.toContain("#3 Elsewhere");
    expect(filtered).not.toContain("#4 Dropped");
    expect(filtered).not.toContain("#5 Their call");
    expect(filtered).toContain("Something factory-wide happened");
    expect(filtered).toContain('<h2>Needs you<span class="n">2</span></h2>');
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
    expect(mine).toContain('<h2>Needs you<span class="n">2</span></h2>');
    // The outside issue is counted on Triage, not on Home.
    expect(mine).toContain('<span class="count">1<span class="sr-only"> need you</span></span>');
    expect(mine).toContain('<span class="count">1<span class="sr-only"> wait</span></span>');
  });

  it("counts a design survey finding in Home's Triage row", async () => {
    dashboard = await startDashboard(setUp());
    await dashboard.h.intake.fileFinding(
      "octo/app",
      "Branch name built twice",
      "## Problem\n\nTwo modules build it.\n\n## Acceptance criteria\n\n1. One module builds it.",
    );

    const { html } = await dashboard.get("/");

    expect(html).toContain('<a class="title" href="/triage">1 issue waits for triage</a>');
  });

  it("leaves out a notification about another project's task, on Home and in the sidebar", async () => {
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
    expect(all).toContain('<h2>Needs you<span class="n">3</span></h2>');

    const filtered = await getFor(dashboard, "octo/app");
    expect(filtered).not.toContain("Reverted PR #4 in octo/other");
    expect(filtered).toContain("Reverted PR #2 in octo/app");
    expect(filtered).toContain("Something factory-wide happened");
    expect(filtered).toContain('<h2>Needs you<span class="n">2</span></h2>');
    expect(filtered).toMatch(
      /<span class="count">2<span class="sr-only"> need you<\/span><\/span>/,
    );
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

  it("says the factory is paused and offers to resume it", async () => {
    dashboard = await startDashboard();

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
      expect(html).toContain("Resume factory");
      expect(html).toContain('action="/factory/resume"');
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
    dashboard = await startDashboard();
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

  it("shows the setup steps until each is done, then hides them", async () => {
    dashboard = await startDashboard();
    const fresh = (await dashboard.get("/")).html;
    expect(fresh).toContain('<h1 id="page-title">Set up the factory</h1>');
    expect(fresh).not.toContain('<p class="sub">');
    expect(fresh).toContain("2 of 6 steps done.");
    expect(fresh).toContain('<ol class="setup">');
    // Projects and the deployed config are done; the first step left is the next one.
    expect(fresh.split('<li class="done">').length - 1).toBe(2);
    expect(fresh).toContain(
      '<li class="next"><div><strong>Name the config repo</strong><span class="subline">A private repo for config versions. Created if missing.</span></div><a class="btn primary" href="/config">Open config</a></li>',
    );
    expect(fresh).toContain('<a class="btn" href="/workers">Open workers</a>');
    expect(fresh).toContain('<a class="btn" href="/config/models/planning">Open models</a>');
    expect(fresh).toContain('<a href="/chat">connect a chat</a>');
    // Nothing waits and no task exists yet, so the checklist is the whole page.
    expect(fresh).not.toContain("Needs you");
    expect(fresh).not.toContain("In progress");
    await dashboard.close();

    dashboard = await startDashboard({ workers: [signInWorker()] });
    const blocked = (await dashboard.get("/")).html;
    expect(blocked).toContain("worker one: Sign in Claude.");
    // A step the owner must take shows under the checklist too.
    expect(blocked).toContain("Needs you");
    await dashboard.close();

    dashboard = await startDashboard({
      configRepo: "octo/hephaestus-config",
      hermesModel: "claude-sonnet-5",
      workers: [readyWorker()],
    });
    const ready = (await dashboard.get("/")).html;
    expect(ready).not.toContain("Set up the factory");
    expect(ready).toContain('<h1 id="page-title">Home</h1>');
    await dashboard.close();

    // A routine redeploy leaves a signed-in worker not ready; its sign-in step stays done.
    dashboard = await startDashboard({
      configRepo: "octo/hephaestus-config",
      hermesModel: "claude-sonnet-5",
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
    expect(html).toContain('<li class="done"><div><strong>Sign the worker in</strong>');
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
    expect(signedOut).not.toContain('<li class="done"><div><strong>Sign the worker in</strong>');
    expect(signedOut).toContain("worker one: Sign in Claude.");
    await dashboard.close();

    // A state the check could not settle is neither signed in nor a usage limit.
    dashboard = await startDashboard({
      workers: [{ ...limited, codex: "unknown", blocker: "Sign in Codex.", ownerStep: true }],
    });
    const unknown = (await dashboard.get("/")).html;
    expect(unknown).not.toContain('<li class="done"><div><strong>Sign the worker in</strong>');
    expect(unknown).not.toContain("usage limit reached");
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
      expect(html).toContain('<li class="done"><div><strong>Sign the worker in</strong>');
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
    expect(html).not.toContain('<li class="done"><div><strong>Sign the worker in</strong>');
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
    expect(html).not.toContain('<li class="done"><div><strong>Sign the worker in</strong>');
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
