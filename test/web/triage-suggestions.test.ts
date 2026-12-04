import { afterEach, describe, expect, it } from "vitest";
import type { SuggestionInput } from "../../src/factory/screener.js";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { sampleConfig } from "../config/fixtures.js";
import { NOW, setUp, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const HOUR = 3_600_000;

async function start(): Promise<Dashboard> {
  dashboard = await startDashboard(setUp());
  return dashboard;
}

/** Opens an outside issue on GitHub and lets intake record it `hoursAgo` before the page's clock. */
async function outside(
  d: Dashboard,
  number: number,
  hoursAgo: number,
  title = `Issue ${String(number)}`,
): Promise<void> {
  d.h.github.issues.set(number, { number, title, body: "Body", author: "stranger", state: "OPEN" });
  d.h.setClock(NOW - hoursAgo * HOUR);
  await d.h.intake.poll();
  d.h.setClock(NOW);
}

const BASE: SuggestionInput = {
  verdict: "admit",
  reason: "The crash is real and the fix is small.",
  size: "S",
  urgency: "high",
  urgency_reason: "Every merge fails until it is fixed.",
  related: [],
  duplicates: [],
  summary: "Guard the merge against an empty branch list.",
  addressed_to_agent: false,
};

/** Stores a suggestion for an issue as a screener run would. */
function suggest(d: Dashboard, number: number, fields: Partial<SuggestionInput> = {}): void {
  const run = d.screener.open("octo/app", number);
  d.screener.submit({ ...BASE, ...fields });
  d.screener.close(run, "suggested");
}

const key = (number: number): string => encodeURIComponent(`octo/app#${String(number)}`);

/** The detail pane's HTML. */
function detail(html: string): string {
  const start = html.indexOf('<section class="tri-detail"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

/** The list's HTML. */
function list(html: string): string {
  const start = html.indexOf('<section class="tri-list"');
  return html.slice(start, html.indexOf("</section>", start));
}

const SUGGEST_AGAIN = 'action="/triage/suggest-again"';

describe("Triage suggestions", () => {
  it("points a nested sub-issue named in the address to its tree's suggestion, though the filter hides the tree", async () => {
    const d = await start();
    d.h.github.add({ number: 1, title: "Epic" });
    d.h.github.add({ number: 2, title: "Part", parent: 1 });
    await d.h.intake.poll();
    suggest(d, 1, { verdict: "reject" });

    const pane = detail((await d.get(`/triage?verdict=admit&issue=${key(2)}`)).html);

    expect(pane).toContain("The suggestion covers the whole tree, on");
    expect(pane).toContain(`href="/triage?verdict=admit&amp;issue=${key(1)}"`);
  });

  it("points a sub-issue to its tree's suggestion while the picker shows only its project", async () => {
    const d = await start();
    const document = sampleConfig();
    document.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    const version = d.store.createVersion({
      document,
      author: "t",
      message: "second",
      parentId: d.store.list()[0]?.id ?? 1,
    });
    d.store.approve(version.id);
    d.store.markDeployed(version.id);
    d.h.config.projects["octo/site"] = { policy: { preset: "standard", overrides: {} } };
    d.h.github.add({ number: 1, title: "Epic" });
    d.h.github.addIn("octo/site", { number: 20, title: "Site part", parent: 1 });
    await d.h.intake.poll();
    suggest(d, 1, { verdict: "reject" });

    const response = await fetch(`${d.base}/triage`, {
      headers: { cookie: `${d.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent("octo/site")}` },
    });
    const pane = detail(await response.text());

    expect(pane).toContain("Site part");
    expect(pane).not.toContain('aria-busy="true"');
    expect(pane).toContain("The suggestion covers the whole tree, on");
  });

  it("shows a tree's suggestion on its entry, and points a nested sub-issue's pane to it", async () => {
    const d = await start();
    d.h.github.add({ number: 1, title: "Epic" });
    d.h.github.add({ number: 2, title: "Part", parent: 1 });
    d.h.setClock(NOW - 5 * HOUR);
    await d.h.intake.poll();
    d.h.setClock(NOW);
    suggest(d, 1, { verdict: "reject" });

    const page = (await d.get("/triage")).html;
    const row = (number: number): string =>
      new RegExp(
        `<li class="q[^"]*" data-depth="\\d+" data-key="octo/app#${String(number)}">[\\s\\S]*?</li>`,
      ).exec(list(page))?.[0] ?? "";
    expect(row(1)).toContain('class="sg reject"');
    expect(row(2)).not.toContain('class="sg');
    expect(detail(page)).toContain("<h3>Suggestion</h3>");

    const nested = detail((await d.get(`/triage?issue=${key(2)}`)).html);
    expect(nested).not.toContain("<h3>Suggestion</h3>");
    expect(nested).not.toContain('aria-busy="true"');
    expect(nested).toContain("The suggestion covers the whole tree, on");
    expect(nested).toContain(`href="/triage?issue=${key(1)}"`);
  });

  it("shows the suggestion's verdict, reason, size, urgency, links, and the work, all escaped", async () => {
    const d = await start();
    await outside(d, 3, 9, "Add <login>");
    await outside(d, 4, 8);
    await outside(d, 7, 5);
    suggest(d, 7, {
      reason: "Real <b>crash</b>.",
      urgency_reason: "Merges <fail>.",
      related: [3],
      duplicates: [4],
      summary: "Guard <merge>.",
    });

    const pane = detail((await d.get(`/triage?issue=${key(7)}`)).html);

    expect(pane).toContain("<h3>Suggestion</h3>");
    expect(pane).toMatch(/class="sg admit"><svg[^]*?<\/svg>Admit<\/span>/);
    expect(pane).toContain("Real &lt;b&gt;crash&lt;/b&gt;.");
    expect(pane).toContain("<dt>Size</dt><dd>Small</dd>");
    expect(pane).toContain("<dt>Urgency</dt><dd>High. Merges &lt;fail&gt;.</dd>");
    expect(pane).toContain(">#3 Add &lt;login&gt;</a>");
    expect(pane).toMatch(/<dt>Duplicate of<\/dt><dd><a [^>]*href="\/triage\?issue=octo%2Fapp%234"/);
    expect(pane).toContain("<h3>What the work would be</h3>");
    expect(pane).toContain("Guard &lt;merge&gt;.");
    expect(pane).toContain(SUGGEST_AGAIN);
    expect(pane).not.toContain("<b>crash</b>");
  });

  it("shows Reading while a run is queued, with Suggest again", async () => {
    const d = await start();
    await outside(d, 7, 5);
    await d.suggestions.suggestAgain("octo/app", 7);

    const pane = detail((await d.get("/triage")).html);

    expect(pane).toContain('aria-busy="true"');
    expect(pane).toContain("Reading the issue and its comments");
    expect(pane).toContain(SUGGEST_AGAIN);
    expect(list((await d.get("/triage")).html)).toContain("Reading");
  });

  it("shows a suggestion made from older text as out of date while it is read again", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "reject" });
    d.h.db
      .prepare("UPDATE issues SET text_hash = 'newer', suggest_queued_at = ? WHERE number = 7")
      .run(new Date(NOW).toISOString());

    const pane = detail((await d.get("/triage")).html);

    expect(pane).toContain("Out of date");
    expect(pane).toContain("The issue changed since this suggestion");
    expect(pane).toContain(">Reject</span>");
    expect(pane).toContain(SUGGEST_AGAIN);
  });

  it("shows No suggestion with the reason when the run failed, with Suggest again", async () => {
    const d = await start();
    await outside(d, 7, 5);
    const run = d.screener.open("octo/app", 7);
    d.screener.close(run, "failed", "The run took <5> minutes.");

    const page = (await d.get("/triage")).html;
    const pane = detail(page);

    expect(pane).toContain("No suggestion");
    expect(pane).toContain("The run took &lt;5&gt; minutes.");
    expect(pane).toContain("You can still admit or reject it yourself.");
    expect(pane).toContain(SUGGEST_AGAIN);
    expect(list(page)).toContain("No suggestion");
  });

  it("queues a run on Suggest again and goes back to the issue", async () => {
    const d = await start();
    await outside(d, 7, 5);
    const run = d.screener.open("octo/app", 7);
    d.screener.close(run, "failed", "No luck.");

    const response = await d.post("/triage/suggest-again", {
      issue: "octo/app#7",
      back: `/triage?issue=${key(7)}`,
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/triage?issue=${key(7)}&notice=suggesting-again`,
    );
    expect(d.suggestions.state("octo/app", 7).kind).toBe("reading");
  });

  it("offers the draft question in an editable field and posts the edited text, then shows Asked", async () => {
    const d = await start();
    await outside(d, 7, 5);
    await outside(d, 8, 4);
    suggest(d, 7, { verdict: "ask", question: "Which <branch> failed?" });

    const pane = detail((await d.get("/triage")).html);
    expect(pane).toContain('<form method="post" action="/triage/ask"');
    expect(pane).toMatch(
      /<textarea id="question" name="question"[^>]*>Which &lt;branch&gt; failed\?<\/textarea>/,
    );
    expect(pane).toContain("Post question");
    expect(pane).not.toContain("holds a link");

    const made = /name="made" value="([^"]+)"/.exec(pane)?.[1] ?? "";
    const response = await d.post("/triage/ask", {
      issue: "octo/app#7",
      question: "Which branch failed, and when?",
      made,
      back: `/triage?issue=${key(7)}`,
    });

    expect(response.headers.get("location")).toBe(`/triage?issue=${key(7)}&notice=asked`);
    expect(d.h.github.comments).toEqual([
      { repo: "octo/app", number: 7, body: "Which branch failed, and when?" },
    ]);
    expect(d.h.intake.issue("octo/app", 7)?.state).toBe("awaiting-owner");
    const page = (await d.get(`/triage?issue=${key(7)}`)).html;
    expect(list(page)).toMatch(/class="sg asked"><svg[^]*?<\/svg>Asked<\/span>/);
    expect(detail(page)).toContain("You posted the question");
    expect(detail(page)).toContain("https://github.com/octo/app/issues/7#issuecomment-1");
    expect(detail(page)).not.toContain('action="/triage/ask"');
  });

  it("posts a question once, and only while the open suggestion is the ask it was drafted for", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "Which branch?" });
    const made = /name="made" value="([^"]+)"/.exec(detail((await d.get("/triage")).html))?.[1];
    expect(made).toBeDefined();
    const fields = { issue: "octo/app#7", question: "Which branch?", made: made ?? "" };

    await d.post("/triage/ask", fields);
    const again = await d.post("/triage/ask", fields);
    expect(again.headers.get("location")).toBe("/triage?notice=ask-stale");
    expect(d.h.github.comments).toHaveLength(1);

    await outside(d, 8, 4);
    suggest(d, 8, { verdict: "ask", question: "Old?" });
    suggest(d, 8, { verdict: "admit" });
    const changed = await d.post("/triage/ask", {
      issue: "octo/app#8",
      question: "Old?",
      made: "x",
    });
    expect(changed.headers.get("location")).toBe("/triage?notice=ask-stale");
    expect(d.h.github.comments).toHaveLength(1);
  });

  it("keeps the edited question on the page when GitHub refuses it, and says to check GitHub", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "Which branch?" });
    const made =
      /name="made" value="([^"]+)"/.exec(detail((await d.get("/triage")).html))?.[1] ?? "";
    d.h.github.pullNumbers.add(7);

    const response = await d.post("/triage/ask", {
      issue: "octo/app#7",
      question: "Which <branch>, edited?",
      made,
    });

    expect(response.status).toBe(200);
    const page = await response.text();
    expect(detail(page)).toContain(">Which &lt;branch&gt;, edited?</textarea>");
    expect(page).toContain("Check the issue on GitHub before you post it again.");
  });

  it("posts a long question in any script", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "Which branch?" });
    const made =
      /name="made" value="([^"]+)"/.exec(detail((await d.get("/triage")).html))?.[1] ?? "";

    const question = "設".repeat(4000);
    const response = await d.post("/triage/ask", { issue: "octo/app#7", question, made });

    expect(response.headers.get("location")).toBe("/triage?notice=asked");
    expect(d.h.github.comments[0]?.body).toBe(question);
  });

  it("opens an issue named in the address even when the verdict filter leaves it out", async () => {
    const d = await start();
    await outside(d, 5, 9);
    await outside(d, 6, 8);
    suggest(d, 5, { verdict: "ask", question: "Why?", related: [6] });
    suggest(d, 6, { verdict: "admit" });

    const page = (await d.get(`/triage?verdict=ask&issue=${key(6)}`)).html;

    expect(detail(page)).toContain('<span class="num">#6</span>');
    expect(page).toContain('aria-current="true">Ask');
  });

  it("counts an asked issue as Ask on Home whatever its newer suggestion says", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "Why?" });
    const made =
      /name="made" value="([^"]+)"/.exec(detail((await d.get("/triage")).html))?.[1] ?? "";
    await d.post("/triage/ask", { issue: "octo/app#7", question: "Why?", made });
    suggest(d, 7, { verdict: "admit" });

    expect((await d.get("/")).html).toContain("Suggested: admit 0, reject 0, ask 1.");
  });

  it("refuses an empty question and posts nothing", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "Which branch?" });

    const response = await d.post("/triage/ask", { issue: "octo/app#7", question: "  " });

    expect(response.headers.get("location")).toBe("/triage?notice=ask-empty");
    expect(d.h.github.comments).toEqual([]);
  });

  it("warns about a link in the draft question, and still posts it", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { verdict: "ask", question: "See https://example.test/x for the log?" });

    const pane = detail((await d.get("/triage")).html);
    expect(pane).toContain("The draft holds a link. Check where it goes before you post it.");

    const made = /name="made" value="([^"]+)"/.exec(pane)?.[1] ?? "";
    await d.post("/triage/ask", {
      issue: "octo/app#7",
      question: "See https://example.test/x",
      made,
    });
    expect(d.h.github.comments).toHaveLength(1);
  });

  it("shows one warning line when the issue holds text addressed to an AI agent", async () => {
    const d = await start();
    await outside(d, 7, 5);
    suggest(d, 7, { addressed_to_agent: true });

    const pane = detail((await d.get("/triage")).html);

    expect(pane.match(/addressed to an AI agent/g)).toHaveLength(1);
  });

  it("shows each issue's verdict in the list and filters by it, with counts", async () => {
    const d = await start();
    await outside(d, 5, 9);
    await outside(d, 6, 8);
    await outside(d, 7, 7);
    await outside(d, 8, 6);
    suggest(d, 5, { verdict: "admit", size: "M" });
    suggest(d, 6, { verdict: "reject" });
    suggest(d, 7, { verdict: "ask", question: "Why?" });

    const page = (await d.get("/triage?sort=new")).html;
    expect(page).toContain('aria-label="Filter by suggestion"');
    expect(page).toMatch(
      /href="\/triage\?sort=new"[^>]*aria-current="true">All<span class="muted">&nbsp;4<\/span>/,
    );
    expect(page).toContain(
      'href="/triage?sort=new&amp;verdict=admit">Admit<span class="muted">&nbsp;1</span>',
    );
    expect(page).toContain(
      'href="/triage?sort=new&amp;verdict=reject">Reject<span class="muted">&nbsp;1</span>',
    );
    expect(page).toContain(
      'href="/triage?sort=new&amp;verdict=ask">Ask<span class="muted">&nbsp;1</span>',
    );
    expect(list(page)).toContain("<span>size M</span>");

    const admits = (await d.get("/triage?verdict=admit")).html;
    expect(list(admits)).toContain("#5");
    expect(list(admits)).not.toContain("#6");
    expect(list(admits)).not.toContain("#8");
  });

  it("filters to the issues whose suggestion is still being read", async () => {
    const d = await start();
    await outside(d, 5, 9);
    await outside(d, 6, 8);
    suggest(d, 5);

    const page = (await d.get("/triage")).html;
    expect(page).toContain(
      'href="/triage?verdict=reading">Reading<span class="muted">&nbsp;1</span>',
    );
    expect(page).toContain('<option value="reading">Reading (1)</option>');
    const reading = list((await d.get("/triage?verdict=reading")).html);
    expect(reading).toContain("#6");
    expect(reading).not.toContain("#5");
  });

  it("shows the counts of each suggested verdict on Home's Triage row", async () => {
    const d = await start();
    await outside(d, 5, 9);
    await outside(d, 6, 8);
    await outside(d, 7, 7);
    suggest(d, 5);
    suggest(d, 6, { verdict: "ask", question: "Why?" });

    const { html } = await d.get("/");

    expect(html).toContain("Suggested: admit 1, reject 0, ask 1. Still reading: 1.");
  });

  it("shows no suggestion, verdict filter, or verdict counts while suggestions are off", async () => {
    const d = await start();
    const config = sampleConfig();
    config.factory.suggestions = false;
    const version = d.store.createVersion({
      document: config,
      author: "t",
      message: "off",
      parentId: d.store.list()[0]?.id ?? 0,
    });
    d.store.approve(version.id);
    d.store.markDeployed(version.id);
    await outside(d, 7, 5);
    suggest(d, 7);

    const page = (await d.get("/triage")).html;
    expect(page).not.toContain("<h3>Suggestion</h3>");
    expect(page).not.toContain("Filter by suggestion");
    expect(list(page)).not.toContain('class="sg');
    expect((await d.get("/")).html).not.toContain("Suggested:");
    const response = await d.post("/triage/suggest-again", { issue: "octo/app#7" });
    expect(response.headers.get("location")).toBe("/triage?notice=suggestions-off");
  });
});

describe("Triage filter on a phone", () => {
  it("offers the verdict filter as a select that keeps the sort", async () => {
    const d = await start();
    await outside(d, 1, 5);
    await outside(d, 2, 4);
    suggest(d, 1, { verdict: "reject" });
    suggest(d, 2, { verdict: "admit" });

    const { html } = await d.get("/triage?sort=new&verdict=reject");

    expect(html).toContain(
      '<form class="tabsel" method="get" action="/triage"><select name="verdict" aria-label="Filter by suggestion" data-submit-on-change><option value="">All (2)</option><option value="admit">Admit (1)</option><option value="reject" selected>Reject (1)</option><option value="ask">Ask (0)</option><option value="reading">Reading (0)</option></select>',
    );
    expect(html).toMatch(
      /<form class="tabsel"[^]*?<input type="hidden" name="sort" value="new">[^]*?<\/form>/,
    );
  });
});
