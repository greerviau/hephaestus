import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { STYLESHEET } from "../../src/web/style.js";
import { TRIAGE_SCRIPT_PATH } from "../../src/web/triage.js";
import { deployConfig, sampleConfig } from "../config/fixtures.js";
import type { Harness } from "../factory/harness.js";
import { NOW, setUp, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const HOUR = 3_600_000;

/** Opens an outside issue on GitHub and lets intake record it `hoursAgo` before the page's clock. */
async function outside(
  h: Harness,
  number: number,
  hoursAgo: number,
  text: { title?: string; body?: string; author?: string } = {},
): Promise<void> {
  h.github.issues.set(number, {
    number,
    title: text.title ?? `Issue ${String(number)}`,
    body: text.body ?? `Body of ${String(number)}`,
    author: text.author ?? "stranger",
    state: "OPEN",
  });
  h.setClock(NOW - hoursAgo * HOUR);
  await h.intake.poll();
  h.setClock(NOW);
}

const key = (number: number, repo = "octo/app"): string =>
  encodeURIComponent(`${repo}#${String(number)}`);

/** Posts a form whose fields may repeat, without following the redirect. */
function postForm(running: Dashboard, path: string, fields: [string, string][]): Promise<Response> {
  return fetch(`${running.base}${path}`, {
    method: "POST",
    headers: { cookie: running.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

/** The issue numbers in the list, in order. */
function listed(html: string): number[] {
  return [
    ...html.matchAll(
      /data-triage-row[^>]*><span class="tl"><span class="t"><span class="num">#(\d+)</g,
    ),
  ].map((match) => Number(match[1]));
}

/** The detail pane's HTML. */
function detail(html: string): string {
  const start = html.indexOf('<section class="tri-detail"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

const FINDING =
  "## Problem\n\nTwo modules build the branch name.\n\n## Acceptance criteria\n\n1. One module builds it.";

describe("Triage", () => {
  it("lists an audit finding that waits for the owner, labeled with its audit", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await outside(h, 42, 5, { author: "stranger" });
    const finding = await h.intake.fileFinding(
      "octo/app",
      "Design drift",
      "Branch name built twice",
      FINDING,
    );

    const { html } = await dashboard.get(`/triage?issue=${key(finding.number)}`);

    expect(listed(html)).toEqual([42, finding.number]);
    const row = html.slice(html.indexOf(`#${String(finding.number)}<`));
    expect(row.slice(0, row.indexOf("</a>"))).toContain("<span>Design drift audit</span>");
    expect(detail(html)).toContain("<span>found by the Design drift audit</span>");
  });

  it("lists only outside issues that wait for the owner, oldest first, with the first one open", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await outside(h, 43, 1, { title: "Newer" });
    await outside(h, 42, 5, {
      title: "Crash on <empty> input",
      body: "Steps:\n1. Type <script>alert(1)</script>",
    });
    await outside(h, 45, 3);
    await h.intake.reject("octo/app", 45);
    await outside(h, 46, 2, { title: "Closed on GitHub" });
    h.github.issues.set(46, {
      number: 46,
      title: "Closed on GitHub",
      body: "",
      author: "stranger",
      state: "CLOSED",
    });
    await h.intake.poll();
    await h.intake.fileIssue("owner", "octo/app", "Filed by the factory", "Body");

    const { status, html } = await dashboard.get("/triage");

    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Triage</h1>');
    // A list page: no line under the title.
    expect(html).not.toContain('class="sub"');
    expect(listed(html)).toEqual([42, 43]);
    const pane = detail(html);
    expect(pane).toContain("#42</span>Crash on &lt;empty&gt; input");
    expect(pane).toContain(
      '<div class="issue-body"><p>Steps:</p><ol><li>Type &lt;script&gt;alert(1)&lt;/script&gt;</li></ol></div>',
    );
    expect(pane).toContain("<span>stranger</span>");
    expect(pane).toContain('href="https://github.com/octo/app/issues/42"');
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain(`<script src="${TRIAGE_SCRIPT_PATH}" defer></script>`);
  });

  it("sorts newest first when asked, and keeps the sort on each row's link", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);

    const { html } = await dashboard.get("/triage?sort=new");

    expect(listed(html)).toEqual([43, 42]);
    expect(html).toContain('<option value="new" selected>Newest first</option>');
    expect(html).toContain(`href="/triage?sort=new&amp;issue=${key(42)}"`);
  });

  it("shows the issue's Markdown formatted, without its raw marks", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5, {
      body: "## Problem\n\n- Top\n  - Nested `factory_threads`\n\n**Admit** it.",
    });

    const pane = detail((await dashboard.get("/triage")).html);

    expect(pane).toContain(
      '<div class="issue-body"><h5>Problem</h5><ul><li>Top<ul><li>Nested <code>factory_threads</code></li></ul></li></ul><p><strong>Admit</strong> it.</p></div>',
    );
    expect(pane).not.toContain("## Problem");
    expect(pane).not.toContain("`");
  });

  it("opens the issue a row links to, with a way back to the list on a phone", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1, { body: "The second body" });

    const { html } = await dashboard.get(`/triage?issue=${key(43)}`);

    expect(detail(html)).toContain("The second body");
    expect(html).toContain(`aria-current="true" href="/triage?issue=${key(43)}"`);
    // On a phone the open issue replaces the list, and Back returns to it.
    expect(html).toContain('<div class="tri open"');
    expect(html).toContain('<a class="back btn" href="/triage">');
    // Without an issue named, a phone shows the list.
    expect((await dashboard.get("/triage")).html).toContain('<div class="tri"');
  });

  it("says where outside issues come from when none wait", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/triage");

    expect(html).toContain(
      "Issues opened on GitHub outside Hephaestus, and the findings of a project's audits, land here for you to admit or reject. Hephaestus checks each project for new issues every two minutes.",
    );
    expect(html).not.toContain('class="tri');
  });

  it("narrows the list to the project the sidebar picker is set to", async () => {
    dashboard = await startDashboard();
    const document = sampleConfig();
    document.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    deployConfig(dashboard.store, document);
    await outside(dashboard.h, 42, 5);

    const response = await fetch(`${dashboard.base}/triage`, {
      headers: {
        cookie: `${dashboard.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent("octo/site")}`,
      },
    });
    const html = await response.text();

    expect(listed(html)).toEqual([]);
    expect(html).toContain("Issues opened on GitHub outside Hephaestus, and the findings");
  });

  it("puts Triage in the sidebar with the count of issues that wait", async () => {
    dashboard = await startDashboard(setUp());
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);

    const { html } = await dashboard.get("/work");

    expect(html).toContain(
      '<a href="/triage"><span class="lbl">Triage</span><span class="count">2<span class="sr-only"> wait</span></span></a>',
    );
    // Home's own count leaves them out: they have a count of their own.
    expect(html).not.toContain("need you</span>");
  });
});

describe("Triage with issue trees", () => {
  /** Issue 1 holds 2, which holds 3, and octo/other#6, which is in no factory project. */
  async function tree(h: Harness): Promise<void> {
    h.setClock(NOW - 5 * HOUR);
    h.github.add({ number: 1, title: "Epic", body: "The goal." });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    h.github.add({ number: 9, title: "Standalone" });
    await h.intake.poll();
    h.setClock(NOW);
  }

  /** Each row of the list as its depth and issue key, in order. */
  function rows(html: string): string[] {
    return [
      ...html.matchAll(
        /<li class="q[^"]*" data-depth="(\d+)" data-key="([^"]+)">([\s\S]*?)<\/li>/g,
      ),
    ].map(
      (match) =>
        `${match[1] ?? ""} ${match[2] ?? ""}${(match[3] ?? "").includes("Listed on its own") ? " listed" : ""}`,
    );
  }

  it("shows a waiting tree as one entry, each sub-issue nested under its parent", async () => {
    dashboard = await startDashboard();
    await tree(dashboard.h);

    const { html } = await dashboard.get("/triage");
    expect(rows(html)).toEqual([
      "0 octo/app#1",
      "1 octo/app#2",
      "2 octo/app#3",
      "1 octo/other#6",
      "0 octo/app#9",
    ]);
    // The open container issue says what its buttons do to the tree.
    expect(detail(html)).toContain("Admit #1 and its tree");
    expect(detail(html)).toContain("Reject #1 and its tree");
  });

  it("names the parent of each waiting sub-issue in its row", async () => {
    dashboard = await startDashboard();
    await tree(dashboard.h);

    const { html } = await dashboard.get("/triage");
    const row = (issue: string): string =>
      /<li class="q[^"]*" data-depth="\d+" data-key="([^"]+)">([\s\S]*?)<\/li>/g.exec(
        html.slice(html.indexOf(`data-key="${issue}"`) - 60),
      )?.[2] ?? "";
    expect(row("octo/app#2")).toContain('<span class="m"><span>sub-issue of #1</span>');
    expect(row("octo/app#3")).toContain('<span class="m"><span>sub-issue of #2</span>');
    expect(row("octo/app#1")).not.toContain("sub-issue of");
  });

  it("marks a sub-issue in a repo that is not a factory project as not workable, with no Admit", async () => {
    dashboard = await startDashboard();
    await tree(dashboard.h);

    const { html } = await dashboard.get("/triage");
    const row =
      /<li class="q[^"]*" data-depth="1" data-key="octo\/other#6"[\s\S]*?<\/li>/.exec(html)?.[0] ??
      "";
    expect(row).toContain("Not workable");
    expect(row).toContain("Outside part");
    expect(row).not.toContain('name="pick"');
    expect(row).not.toContain("data-triage-row");
    // It has no pane of its own: naming it opens the first issue instead.
    const opened = await dashboard.get(`/triage?issue=${key(6, "octo/other")}`);
    expect(detail(opened.html)).toContain("Admit #1 and its tree");
  });

  it("opens a nested sub-issue that waits in its own pane, with buttons for its own tree", async () => {
    dashboard = await startDashboard();
    await tree(dashboard.h);

    const { html } = await dashboard.get(`/triage?issue=${key(2)}`);
    expect(detail(html)).toContain("Admit #2 and its tree");
    expect(html).toContain(`aria-current="true" href="/triage?issue=${key(2)}"`);
  });

  it("lists an issue under a sub-issue in a repo that is not a factory project once, as its own tree", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await tree(h);
    h.github.add({ number: 7, title: "Under outside", parent: { repo: "octo/other", number: 6 } });
    await h.intake.poll();

    const { html } = await dashboard.get("/triage");
    expect(rows(html).filter((row) => row.startsWith("0 octo/app#7"))).toEqual(["0 octo/app#7"]);
    expect(rows(html)).toContain("2 octo/app#7 listed");
  });

  it("opens a waiting sub-issue in another project while the picker is set to the top issue's", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    const document = sampleConfig();
    document.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    deployConfig(dashboard.store, document);
    h.config.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    h.github.add({ number: 1, title: "Epic" });
    h.github.addIn("octo/site", { number: 20, title: "Site part", parent: 1 });
    await h.intake.poll();

    const response = await fetch(`${dashboard.base}/triage?issue=${key(20, "octo/site")}`, {
      headers: {
        cookie: `${dashboard.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent("octo/app")}`,
      },
    });
    const html = await response.text();
    expect(rows(html)).toEqual(["0 octo/app#1", "1 octo/site#20"]);
    expect(detail(html)).toContain("Site part");
  });

  it("admits the whole tree from its top issue, and the tree leaves the list", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await tree(h);

    const response = await postForm(dashboard, "/triage/admit", [
      ["issue", "octo/app#1"],
      ["back", "/triage"],
    ]);
    await dashboard.admissionsSettled();
    expect(response.status).toBe(303);
    expect(h.tasks.list().map((task) => task.issueNumber)).toEqual([3]);
    const { html } = await dashboard.get("/triage");
    expect(rows(html)).toEqual(["0 octo/app#9"]);
  });

  it("acts on a nested sub-issue's own tree only", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await tree(h);
    h.github.add({ number: 4, title: "Other part", parent: 1 });
    await h.intake.poll();

    await postForm(dashboard, "/triage/admit", [
      ["issue", "octo/app#2"],
      ["back", "/triage"],
    ]);
    await dashboard.admissionsSettled();
    expect(h.intake.issue("octo/app", 3)?.state).toBe("admitted");
    expect(h.intake.issue("octo/app", 1)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 4)?.state).toBe("awaiting-owner");

    await postForm(dashboard, "/triage/reject", [
      ["issue", "octo/app#4"],
      ["back", "/triage"],
    ]);
    expect(h.intake.issue("octo/app", 4)?.state).toBe("rejected");
    expect(h.intake.issue("octo/app", 1)?.state).toBe("awaiting-owner");
    const { html } = await dashboard.get("/triage");
    expect(rows(html)[0]).toBe("0 octo/app#1");
    expect(html).toContain("Admitted");
  });

  it("treats a selected top issue as its whole tree in the bulk actions", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    await tree(h);

    // Picking the top and a sub-issue under it rejects the tree once, with nothing refused.
    const response = await postForm(dashboard, "/triage/reject", [
      ["issue", "octo/app#1"],
      ["issue", "octo/app#3"],
      ["reason", "Not now."],
      ["comment", "1"],
    ]);
    expect(response.headers.get("location")).toBe("/triage?notice=rejected-several");
    for (const number of [1, 2, 3]) {
      expect(h.intake.issue("octo/app", number)?.state).toBe("rejected");
    }
    expect(h.github.comments.map((comment) => comment.number)).toEqual([1]);

    h.github.add({ number: 11, title: "Epic two" });
    h.github.add({ number: 12, title: "Part two", parent: 11 });
    await h.intake.poll();
    // The sub-issue picked with its top issue goes with the tree, and only the top is admitted.
    const admitted: string[] = [];
    const approve = h.intake.approve.bind(h.intake);
    h.intake.approve = (repo, number) => {
      admitted.push(`${repo}#${String(number)}`);
      return approve(repo, number);
    };
    await postForm(dashboard, "/triage/admit", [
      ["pick", "octo/app#11"],
      ["pick", "octo/app#12"],
      ["pick", "octo/app#9"],
      ["back", "/triage"],
    ]);
    await dashboard.admissionsSettled();
    expect(
      h.tasks
        .list()
        .map((task) => task.issueNumber)
        .sort(),
    ).toEqual([12, 9]);
    expect(admitted.sort()).toEqual(["octo/app#11", "octo/app#9"]);
  });

  it("counts each tree once", async () => {
    dashboard = await startDashboard(setUp());
    await tree(dashboard.h);

    const { html } = await dashboard.get("/work");
    expect(html).toContain(
      '<a href="/triage"><span class="lbl">Triage</span><span class="count">2<span class="sr-only"> wait</span></span></a>',
    );
    const home = await dashboard.get("/");
    expect(home.html).toContain('<h2>Triage<span class="n you">2</span></h2>');
  });
});

describe("Triage after a project is removed", () => {
  const SITE = { policy: { preset: "standard" as const, overrides: {} } };

  /** Sets the factory's projects, in the deployed config and in the one intake reads. */
  function projects(running: Dashboard, repos: readonly string[]): void {
    const document = sampleConfig();
    for (const repo of repos) document.projects[repo] = structuredClone(SITE);
    deployConfig(running.store, document);
    for (const repo of repos) running.h.config.projects[repo] = structuredClone(SITE);
    if (!repos.includes("octo/site")) delete running.h.config.projects["octo/site"];
  }

  it("leaves its issues out of the list, the counts, and Home, and lists them again once it is back", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    projects(dashboard, ["octo/site"]);
    await outside(h, 42, 5);
    h.github.addIn("octo/site", { number: 20, title: "Site issue" });
    h.github.addIn("octo/site", { number: 21, title: "Other site issue" });
    await h.intake.poll();
    expect(new Set(listed((await dashboard.get("/triage")).html))).toEqual(new Set([20, 21, 42]));

    projects(dashboard, []);
    const triage = (await dashboard.get("/triage")).html;
    const home = (await dashboard.get("/")).html;
    const work = (await dashboard.get("/work?tab=needs")).html;

    expect(new Set(listed(triage))).toEqual(new Set([42]));
    expect(triage).not.toContain("Site issue");
    expect(triage).toContain('All<span class="muted">&nbsp;1</span>');
    expect(triage).toContain(
      '<a href="/triage" aria-current="page"><span class="lbl">Triage</span><span class="count">1<span class="sr-only"> wait</span></span></a>',
    );
    expect(triage).not.toContain('value="octo/site"');
    expect(home).toContain('<h2>Triage<span class="n you">1</span></h2>');
    expect(work).toContain('<span class="grow">1 issue waits in Triage.</span>');

    projects(dashboard, ["octo/site"]);
    expect(new Set(listed((await dashboard.get("/triage")).html))).toEqual(new Set([20, 21, 42]));
  });

  it("shows a removed project's sub-issue in a remaining project's tree as not workable", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    projects(dashboard, ["octo/site"]);
    await outside(h, 42, 5);
    h.github.addIn("octo/site", { number: 20, title: "Site part", parent: 42 });
    await h.intake.poll();

    projects(dashboard, []);
    const triage = (await dashboard.get("/triage")).html;

    expect(new Set(listed(triage))).toEqual(new Set([42]));
    const row =
      /<li class="q[^"]*" data-depth="1" data-key="octo\/site#20"[\s\S]*?<\/li>/.exec(
        triage,
      )?.[0] ?? "";
    expect(row).toContain("Not workable");
    expect(row).not.toContain('name="pick"');
  });

  it("lists an issue under a removed project's container once, as its own tree", async () => {
    dashboard = await startDashboard(setUp());
    const { h } = dashboard;
    projects(dashboard, ["octo/site"]);
    h.github.add({ number: 1, title: "Root" });
    h.github.addIn("octo/site", { number: 20, title: "Middle", parent: 1 });
    h.github.add({ number: 3, title: "Leaf", parent: { repo: "octo/site", number: 20 } });
    await h.intake.poll();

    projects(dashboard, []);
    const triage = (await dashboard.get("/triage")).html;

    expect(listed(triage).filter((number) => number === 3)).toEqual([3]);
    expect(triage).toMatch(/data-key="octo\/app#3">[\s\S]*?Listed on its own/);
  });
});

describe("Home with outside issues", () => {
  it("shows a Triage section with the count and a Triage issues button, and no issue rows", async () => {
    dashboard = await startDashboard(setUp());
    await outside(dashboard.h, 42, 5, { title: "Crash on input" });
    await outside(dashboard.h, 43, 1);

    const { html } = await dashboard.get("/");

    expect(html).toContain('<h2>Triage<span class="n you">2</span></h2>');
    expect(html).toContain('<a class="btn" href="/triage">Triage issues</a>');
    // Outside issues count under Triage only, so Needs you has nothing.
    expect(html).toContain("<h2>Needs you</h2>");
    expect(html).not.toContain("Crash on input");
    expect(html).not.toContain('action="/work/issues/admit"');
  });

  it("keeps a factory-filed issue whose project was removed as a row of its own", async () => {
    dashboard = await startDashboard(setUp());
    await outside(dashboard.h, 42, 5);
    dashboard.h.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
         VALUES ('octo/gone', 9, 'Filed for a removed project', 'hephaestus', 'factory', 'owner', 'awaiting-owner', 'x', 'x')`,
      )
      .run();

    const home = (await dashboard.get("/")).html;
    const triage = (await dashboard.get("/triage")).html;

    expect(home).toContain("#9 Filed for a removed project");
    expect(home).toContain('<div class="ghead">Filed issues, project removed</div>');
    expect(home).toContain('<h2>Needs you<span class="n you">1</span></h2>');
    expect(listed(triage)).toEqual([42]);
  });

  it("names one issue in the singular while suggestions are off", async () => {
    dashboard = await startDashboard(setUp());
    const config = sampleConfig();
    config.factory.suggestions = false;
    deployConfig(dashboard.store, config);
    await outside(dashboard.h, 42, 5);

    const { html } = await dashboard.get("/");

    expect(html).toContain('<span class="sm">1 issue waits for triage.</span>');
  });
});

describe("Triage actions", () => {
  it("admits the open issue in the background and moves on to the next", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);

    const { html } = await dashboard.get("/triage");
    const pane = detail(html);
    expect(pane).toContain('action="/triage/admit"');
    expect(pane).toContain("data-triage-admit");
    expect(pane).toContain(`name="issue" value="octo/app#42"`);
    expect(pane).toContain(`name="back" value="/triage?issue=${key(43)}"`);

    const response = await dashboard.post("/triage/admit", {
      issue: "octo/app#42",
      back: `/triage?issue=${key(43)}`,
    });
    await dashboard.admissionsSettled();

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toMatch(/^\/triage\?issue=octo%2Fapp%2343&notice=/);
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("admitted");
    expect(listed((await dashboard.get("/triage")).html)).toEqual([43]);
  });

  it("shows an issue as admitting, with no buttons, while its admission runs", async () => {
    dashboard = await startDashboard({ admitWaitMs: 0 });
    await outside(dashboard.h, 42, 5);
    let release: () => void = () => undefined;
    const issue = dashboard.h.github.issue.bind(dashboard.h.github);
    dashboard.h.github.issue = async (repo, number) => {
      await new Promise<void>((resolve) => (release = resolve));
      return issue(repo, number);
    };

    await dashboard.post("/triage/admit", { issue: "octo/app#42", back: "/triage" });
    const { html } = await dashboard.get("/triage");
    release();
    await dashboard.admissionsSettled();

    expect(html).toContain("Admitting #42");
    expect(detail(html)).not.toContain('action="/triage/admit"');
  });

  it("admits every selected issue together", async () => {
    dashboard = await startDashboard();
    for (const [number, hours] of [
      [42, 5],
      [43, 3],
      [44, 1],
    ] as const) {
      await outside(dashboard.h, number, hours);
    }

    const { html } = await dashboard.get("/triage");
    expect(html).toContain(
      '<form id="triage-picks" method="post" action="/triage/admit" data-triage-clears>',
    );
    expect(html).toContain('name="pick" value="octo/app#42" form="triage-picks"');

    const body = new URLSearchParams([
      ["pick", "octo/app#42"],
      ["pick", "octo/app#44"],
      ["back", "/triage"],
    ]);
    const response = await fetch(`${dashboard.base}/triage/admit`, {
      method: "POST",
      headers: {
        cookie: dashboard.cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      redirect: "manual",
    });
    await dashboard.admissionsSettled();

    expect(response.status).toBe(303);
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("admitted");
    expect(dashboard.h.intake.issue("octo/app", 43)?.state).toBe("awaiting-owner");
    expect(dashboard.h.intake.issue("octo/app", 44)?.state).toBe("admitted");
  });

  it("marks each issue whose admission failed when others in the selection were admitted", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);
    const { h } = dashboard;
    const read = h.github.issue.bind(h.github);
    h.github.issue = (repo, number) =>
      number === 43 ? Promise.reject(new Error("HTTP 502")) : read(repo, number);

    const response = await postForm(dashboard, "/triage/admit", [
      ["pick", "octo/app#42"],
      ["pick", "octo/app#43"],
      ["back", "/triage"],
    ]);
    await dashboard.admissionsSettled();

    expect(response.headers.get("location")).toBe("/triage?notice=admitted-some");
    expect(h.intake.issue("octo/app", 42)?.state).toBe("admitted");
    const { html } = await dashboard.get("/triage?notice=admitted-some");
    expect(html).toContain("Some issues were not admitted");
    expect(html).toContain("Admitting failed");
    expect(detail(html)).toContain("Admitting #43 failed");
  });

  it("asks for an optional reason and offers to post it and to close the issue", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);

    const list = detail((await dashboard.get("/triage")).html);
    expect(list).toContain(
      `<a class="btn" data-triage-reject href="/triage?issue=${key(42)}&amp;reject=1">Reject #42</a>`,
    );

    const { html } = await dashboard.get(`/triage?issue=${key(42)}&reject=1`);
    const pane = detail(html);

    expect(pane).toContain('<form class="rejform" method="post" action="/triage/reject">');
    expect(pane).toContain('name="issue" value="octo/app#42"');
    expect(pane).toContain('<textarea id="reject-reason" name="reason"');
    expect(pane).toContain(
      '<input type="checkbox" name="comment" value="1" checked>Post the reason as a comment on #42',
    );
    expect(pane).toContain('<input type="checkbox" name="close" value="1">Close #42 on GitHub');
    expect(pane).toContain(`<a class="link" href="/triage?issue=${key(42)}">Cancel</a>`);
    // A page with a field to type in does not reload itself.
    expect(html).not.toContain("data-live-seconds");
  });

  it("posts the reason and closes the issue on GitHub only after the owner clicks", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);
    const { h } = dashboard;
    expect(h.github.comments).toEqual([]);

    const response = await dashboard.post("/triage/reject", {
      issue: "octo/app#42",
      reason: "Out of scope for this project.",
      comment: "1",
      close: "1",
      back: `/triage?issue=${key(43)}`,
    });

    expect(response.headers.get("location")).toBe(`/triage?issue=${key(43)}&notice=rejected`);
    expect(h.intake.issue("octo/app", 42)?.state).toBe("rejected");
    expect(h.github.comments).toEqual([
      { repo: "octo/app", number: 42, body: "Out of scope for this project." },
    ]);
    expect(h.github.closed).toEqual([{ number: 42, reason: "not_planned" }]);

    // Neither box ticked: the rejection stays in Hephaestus.
    await dashboard.post("/triage/reject", { issue: "octo/app#43", reason: "Mine alone." });
    expect(h.intake.issue("octo/app", 43)?.state).toBe("rejected");
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.closed).toHaveLength(1);
  });

  it("says so when GitHub refuses a write after the rejection", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    dashboard.h.github.setIssueState = () => Promise.reject(new Error("HTTP 502"));

    const response = await dashboard.post("/triage/reject", {
      issue: "octo/app#42",
      close: "1",
      back: "/triage",
    });

    const location = response.headers.get("location") ?? "";
    expect(location).toBe(`/triage?notice=rejected&github=${key(42)}`);
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("rejected");
    const { html } = await dashboard.get(location);
    expect(html).toContain("GitHub refused the comment or the close on");
  });

  it("rejects every selected issue with one reason", async () => {
    dashboard = await startDashboard();
    for (const [number, hours] of [
      [42, 5],
      [43, 3],
      [44, 1],
    ] as const) {
      await outside(dashboard.h, number, hours);
    }

    const { html: list } = await dashboard.get("/triage");
    // Reject for the selection posts it, so no selection is too long for an address.
    expect(list).toContain(
      '<button type="submit" form="triage-picks" formaction="/triage/reject-selected" data-triage-keep data-triage-label="Reject">Reject selected</button>',
    );
    const opened = await postForm(dashboard, "/triage/reject-selected", [
      ["pick", "octo/app#42"],
      ["pick", "octo/app#44"],
    ]);
    expect(opened.status).toBe(200);
    const pane = detail(await opened.text());
    expect(pane).toContain("Reject 2 issues");
    expect(pane).toContain('name="issue" value="octo/app#42"');
    expect(pane).toContain('name="issue" value="octo/app#44"');
    expect(pane).not.toContain('name="issue" value="octo/app#43"');
    expect(pane).toContain("Post the reason as a comment on each");

    const response = await postForm(dashboard, "/triage/reject", [
      ["issue", "octo/app#42"],
      ["issue", "octo/app#44"],
      ["reason", "Duplicates."],
      ["comment", "1"],
    ]);

    const { h } = dashboard;
    expect(response.headers.get("location")).toBe("/triage?notice=rejected-several");
    expect(h.intake.issue("octo/app", 42)?.state).toBe("rejected");
    expect(h.intake.issue("octo/app", 43)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 44)?.state).toBe("rejected");
    expect(h.github.comments.map((comment) => comment.number)).toEqual([42, 44]);
    // The comment box alone leaves the issues open on GitHub.
    expect(h.github.closed).toEqual([]);
  });

  it("takes a selection of any size", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    // A selection that names far more issues than wait, so its form is large.
    const picks: [string, string][] = Array.from({ length: 1500 }, (_, index) => [
      "pick",
      `octo/app#${String(1000 + index)}`,
    ]);
    picks.push(["pick", "octo/app#42"]);

    const opened = await postForm(dashboard, "/triage/reject-selected", picks);
    expect(opened.status).toBe(200);
    expect(detail(await opened.text())).toContain('name="issue" value="octo/app#42"');

    const admitted = await postForm(dashboard, "/triage/admit", picks);
    await dashboard.admissionsSettled();
    expect(admitted.status).toBe(303);
    expect(dashboard.h.intake.issue("octo/app", 42)?.state).toBe("admitted");
  });

  it("names each issue GitHub refused a write for, and says which were not rejected", async () => {
    dashboard = await startDashboard();
    for (const [number, hours] of [
      [42, 5],
      [43, 3],
      [44, 1],
    ] as const) {
      await outside(dashboard.h, number, hours);
    }
    const { h } = dashboard;
    await h.intake.approve("octo/app", 43);
    const comment = h.github.commentOnIssue.bind(h.github);
    h.github.commentOnIssue = (repo, number, body) =>
      number === 42 ? Promise.reject(new Error("HTTP 502")) : comment(repo, number, body);

    const response = await postForm(dashboard, "/triage/reject", [
      ["issue", "octo/app#42"],
      ["issue", "octo/app#43"],
      ["issue", "octo/app#44"],
      ["reason", "No."],
      ["comment", "1"],
      ["back", "/triage"],
    ]);

    const location = response.headers.get("location") ?? "";
    expect(location).toBe(`/triage?notice=rejected-some&github=${key(42)}`);
    expect(h.intake.issue("octo/app", 42)?.state).toBe("rejected");
    expect(h.intake.issue("octo/app", 43)?.state).toBe("admitted");
    expect(h.intake.issue("octo/app", 44)?.state).toBe("rejected");
    const { html } = await dashboard.get(location);
    expect(html).toContain("Some issues were not rejected");
    expect(html).toContain(
      'GitHub refused the comment or the close on <a href="https://github.com/octo/app/issues/42"',
    );
  });

  it("names at most 20 issues GitHub refused, so the address back stays short", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    for (let number = 1; number <= 25; number += 1) await outside(h, number, 30 - number);
    h.github.setIssueState = () => Promise.reject(new Error("HTTP 502"));

    const response = await postForm(dashboard, "/triage/reject", [
      ...Array.from({ length: 25 }, (_, index): [string, string] => [
        "issue",
        `octo/app#${String(index + 1)}`,
      ]),
      ["close", "1"],
    ]);

    const location = response.headers.get("location") ?? "";
    expect(new URL(location, dashboard.base).searchParams.getAll("github")).toHaveLength(20);
    expect(location).toContain("&github-more=5");
    const { html } = await dashboard.get(location);
    expect(html).toContain("and 5 more");
  });

  it("goes back to the list when none of the selection still waits", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await dashboard.h.intake.reject("octo/app", 42);

    const response = await postForm(dashboard, "/triage/reject-selected", [
      ["pick", "octo/app#42"],
    ]);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/triage?notice=triage-none");
  });
});

describe("Triage layout", () => {
  const phone = STYLESHEET.slice(STYLESHEET.indexOf("@media (max-width: 1100px)"));

  it("shows the list first on a phone and the open issue in its place", () => {
    expect(phone).toContain(".tri { grid-template-columns: minmax(0, 1fr); border-top: 0; }");
    expect(phone).toContain(".tri.open .tri-list { display: none; }");
    expect(phone).toContain(".tri:not(.open) .tri-detail { display: none; }");
    expect(phone).toContain(".tri-detail .back { display: inline-flex;");
  });

  it("lets nothing push the page wider than a phone", () => {
    // Long titles, bodies, and repo names wrap inside their column instead of widening it.
    expect(STYLESHEET).toContain(
      ".tri { display: grid; grid-template-columns: 480px minmax(0, 1fr);",
    );
    expect(STYLESHEET).toContain(
      ".issue-body { display: grid; gap: 12px; overflow-wrap: anywhere;",
    );
    expect(STYLESHEET).toContain(".pick .t { color: var(--ink); font-weight: 500;");
    expect(phone).toContain(".tri-list, .tri-detail { min-width: 0; }");
  });
});

describe("Triage panes", () => {
  it("names the repo, author, wait, and GitHub on one line under the title", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5, { author: "mara-k" });

    const pane = detail((await dashboard.get("/triage")).html);

    const meta = /<div class="dmeta">.*?<\/div>/s.exec(pane)?.[0] ?? "";
    expect(meta).toMatch(
      /^<div class="dmeta"><span>octo\/app<\/span><span>mara-k<\/span><span>waiting 5 hours<\/span><a href="https:\/\/github.com\/octo\/app\/issues\/42" target="_blank" rel="noopener noreferrer">GitHub/,
    );
    expect(pane).not.toContain("Opened by");
  });

  it("says an audit finding was found by its audit", async () => {
    dashboard = await startDashboard();
    const finding = await dashboard.h.intake.fileFinding(
      "octo/app",
      "Test cleanup",
      "Branch built twice",
      FINDING,
    );

    const pane = detail((await dashboard.get(`/triage?issue=${key(finding.number)}`)).html);

    expect(pane).toContain("<span>found by the Test cleanup audit</span>");
  });

  it("shows the key hints once, on their own line under the action bar", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 3);

    const { html } = await dashboard.get("/triage");

    expect(html.match(/<kbd>j<\/kbd>/g)).toHaveLength(1);
    expect(html).not.toContain('class="lfoot"');
    expect(html).toMatch(
      /<div class="dacts">.*?<\/div><p class="keys"><kbd>j<\/kbd> <kbd>k<\/kbd> move &middot; <kbd>x<\/kbd> select &middot; <kbd>a<\/kbd> admit &middot; <kbd>r<\/kbd> reject<\/p>/s,
    );
  });

  it("puts an issue's age at the right of its title line", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5, { author: "mara-k" });

    const { html } = await dashboard.get("/triage");

    expect(html).toMatch(
      /data-triage-row="octo\/app#42"[^>]*><span class="tl"><span class="t"><span class="num">#42<\/span>Issue 42<\/span><span class="age">5 hours<\/span><\/span><span class="m">(?:(?!5 hours).)*<\/span><\/a>/s,
    );
  });

  it("counts the issues and sub-issues the list shows in its head", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    h.github.add({ number: 9, title: "Standalone" });
    await h.intake.poll();

    const { html } = await dashboard.get("/triage");

    expect(html).toContain(
      'data-triage-shown="2 issues, 2 sub-issues">2 issues, 2 sub-issues</span>',
    );
    expect(html).not.toContain(" shown<");
  });

  it("marks the open row with aria-current alone, so a swapped pane can move the mark", async () => {
    dashboard = await startDashboard();
    await outside(dashboard.h, 42, 5);
    await outside(dashboard.h, 43, 1);

    const { html } = await dashboard.get(`/triage?issue=${key(43)}`);

    expect(html).not.toContain('class="q cur"');
    expect(html).toContain(`aria-current="true" href="/triage?issue=${key(43)}"`);
    expect(html).toContain('<section class="tri-list" aria-label="Issues" data-triage-list>');
    expect(html).toContain(
      '<section class="tri-detail" aria-label="Selected issue" data-triage-detail>',
    );
    expect(STYLESHEET).toContain('.tri .q:has(> .pick[aria-current="true"]) {');
  });
});

describe("Triage scrolling", () => {
  const wide = STYLESHEET.slice(STYLESHEET.indexOf("@media (min-width: 1101px)"));
  const narrow = STYLESHEET.slice(STYLESHEET.indexOf("@media (max-width: 1100px)"));

  it("fits the page to the window while both panes show, and scrolls each pane on its own", () => {
    expect(wide).toContain(".page.wide:has(> .tri) { height: 100vh; height: 100dvh;");
    expect(wide).toContain(
      ".tri-list, .tri-detail { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }",
    );
    expect(wide).toContain(".tri .lhead { position: sticky; top: 0;");
  });

  it("shows one pane at a time at 1100 px and below, in a page that scrolls", () => {
    expect(narrow).toContain(".tri.open .tri-list { display: none; }");
    expect(narrow).toContain(".tri:not(.open) .tri-detail { display: none; }");
  });

  it("makes the list 480 px wide", () => {
    expect(STYLESHEET).toContain(
      ".tri { display: grid; grid-template-columns: 480px minmax(0, 1fr);",
    );
  });
});
