import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { runningTask, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function recordCall(
  dashboard: Dashboard,
  role: string,
  tool: string,
  ok: boolean,
  at: string,
  args = '{"task_id":1}',
): void {
  dashboard.h.db
    .prepare(
      "INSERT INTO mcp_calls (role, tool, arguments, ok, result, at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(role, tool, args, ok ? 1 : 0, ok ? "{}" : '{"error":"<bad>"}', at);
}

function notify(dashboard: Dashboard, task: number, text: string, at: string): number {
  return dashboard.h.db
    .prepare("INSERT INTO notifications (at, task_id, text) VALUES (?, ?, ?)")
    .run(at, task, text).lastInsertRowid;
}

/** The page's main region, so the sidebar's own links and forms do not match. */
function main(html: string): string {
  return html.slice(html.indexOf('<main id="main"'));
}

/** Fetches a page with the sidebar's project picker set to `repo`. */
async function getFor(dashboard: Dashboard, repo: string, path: string): Promise<string> {
  const response = await fetch(`${dashboard.base}${path}`, {
    headers: { cookie: `${dashboard.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` },
  });
  return main(await response.text());
}

describe("Activity", () => {
  it("lists task events, agent calls, and notifications, newest first", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T13:00:00.000Z");
    recordCall(dashboard, "communicator", "file_issue", false, "2026-11-25T14:00:00.000Z");
    notify(dashboard, task, "Task <1> needs you", "2026-11-25T15:00:00.000Z");

    const { status, html } = await dashboard.get("/activity");
    const page = main(html);

    expect(status).toBe(200);
    expect(page).toContain(
      `<a href="/work/${String(task)}">#8 Add a cache</a> <span class="trail">admitted, queued, to <b>Implementing</b>: work started</span>`,
    );
    expect(page).toContain("lead called </span><b>start_work</b>");
    expect(page).toContain("communicator called </span><b>file_issue</b>");
    expect(page).toContain("Task &lt;1&gt; needs you");
    const order = [
      "Task &lt;1&gt; needs you",
      "communicator called </span><b>file_issue</b>",
      "lead called </span><b>start_work</b>",
    ];
    const positions = order.map((text) => page.indexOf(text));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // The task's three events fall in one minute, so they share a row.
    expect(page.match(/<li class="act">/g)).toHaveLength(4);
    expect(page).toContain("6 events.");
  });

  it("shows each row's status as text, and a call's raw arguments under a fold", async () => {
    dashboard = await startDashboard();
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T13:00:00.000Z");
    recordCall(dashboard, "communicator", "file_issue", false, "2026-11-25T14:00:00.000Z");

    const page = main((await dashboard.get("/activity")).html);

    expect(page).toMatch(/<span class="st t-done">.*?OK<\/span>/);
    expect(page).toMatch(/<span class="st t-bad">.*?Failed<\/span>/);
    expect(page).toContain(
      '<details class="x"><summary><span class="ag">lead called </span><b>start_work</b> <span class="args">task 1</span></summary><pre class="args">{&quot;task_id&quot;:1}</pre></details>',
    );
  });

  it("offers the kinds as a segmented control and names a task a task", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);

    const page = main((await dashboard.get("/activity?show=tasks")).html);

    expect(page).toContain('<div class="seg" role="group" aria-label="Kind">');
    expect(page).toContain('<a href="/activity">Everything</a>');
    expect(page).toContain('<a href="/activity?show=tasks" aria-current="true">Tasks</a>');
    expect(page).toContain('<a href="/activity?show=calls">Agent calls</a>');
    expect(page).toContain('<a href="/activity?show=notices">Notices</a>');
    expect(page).not.toMatch(/Task events|MCP calls|Notifications/);
    expect(page).not.toContain('name="role"');
  });

  it("filters agent calls to one role with a select that applies on change", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T13:00:00.000Z");
    recordCall(dashboard, "communicator", "file_issue", true, "2026-11-25T14:00:00.000Z");

    const page = main((await dashboard.get("/activity?show=calls&role=lead")).html);

    expect(page).toContain("lead called </span><b>start_work</b>");
    expect(page).not.toContain("communicator called </span><b>file_issue</b>");
    expect(page).not.toContain("moved to Implementing");
    expect(page).toContain('<form class="grp" method="get" action="/activity">');
    expect(page).toContain('<input type="hidden" name="show" value="calls">');
    expect(page).toContain('<select name="role" aria-label="Agent" data-submit-on-change>');
    expect(page).toContain('<option value="lead" selected>lead</option>');
    expect(page).toContain('<noscript><button type="submit">Apply</button></noscript>');
  });

  it("lists no agent calls for a role filter that names no role", async () => {
    dashboard = await startDashboard();
    recordCall(dashboard, "communicator", "file_issue", true, "2026-11-25T10:00:00.000Z");
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T10:00:00.000Z");

    const page = main((await dashboard.get("/activity?show=calls&role=planner")).html);

    expect(page).not.toContain("called file_issue");
    expect(page).not.toContain("called start_work");
  });

  it("keeps only the rows of the project the sidebar picker is set to", async () => {
    dashboard = await startDashboard();
    const app = runningTask(dashboard.h);
    const lib = dashboard.h.tasks.create({
      repo: "octo/lib",
      issueNumber: 3,
      title: "Lib work",
    }).id;
    notify(dashboard, app, "App notice", "2026-11-25T15:00:00.000Z");
    notify(dashboard, lib, "Lib notice", "2026-11-25T15:01:00.000Z");
    const at = "2026-11-25T13:00:00.000Z";
    recordCall(dashboard, "lead", "start_work", true, at, JSON.stringify({ task_id: app }));
    recordCall(dashboard, "lead", "escalate", true, at, JSON.stringify({ task_id: lib }));
    recordCall(
      dashboard,
      "communicator",
      "file_issue",
      true,
      at,
      '{"repo":"octo/app","title":"t"}',
    );
    recordCall(dashboard, "communicator", "list_tasks", true, at, "{}");
    recordCall(dashboard, "improver", "get_config", true, at, "not json");

    const page = await getFor(dashboard, "octo/app", "/activity");

    expect(page).toContain("to <b>Implementing</b>");
    expect(page).toContain("App notice");
    expect(page).toContain("lead called </span><b>start_work</b>");
    expect(page).toContain("communicator called </span><b>file_issue</b>");
    expect(page).not.toContain("Lib work");
    expect(page).not.toContain("Lib notice");
    expect(page).not.toContain("lead called </span><b>escalate</b>");
    expect(page).not.toContain("communicator called </span><b>list_tasks</b>");
    expect(page).not.toContain("improver called </span><b>get_config</b>");
    expect(page).not.toContain('name="project"');
  });

  it("shows a quiet project's rows however many newer rows other projects have", async () => {
    dashboard = await startDashboard();
    const app = runningTask(dashboard.h);
    notify(dashboard, app, "App notice", "2026-11-25T10:00:00.000Z");
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T10:00:00.000Z", '{"task_id":1}');
    recordCall(dashboard, "communicator", "file_issue", true, "2026-11-25T10:00:00.000Z");
    const lib = dashboard.h.tasks.create({ repo: "octo/lib", issueNumber: 3, title: "Lib" }).id;
    for (let index = 0; index < 201; index += 1) {
      dashboard.h.tasks.event(lib, "waiting", `busy ${String(index)}`);
      notify(dashboard, lib, `Lib notice ${String(index)}`, "2026-11-25T11:00:00.000Z");
      recordCall(dashboard, "lead", "escalate", true, "2026-11-25T11:00:00.000Z", '{"task_id":2}');
    }

    const page = await getFor(dashboard, "octo/app", "/activity");

    expect(page).toContain("to <b>Implementing</b>");
    expect(page).toContain("App notice");
    expect(page).toContain("lead called </span><b>start_work</b>");
    expect(page).not.toContain("Lib notice");

    const calls = main((await dashboard.get("/activity?show=calls&role=communicator")).html);
    expect(calls).toContain("communicator called </span><b>file_issue</b>");
  });

  it("lists notices as a record, dismissed or not, with Dismiss left to Home", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const open = notify(dashboard, task, "Look at this", "2026-11-25T15:00:00.000Z");
    const gone = notify(dashboard, task, "Seen already", "2026-11-25T14:00:00.000Z");
    await dashboard.post(`/notifications/${String(gone)}/dismiss`, { back: "/" });

    const page = main((await dashboard.get("/activity?show=notices")).html);

    expect(page).toContain("Look at this");
    expect(page).toContain("Seen already");
    expect(page).not.toContain(`/notifications/${String(open)}/dismiss`);
    expect(page).not.toMatch(/Dismiss|Notified you/);
  });

  it("reloads itself every 10 seconds", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/activity?show=calls");

    expect(html).toContain('<meta http-equiv="refresh" content="10;url=/activity?show=calls">');
  });

  it("says when nothing has happened", async () => {
    dashboard = await startDashboard();

    expect((await dashboard.get("/activity")).html).toContain(
      "Nothing has happened yet. Task events, agent calls, and notices appear here.",
    );
  });

  it("shows the store error banner when the store cannot be read", async () => {
    dashboard = await startDashboard();
    dashboard.h.db.close();

    const { status, html } = await dashboard.get("/activity");

    expect(status).toBe(200);
    expect(html).toContain("Hephaestus could not read its store");
  });
});

describe("Activity search", () => {
  /** The rows the page lists, so the search form's own echo of the query does not match. */
  function rows(page: string): string {
    const start = page.indexOf('<h2 class="day">');
    return start === -1 ? "" : page.slice(start, page.indexOf('<p class="empty muted">', start));
  }

  it("keeps only rows whose text contains the query, ignoring case", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    const other = dashboard.h.tasks.create({
      repo: "octo/app",
      issueNumber: 9,
      title: "Fix logs",
    }).id;
    dashboard.h.tasks.event(other, "waiting", "Rate LIMITED by GitHub");
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T13:00:00.000Z");
    recordCall(
      dashboard,
      "improver",
      "get_config",
      true,
      "2026-11-25T13:00:00.000Z",
      '{"key":"needle"}',
    );
    recordCall(dashboard, "communicator", "file_issue", true, "2026-11-25T13:00:00.000Z");
    notify(dashboard, task, "Task needs a Decision", "2026-11-25T15:00:00.000Z");
    notify(dashboard, task, "Other notice", "2026-11-25T15:00:00.000Z");

    const search = async (q: string): Promise<string> =>
      rows(main((await (dashboard as Dashboard).get(`/activity?q=${encodeURIComponent(q)}`)).html));

    // A task event by its task title, its issue number, and its description.
    const byTitle = await search("add a CACHE");
    expect(byTitle).toContain("to <b>Implementing</b>");
    expect(byTitle).not.toContain("Fix logs");
    expect(byTitle).not.toContain("called");
    expect(byTitle).not.toContain("notice");
    expect(await search("#9")).toContain("#9 Fix logs");
    expect(await search("#9")).not.toContain("Add a cache");
    const byDetail = await search("rate limited");
    expect(byDetail).toContain("#9 Fix logs");
    expect(byDetail).not.toContain("Add a cache");
    expect(await search("to implementing")).toContain("#8 Add a cache");
    // An agent call by its role, its tool, and its raw arguments.
    expect(await search("IMPROVER")).toContain("improver called </span><b>get_config</b>");
    expect(await search("IMPROVER")).not.toContain("lead called");
    expect(await search("start_WORK")).toContain("lead called </span><b>start_work</b>");
    expect(await search("start_WORK")).not.toContain("improver called");
    expect(await search("NEEDLE")).toContain("improver called </span><b>get_config</b>");
    expect(await search("NEEDLE")).not.toContain("communicator called");
    // A notification by its text.
    const byNotice = await search("decision");
    expect(byNotice).toContain("Task needs a Decision");
    expect(byNotice).not.toContain("Other notice");
  });

  it("combines with the project, kind, and role filters, and every link keeps the query", async () => {
    dashboard = await startDashboard();
    const app = runningTask(dashboard.h);
    const lib = dashboard.h.tasks.create({
      repo: "octo/lib",
      issueNumber: 3,
      title: "Lib cache",
    }).id;
    notify(dashboard, app, "App cache notice", "2026-11-25T15:00:00.000Z");
    notify(dashboard, lib, "Lib cache notice", "2026-11-25T15:00:00.000Z");
    const at = "2026-11-25T13:00:00.000Z";
    recordCall(
      dashboard,
      "lead",
      "start_work",
      true,
      at,
      JSON.stringify({ task_id: app, n: "cache" }),
    );
    recordCall(
      dashboard,
      "communicator",
      "file_issue",
      true,
      at,
      JSON.stringify({ repo: "octo/app", n: "cache" }),
    );
    recordCall(
      dashboard,
      "lead",
      "escalate",
      true,
      at,
      JSON.stringify({ task_id: lib, n: "cache" }),
    );

    const forApp = rows(await getFor(dashboard, "octo/app", "/activity?q=cache"));
    expect(forApp).toContain("#8 Add a cache");
    expect(forApp).toContain("App cache notice");
    expect(forApp).toContain("lead called </span><b>start_work</b>");
    expect(forApp).not.toContain("Lib cache");
    expect(forApp).not.toContain("lead called </span><b>escalate</b>");

    const notices = main((await dashboard.get("/activity?show=notices&q=cache")).html);
    expect(rows(notices)).toContain("App cache notice");
    expect(rows(notices)).toContain("Lib cache notice");
    expect(rows(notices)).not.toContain("called");
    expect(rows(notices)).not.toContain("to <b>");
    expect(notices).toContain('<a href="/activity?show=tasks&amp;q=cache">Tasks</a>');
    expect(notices).toContain('<a href="/activity?q=cache">Everything</a>');
    expect(notices).toContain('<input type="hidden" name="show" value="notices">');

    const leadCalls = main((await dashboard.get("/activity?show=calls&role=lead&q=cache")).html);
    expect(rows(leadCalls)).toContain("lead called </span><b>start_work</b>");
    expect(rows(leadCalls)).toContain("lead called </span><b>escalate</b>");
    expect(rows(leadCalls)).not.toContain("communicator called");
    // The role form keeps the query, and the search form keeps the kind and role.
    expect(leadCalls).toContain('<input type="hidden" name="q" value="cache">');
    expect(leadCalls).toContain('<input type="hidden" name="role" value="lead">');
    expect(leadCalls).toContain('type="search" name="q" value="cache">');
  });

  it("offers the views as a select on a phone, keeping the search and agent", async () => {
    dashboard = await startDashboard();

    const page = main((await dashboard.get("/activity?show=calls&role=lead&q=start")).html);

    expect(page).toContain(
      '<form class="tabsel" method="get" action="/activity"><select name="show" aria-label="View" data-submit-on-change>',
    );
    expect(page).toContain('<option value="calls" selected>Agent calls</option>');
    expect(page).toContain(
      '<input type="hidden" name="role" value="lead"><input type="hidden" name="q" value="start"></form>',
    );
  });

  it("shows 50 events a page, with older ones a link away", async () => {
    dashboard = await startDashboard();
    for (let index = 0; index < 60; index += 1) {
      const minute = String(index).padStart(2, "0");
      recordCall(dashboard, "lead", "get_status", true, `2026-11-25T10:${minute}:00.000Z`, "{}");
    }

    const first = main((await dashboard.get("/activity?show=calls&q=status")).html);
    const older = main((await dashboard.get("/activity?show=calls&q=status&from=50")).html);

    expect(first.match(/<li class="act">/g)).toHaveLength(50);
    expect(first).toContain("10:59");
    expect(first).not.toContain(">10:09 UTC<");
    expect(first).toContain(
      '50 events. <a href="/activity?show=calls&amp;q=status&amp;from=50">Show older</a>',
    );
    expect(older.match(/<li class="act">/g)).toHaveLength(10);
    expect(older).toContain(">10:09 UTC<");
    expect(older).not.toContain(">10:10 UTC<");
    expect(older).toContain(
      '10 events. <a href="/activity?show=calls&amp;q=status">Show newest</a>',
    );
  });

  it("finds a match older than the newest 200 rows", async () => {
    dashboard = await startDashboard();
    const app = runningTask(dashboard.h);
    notify(dashboard, app, "Old needle notice", "2026-11-25T10:00:00.000Z");
    recordCall(dashboard, "lead", "escalate", true, "2026-11-25T10:00:00.000Z", '{"why":"needle"}');
    const busy = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 9, title: "Busy" }).id;
    for (let index = 0; index < 201; index += 1) {
      dashboard.h.tasks.event(busy, "waiting", `busy ${String(index)}`);
      notify(dashboard, app, `Notice ${String(index)}`, "2026-11-25T11:00:00.000Z");
      recordCall(dashboard, "lead", "start_work", true, "2026-11-25T11:00:00.000Z");
    }

    const found = rows(main((await dashboard.get("/activity?q=NEEDLE")).html));
    expect(found).toContain("Old needle notice");
    expect(found).toContain("lead called </span><b>escalate</b>");
    expect(found.match(/<li /g)).toHaveLength(2);
    expect(rows(main((await dashboard.get("/activity?q=add%20a%20cache")).html))).toContain(
      "to <b>Implementing</b>",
    );
  });

  it("shows the query in the field and keeps it in the live refresh", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/activity?show=calls&q=start");

    expect(html).toContain('<form class="grp" method="get" action="/activity" role="search">');
    expect(html).toContain('type="search" name="q" value="start">');
    expect(html).toContain('<input aria-label="Search" placeholder="Search" type="search"');
    expect(html).not.toContain('<button type="submit">Search</button>');
    expect(html).toContain('content="10;url=/activity?show=calls&amp;q=start"');
  });

  it("says when nothing matches", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);

    const page = main((await dashboard.get("/activity?q=zebra")).html);

    expect(page).toContain("Nothing matches &quot;zebra&quot;.");
    expect(page).not.toContain('class="acts-list');
  });

  it("matches %, _, quotes, and < as literal text and escapes them on the page", async () => {
    dashboard = await startDashboard();
    const task = runningTask(dashboard.h);
    notify(dashboard, task, "Done 100% of it", "2026-11-25T15:00:00.000Z");
    notify(dashboard, task, "Done 1000 of it", "2026-11-25T15:00:00.000Z");
    notify(dashboard, task, "snake_case here", "2026-11-25T15:00:00.000Z");
    notify(dashboard, task, "snakeXcase here", "2026-11-25T15:00:00.000Z");
    notify(dashboard, task, `He said "it's <b>"`, "2026-11-25T15:00:00.000Z");

    const search = async (q: string): Promise<string> =>
      main(
        (await (dashboard as Dashboard).get(`/activity?show=notices&q=${encodeURIComponent(q)}`))
          .html,
      );

    const percent = rows(await search("0%"));
    expect(percent).toContain("Done 100% of it");
    expect(percent).not.toContain("Done 1000");
    const underscore = rows(await search("e_c"));
    expect(underscore).toContain("snake_case");
    expect(underscore).not.toContain("snakeXcase");
    const quoted = await search(`"it's <b>"`);
    expect(rows(quoted)).toContain("He said &quot;it&#39;s &lt;b&gt;&quot;");
    expect(rows(quoted).match(/<li /g)).toHaveLength(1);
    expect(quoted).toContain('type="search" name="q" value="&quot;it&#39;s &lt;b&gt;&quot;">');
    expect(quoted).not.toContain("<b>");
    expect(rows(await search("%"))).toContain("Done 100%");
    expect(rows(await search("%")).match(/<li /g)).toHaveLength(1);
  });

  it("treats an empty or whitespace query as no search", async () => {
    dashboard = await startDashboard();
    runningTask(dashboard.h);

    for (const q of ["", "%20%20"]) {
      const page = main((await dashboard.get(`/activity?q=${q}`)).html);
      expect(page).toContain("3 events.");
      expect(page).toContain('type="search" name="q" value="">');
      expect(page).toContain('<a href="/activity?show=tasks">Tasks</a>');
    }
  });
});

describe("Activity rows", () => {
  /** The page's text with tags removed and entities for <, >, and & read back. */
  function text(html: string): string {
    return html
      .replace(/<[^>]*>/g, "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  }

  it("folds a task's events within five minutes into one row that opens to each", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.setClock(Date.parse("2026-11-25T11:20:00.000Z"));
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 20, title: "Burst" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.setClock(Date.parse("2026-11-25T11:21:00.000Z"));
    h.tasks.transition(id, "Implementing", "work started", { workerEnv: "w1" });
    h.setClock(Date.parse("2026-11-25T11:40:00.000Z"));
    h.tasks.transition(id, "Reviewing", "PR #5 at 1111111", { prNumber: 5 });

    const page = main((await dashboard.get("/activity?show=tasks")).html);

    const rows = page.match(/<li class="act">/g) ?? [];
    expect(rows).toHaveLength(2);
    expect(page).toContain(
      '<a href="/work/' +
        String(id) +
        '">#20 Burst</a> <span class="trail">to <b>Reviewing</b>: PR #5 at 1111111</span>',
    );
    const group = /<details class="x"><summary>.*?<\/details>/s.exec(page)?.[0] ?? "";
    expect(text(group)).toContain("#20 Burst admitted, queued, to Implementing: work started");
    expect(text(group)).not.toContain("Reviewing");
    expect(text(group)).toContain("Queued: the lead queued the work");
    expect(text(group)).toContain("Implementing: work started");
    expect(page).toContain('<span class="cnt">3 events</span>');
  });

  it("folds a task's events within five minutes though another task's event falls between", async () => {
    dashboard = await startDashboard();
    const { h } = dashboard;
    h.setClock(Date.parse("2026-11-25T12:00:00.000Z"));
    const a = h.tasks.create({ repo: "octo/app", issueNumber: 21, title: "First" }).id;
    h.setClock(Date.parse("2026-11-25T12:01:00.000Z"));
    const b = h.tasks.create({ repo: "octo/app", issueNumber: 22, title: "Second" }).id;
    h.setClock(Date.parse("2026-11-25T12:02:00.000Z"));
    h.tasks.transition(a, "Queued", "the lead queued the work");

    const page = main((await dashboard.get("/activity?show=tasks")).html);

    expect(page.match(/<li class="act">/g)).toHaveLength(2);
    expect(page.indexOf(`href="/work/${String(a)}"`)).toBeLessThan(
      page.indexOf(`href="/work/${String(b)}"`),
    );
    expect(page).toContain('<span class="cnt">2 events</span>');
  });

  it("puts the rows under a heading for each day", async () => {
    dashboard = await startDashboard();
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T10:00:00.000Z");
    recordCall(dashboard, "lead", "escalate", true, "2026-11-24T10:00:00.000Z");
    recordCall(dashboard, "lead", "defer_work", true, "2026-11-20T10:00:00.000Z");

    const page = main((await dashboard.get("/activity?show=calls")).html);

    expect(page).toContain('<h2 class="day">Today, Nov 25</h2>');
    expect(page).toContain('<h2 class="day">Yesterday, Nov 24</h2>');
    expect(page).toContain('<h2 class="day">Nov 20</h2>');
  });

  it("names a call's key argument on its line, and shows a failed call's error under it", async () => {
    dashboard = await startDashboard();
    recordCall(dashboard, "lead", "start_work", true, "2026-11-25T13:00:00.000Z", '{"task_id":27}');
    recordCall(
      dashboard,
      "communicator",
      "comment_issue",
      false,
      "2026-11-25T14:00:00.000Z",
      '{"repo":"octo/app","number":143,"body":"Which browser?"}',
    );
    recordCall(dashboard, "lead", "get_status", true, "2026-11-25T15:00:00.000Z", "{}");

    const page = main((await dashboard.get("/activity")).html);

    expect(page).toContain('called </span><b>start_work</b> <span class="args">task 27</span>');
    expect(page).toContain(
      'called </span><b>comment_issue</b> <span class="args">octo/app #143</span>',
    );
    expect(page).toContain('<span class="err">&lt;bad&gt;</span>');
    // A call with no arguments has nothing to open.
    expect(page).toMatch(/called <\/span><b>get_status<\/b><\/span>/);
    expect(page.match(/<details class="x">/g)).toHaveLength(2);
  });

  it("calls the notices view Notices", async () => {
    dashboard = await startDashboard();

    const page = main((await dashboard.get("/activity?show=notices")).html);

    expect(page).toContain('<a href="/activity?show=notices" aria-current="true">Notices</a>');
    expect(page).not.toContain("Notifications");
  });
});
