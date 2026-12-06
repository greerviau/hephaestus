import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { ZONE_COOKIE } from "../../src/web/times.js";
import type { Harness } from "../factory/harness.js";
import { NOW, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** One task in `repo` that opened a PR, merged, and finished 4 hours after it started. */
function shipped(h: Harness, repo: string, issue: number): void {
  h.setClock(NOW - 2 * 86_400_000);
  const id = h.tasks.create({ repo, issueNumber: issue, title: `Work ${String(issue)}` }).id;
  h.tasks.update(id, { startedAt: new Date(NOW - 2 * 86_400_000).toISOString() });
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started");
  h.tasks.transition(id, "Reviewing", `PR #${String(issue)} at abc`);
  h.tasks.transition(id, "Merging", "approved");
  h.tasks.recordMerge(repo, issue, "m", id, false);
  h.tasks.transition(id, "Validating", "merged");
  h.setClock(NOW - 2 * 86_400_000 + 4 * 3_600_000);
  h.tasks.transition(id, "Done", "checks passed");
}

/** The page's main region, so the sidebar's own links and forms do not match. */
function main(html: string): string {
  return html.slice(html.indexOf('<main id="main"'));
}

describe("Analytics", () => {
  it("shows totals and charts PRs, finished tasks, escalations, and cycle time for all projects", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);
    shipped(dashboard.h, "octo/lib", 2);

    const { status, html } = await dashboard.get("/analytics");
    const page = main(html);

    expect(status).toBe(200);
    expect(page).toContain('<ul class="totals">');
    expect(page).toContain("<li><b>2</b><span>PRs</span></li>");
    expect(page).toContain("<li><b>2</b><span>Review rounds</span></li>");
    expect(page).not.toContain("Times a PR entered review");
    expect(page).toContain("<li><b>2</b><span>Merged</span></li>");
    expect(page).toContain(
      "<li><b>4.0 h</b><span>Median cycle time</span><span>p90 4.0 h, 2 tasks</span></li>",
    );
    expect(page).toContain("<h2>Finished tasks per day</h2>");
    expect(page).toContain("Merged 2</li>");
    expect(page).toContain("Reverted 0</li>");
    expect(page).toContain(
      'role="img" aria-label="Merged, reverted, and abandoned tasks per day: 2 merged, 0 reverted, 0 abandoned."',
    );
    expect(page).toContain("<h3>PRs at the merge gate</h3>");
    expect(page).toContain("<h3>Escalations</h3>");
    expect(page).toContain("<h3>Median cycle time, hours</h3>");
    // Each column chart has a wide and a narrow drawing, and only one shows.
    expect(page.match(/role="img"/g)).toHaveLength(11);
    expect(page).toContain("Nov 23");
  });

  it("counts a PR that entered review three times as one PR and three review rounds", async () => {
    dashboard = await startDashboard();
    const h = dashboard.h;
    h.setClock(NOW - 86_400_000);
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "Work" }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
    h.tasks.transition(id, "Implementing", "work started");
    for (const head of ["a1", "a2", "a3"]) {
      h.tasks.transition(id, "Reviewing", `PR #1 at ${head}`);
      h.tasks.transition(id, "Implementing", "changes asked");
    }

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain("<li><b>1</b><span>PRs</span></li>");
    expect(page).toContain("<li><b>3</b><span>Review rounds</span>");
    expect(page).toContain('data-tip="Nov 24\nPRs 1"');
  });

  it("gives every chart hover tips with each day's numbers and hatches the reverted series", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain('<script src="/assets/chart-tip.js" defer></script>');
    expect(page).toContain('data-tip="Nov 23\nMerged 1\nReverted 0\nAbandoned 0"');
    expect(page).toContain('data-tip="Nov 24\nMerged 0\nReverted 0\nAbandoned 0"');
    expect(page).toContain('data-tip="Nov 23\nPRs 1"');
    expect(page).toContain('data-tip="Nov 23\nEscalations 0"');
    expect(page).toContain('data-tip="Nov 23\nMedian cycle time 4.0 h"');
    expect(page).toContain('data-tip="Nov 24\nMedian cycle time: no reading"');
    // Seven days in each of seven charts, twice in the four column charts with a narrow drawing.
    expect(page.match(/<g class="hit"/g)).toHaveLength(77);
    // The browser's own title tips would show beside ours.
    expect(page).not.toContain("<title>");
    expect(page).toContain('<pattern id="hatch-finished"');
    // The chart fits a phone's width, so there is no region to scroll.
    expect(page).not.toContain("chart-scroll");
  });

  it("serves the script that shows the hover tips", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/assets/chart-tip.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toContain("data-tip");
  });

  it("folds one table of every day's numbers into a focusable scroll region, newest day first", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain('<details class="fold"><summary>Show as a table</summary>');
    expect(page).toContain(
      '<div class="table-region" tabindex="0" role="region" aria-label="Daily numbers">',
    );
    expect(page).toContain(
      '<tr><th scope="col">Day</th><th scope="col" class="r">Merged</th><th scope="col" class="r">Reverted</th><th scope="col" class="r">Abandoned</th><th scope="col" class="r">Review rounds</th><th scope="col" class="r">At the merge gate</th><th scope="col" class="r">Escalations</th><th scope="col" class="r">Median hours</th><th scope="col" class="r">Engineer spend</th><th scope="col" class="r">Reviewer spend</th><th scope="col" class="r">Engineer tokens</th><th scope="col" class="r">Reviewer tokens</th><th scope="col" class="r">Lines added</th><th scope="col" class="r">Lines deleted</th></tr>',
    );
    expect(page).toContain(
      '<tr><th scope="row">Nov 23</th><td class="r">1</td><td class="r">0</td><td class="r">0</td><td class="r">1</td><td class="r">1</td><td class="r">0</td><td class="r">4.0</td><td class="r">0.00</td><td class="r">0.00</td><td class="r">0</td><td class="r">0</td><td class="r"></td><td class="r"></td></tr>',
    );
    expect(page).toContain('<th scope="row">Nov 25</th><td class="r">0</td>');
    expect(page.match(/<th scope="row">/g)).toHaveLength(7);
    expect(page.indexOf("Nov 25</th>")).toBeLessThan(page.indexOf("Nov 23</th>"));
    expect(page).toMatch(
      /<th scope="row">Nov 25<\/th>(<td class="r">0<\/td>){6}<td class="r"><\/td>/,
    );
  });

  it("totals spend and tokens by role and model, and says how many threads had no cost", async () => {
    dashboard = await startDashboard();
    const h = dashboard.h;
    shipped(h, "octo/app", 1);
    const record = (id: string, kind: string, model: string, taskId: number): void => {
      h.events.recordThread({
        environmentId: "w1",
        threadId: id,
        title: id,
        providerInstanceId: "i",
        model,
        configVersion: 1,
        taskId: String(taskId),
        kind,
      });
    };
    const task = h.tasks.list().find((t) => t.issueNumber === 1);
    if (task === undefined) throw new Error("no task");
    h.setClock(NOW - 2 * 86_400_000);
    record("e1", "implement", "opus", task.id);
    h.events.setUsage("w1", "e1", { inputTokens: 1_000_000, outputTokens: 200_000, costUsd: 3 });
    record("r1", "review", "gpt", task.id);
    h.events.setUsage("w1", "r1", { inputTokens: 300_000, costUsd: 1.5 });
    record("r2", "review", "gpt", task.id);

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain("<h2>Spend and tokens</h2>");
    expect(page).toContain(
      "<li><b>$4.50</b><span>Estimated spend</span><span>1 thread with no recorded cost left out</span></li>",
    );
    expect(page).toContain(
      "<li><b>1.5M</b><span>Tokens</span><span>1 thread with no recorded tokens left out</span></li>",
    );
    // The task has a thread with no recorded cost, so it has no full cost.
    expect(page).toContain(
      "<li><b>-</b><span>Average cost per merged task</span><span>0 tasks, 1 with no full cost left out</span></li>",
    );
    expect(page).toContain("Engineer $3.00</li>");
    expect(page).toContain("Reviewer $1.50</li>");
    expect(page).toContain('data-tip="Nov 23\nEngineer $3.00\nReviewer $1.50"');
    expect(page).toContain('data-tip="Nov 23\nEngineer 1.2M\nReviewer 300K"');
    expect(page).toContain('data-tip="Nov 24\nEngineer $0.00\nReviewer $0.00"');
    expect(page).toContain('<pattern id="hatch-spend"');
    // The axis prints short dollars, so the narrow drawing's padding holds them.
    expect(page).toContain('text-anchor="end">$6</text>');
    expect(page).toContain(
      'aria-label="Estimated spend per day by role: $3.00 engineer, $1.50 reviewer."',
    );
    expect(page).toContain('<details class="fold"><summary>Show by model</summary>');
    expect(page).toContain(
      '<tr><th scope="row">opus</th><td class="r">1</td><td class="r">1200000</td><td class="r">3.00</td><td class="r">0</td></tr>',
    );
    expect(page).toContain(
      '<tr><th scope="row">gpt</th><td class="r">2</td><td class="r">300000</td><td class="r">1.50</td><td class="r">1</td></tr>',
    );
    expect(page).toMatch(
      /<th scope="row">Nov 23<\/th>(<td class="r">[^<]*<\/td>){7}<td class="r">3.00<\/td><td class="r">1.50<\/td><td class="r">1200000<\/td><td class="r">300000<\/td>/,
    );
  });

  it("shows PR size and review rounds of merged PRs, and a PR with no recorded size as not recorded", async () => {
    dashboard = await startDashboard();
    const h = dashboard.h;
    // Merged with no recorded size, as a PR merged before sizes were kept.
    shipped(h, "octo/app", 1);
    h.setClock(NOW - 86_400_000);
    // Approved at its first review, and approved at its third after two change requests.
    for (const [issue, reviews, size] of [
      [2, 1, { additions: 30, deletions: 10, files: 2 }],
      [3, 3, { additions: 5, deletions: 0, files: 1 }],
    ] as const) {
      const id = h.tasks.create({ repo: "octo/app", issueNumber: issue, title: "t" }).id;
      h.tasks.transition(id, "Queued", "the lead queued the work");
      h.tasks.transition(id, "Implementing", "work started");
      for (let round = 1; round <= reviews; round++) {
        if (round > 1) h.tasks.transition(id, "Implementing", "changes asked");
        h.tasks.transition(id, "Reviewing", `PR #${String(issue)} at h${String(round)}`);
      }
      h.tasks.transition(id, "Merging", "approved");
      h.tasks.recordMerge("octo/app", issue, "m", id, false, false, { size });
    }

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain("<h2>PR size and review</h2>");
    expect(page).toContain("<li><b>35</b><span>Lines added</span></li>");
    expect(page).toContain("<li><b>10</b><span>Lines deleted</span></li>");
    expect(page).toContain(
      "<li><b>23 lines</b><span>Average PR size</span><span>median 23 lines, 2 PRs, 1 not recorded</span></li>",
    );
    expect(page).toContain(
      "<li><b>67%</b><span>First-pass approval</span><span>of 3 merged PRs</span></li>",
    );
    expect(page).toContain("<li><b>1.7</b><span>Review rounds per PR</span></li>");
    expect(page).toContain("Added 35</li>");
    expect(page).toContain("Deleted 10</li>");
    expect(page).toContain('data-tip="Nov 24\nAdded 35\nDeleted 10"');
    // The only PR merged that day has no recorded size, so the day says so instead of zero lines.
    expect(page).toContain('data-tip="Nov 23\n1 merged PR with no recorded size"');
    expect(page).not.toContain('data-tip="Nov 23\nAdded 0\nDeleted 0"');
    expect(page).toMatch(
      /<th scope="row">Nov 23<\/th>(<td class="r">[^<]*<\/td>){11}<td class="r"><\/td><td class="r"><\/td><\/tr>/,
    );
    expect(page).toContain(
      'aria-label="Lines added and deleted by merged PRs per day: 35 added, 10 deleted, 1 merged PR with no recorded size."',
    );
    expect(page).toMatch(
      /<th scope="row">Nov 24<\/th>(<td class="r">[^<]*<\/td>){11}<td class="r">35<\/td><td class="r">10<\/td><\/tr>/,
    );
  });

  it("gives no reading for spend, cost per task, or PR size when nothing was recorded", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain("<li><b>-</b><span>Estimated spend</span></li>");
    expect(page).toContain("<li><b>-</b><span>Tokens</span></li>");
    expect(page).toContain(
      "<li><b>-</b><span>Average cost per merged task</span><span>0 tasks, 1 with no full cost left out</span></li>",
    );
    expect(page).toContain(
      "<li><b>-</b><span>Average PR size</span><span>0 PRs, 1 not recorded</span></li>",
    );
    expect(page).toContain(
      "<li><b>100%</b><span>First-pass approval</span><span>of 1 merged PR</span></li>",
    );
    // No merged PR has a recorded size, so the line counts are unknown, not zero.
    expect(page).toContain("<li><b>-</b><span>Lines added</span></li>");
    expect(page).toContain("<li><b>-</b><span>Lines deleted</span></li>");
    expect(page).toContain("Added not recorded</li>");
    expect(page).toContain("Deleted not recorded</li>");
    expect(page).not.toContain("Added 0</li>");
    expect(page).toContain(
      'aria-label="Lines added and deleted by merged PRs per day: not recorded for any of the 1 merged PR."',
    );
    expect(page).toContain('data-tip="Nov 23\n1 merged PR with no recorded size"');
    expect(page).toMatch(
      /<th scope="row">Nov 23<\/th>(<td class="r">[^<]*<\/td>){11}<td class="r"><\/td><td class="r"><\/td><\/tr>/,
    );
    // A day nothing merged on has no lines to leave out, so it reads zero.
    expect(page).toContain('data-tip="Nov 24\nAdded 0\nDeleted 0"');
  });

  it("gives a day's lines and how many of its merged PRs had no recorded size", async () => {
    dashboard = await startDashboard();
    const h = dashboard.h;
    shipped(h, "octo/app", 1);
    h.setClock(NOW - 2 * 86_400_000);
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 2, title: "t" }).id;
    h.tasks.recordMerge("octo/app", 2, "m", id, false, false, {
      size: { additions: 30, deletions: 10, files: 2 },
    });

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain(
      'data-tip="Nov 23\nAdded 30\nDeleted 10\n1 merged PR with no recorded size"',
    );
    expect(page).toMatch(
      /<th scope="row">Nov 23<\/th>(<td class="r">[^<]*<\/td>){11}<td class="r">30<\/td><td class="r">10<\/td><\/tr>/,
    );
    expect(page).toContain("Added 30</li>");
  });

  it("charts a period in which threads ran but no task moved", async () => {
    dashboard = await startDashboard();
    const h = dashboard.h;
    h.setClock(NOW - 86_400_000);
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "Work" }).id;
    h.events.recordThread({
      environmentId: "w1",
      threadId: "e1",
      title: "e1",
      providerInstanceId: "i",
      model: "opus",
      configVersion: 1,
      taskId: String(id),
      kind: "implement",
    });
    h.events.setUsage("w1", "e1", { inputTokens: 1000, costUsd: 0.5 });

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain("<h2>Spend and tokens</h2>");
    expect(page).toContain("<li><b>$0.50</b><span>Estimated spend</span></li>");
    expect(page).not.toContain("Nothing to chart yet.");
  });

  it("offers the bucket and the period as segmented controls in the page head", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?days=7")).html);

    expect(page).toContain(
      '<div class="acts"><div class="seg" role="group" aria-label="Group by"><a href="/analytics?days=7" aria-current="true">Day</a><a href="/analytics?days=7&amp;bucket=week">Week</a><a href="/analytics?days=7&amp;bucket=month">Month</a></div><div class="seg" role="group" aria-label="Period">',
    );
    expect(page).toContain('<a href="/analytics">30 days</a>');
    expect(page).toContain('<a href="/analytics?days=7" aria-current="true">7 days</a>');
    expect(page).toContain('<a href="/analytics?days=90">90 days</a>');
    expect(page).toContain('<a href="/analytics?days=365">12 months</a>');
    expect(page).toContain('<a href="/analytics?days=all">All time</a>');
    expect(page.indexOf("7 days</a>")).toBeLessThan(page.indexOf("30 days</a>"));
    expect(page.indexOf("90 days</a>")).toBeLessThan(page.indexOf("12 months</a>"));
    expect(page.indexOf("12 months</a>")).toBeLessThan(page.indexOf("All time</a>"));
    expect(page).not.toContain("UTC");

    // Each control keeps the other's choice in its links.
    const monthly = main((await dashboard.get("/analytics?days=all&bucket=month")).html);
    // All time starts at the first recorded day, Nov 23, so its one month is partial.
    expect(monthly).toContain('<th scope="row">Nov 2026 (partial)</th><td class="r">1</td>');
    expect(monthly.match(/<th scope="row">/g)).toHaveLength(1);
    expect(monthly).toContain(
      '<a href="/analytics?days=all&amp;bucket=month" aria-current="true">Month</a>',
    );
    expect(monthly).toContain('<a href="/analytics?bucket=month">30 days</a>');
    expect(monthly).toContain(
      '<a href="/analytics?days=all&amp;bucket=month" aria-current="true">All time</a>',
    );
  });

  it("groups every chart and the table by week, naming each week and its partial ends", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    // Nov 19 to Nov 25: the end of the week of Nov 16 and the start of the week of Nov 23.
    const page = main((await dashboard.get("/analytics?days=7&bucket=week")).html);

    expect(page).toContain("<h2>Finished tasks per week</h2>");
    expect(page).toContain('aria-label="Merged, reverted, and abandoned tasks per week: 1 merged');
    expect(page).toContain(
      'data-tip="Week of Nov 23 (partial)\nMerged 1\nReverted 0\nAbandoned 0"',
    );
    expect(page).toContain(
      'data-tip="Week of Nov 16 (partial)\nMerged 0\nReverted 0\nAbandoned 0"',
    );
    expect(page).toContain('data-tip="Week of Nov 23 (partial)\nPRs 1"');
    expect(page).toContain('data-tip="Week of Nov 23 (partial)\nMedian cycle time 4.0 h"');
    expect(page).toContain('data-tip="Week of Nov 16 (partial)\nMedian cycle time: no reading"');
    // Two weeks in each of seven charts, twice in the four with a narrow drawing.
    expect(page.match(/<g class="hit"/g)).toHaveLength(22);
    expect(page).toContain('aria-label="Weekly numbers"');
    expect(page).toContain('<th scope="col">Week</th>');
    expect(page).toContain(
      '<tr><th scope="row">Week of Nov 23 (partial)</th><td class="r">1</td><td class="r">0</td><td class="r">0</td><td class="r">1</td><td class="r">1</td><td class="r">0</td><td class="r">4.0</td><td class="r">0.00</td><td class="r">0.00</td><td class="r">0</td><td class="r">0</td><td class="r"></td><td class="r"></td></tr>',
    );
    expect(page.match(/<th scope="row">/g)).toHaveLength(2);
  });

  it("groups by calendar month, naming the month and its year", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?days=90&bucket=month")).html);

    expect(page).toContain("<h2>Finished tasks per month</h2>");
    expect(page).toContain('data-tip="Nov 2026 (partial)\nMerged 1\nReverted 0\nAbandoned 0"');
    expect(page).toContain('data-tip="Oct 2026\nMerged 0\nReverted 0\nAbandoned 0"');
    expect(page).toContain('data-tip="Aug 2026 (partial)\nMerged 0\nReverted 0\nAbandoned 0"');
    expect(page).toContain('<th scope="row">Nov 2026 (partial)</th>');
    expect(page.match(/<th scope="row">/g)).toHaveLength(4);
  });

  it("falls back to days for a bucket or period it does not offer", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    const page = main((await dashboard.get("/analytics?bucket=year&days=12")).html);

    expect(page).toContain('<a href="/analytics" aria-current="true">Day</a>');
    expect(page).toContain('<a href="/analytics" aria-current="true">30 days</a>');
    expect(page).toContain("<h2>Finished tasks per day</h2>");
    expect(page).toContain('data-tip="Nov 23\nMerged 1\nReverted 0\nAbandoned 0"');
    expect(page.match(/<th scope="row">/g)).toHaveLength(30);
  });

  it("charts the project the sidebar picker is set to", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);
    shipped(dashboard.h, "octo/lib", 2);
    shipped(dashboard.h, "octo/lib", 3);

    const response = await fetch(`${dashboard.base}/analytics?project=octo%2Flib`, {
      headers: { cookie: `${dashboard.cookie}; ${PROJECT_COOKIE}=octo%2Fapp` },
    });
    const page = main(await response.text());

    expect(page).toContain("<li><b>1</b><span>PRs</span></li>");
    expect(page).toContain("<li><b>1</b><span>Review rounds</span>");
  });

  it("counts days in the viewer's zone", async () => {
    dashboard = await startDashboard();
    shipped(dashboard.h, "octo/app", 1);

    // NOW is noon UTC on Nov 25, which is already Nov 26 at UTC+14.
    const response = await fetch(`${dashboard.base}/analytics?days=7`, {
      headers: { cookie: `${dashboard.cookie}; ${ZONE_COOKIE}=Pacific%2FKiritimati` },
    });
    const page = main(await response.text());

    expect(page.match(/<th scope="row">/g)).toHaveLength(7);
    expect(page).toContain('<th scope="row">Nov 26</th>');
    expect(page).not.toContain('<th scope="row">Nov 19</th>');
  });

  it("does not reload itself", async () => {
    dashboard = await startDashboard();

    expect((await dashboard.get("/analytics")).html).not.toContain('http-equiv="refresh"');
  });

  it("says when there is nothing to chart", async () => {
    dashboard = await startDashboard();

    const page = main((await dashboard.get("/analytics")).html);

    expect(page).toContain('<p class="empty">Nothing to chart yet.</p>');
    expect(page).toContain('aria-label="Period"');
    expect(page).not.toContain('role="img"');
    expect(page).not.toContain('class="totals"');
  });

  it("shows the store error banner when the store cannot be read", async () => {
    dashboard = await startDashboard();
    dashboard.h.db.close();

    const { status, html } = await dashboard.get("/analytics?days=7");
    const page = main(html);

    expect(status).toBe(200);
    expect(page).toContain("Hephaestus could not read its store");
    expect(page).toContain("The numbers could not be read.");
    expect(page).toContain('<a href="/analytics?days=7" aria-current="true">7 days</a>');
    expect(page).not.toContain('role="img"');
  });
});
