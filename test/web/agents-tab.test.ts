import { afterEach, describe, expect, it } from "vitest";
import { sampleConfig } from "../config/fixtures.js";
import { ROLES } from "../../src/config/document.js";
import { ROLE_TOOLS } from "../../src/factory/mcp.js";
import { pageText, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

/** A dashboard whose config gives the lead two skills, the coding threads one, and octo/app another. */
async function start(): Promise<void> {
  dashboard = await startDashboard({ configRepo: "octo/hephaestus-config" });
  const config = sampleConfig();
  config.skills["commit-style"] = { "SKILL.md": "---\ndescription: Write commits.\n---\n" };
  config.skills["frontend-checks"] = { "SKILL.md": "# Frontend\n" };
  config.factory.threadSkills = ["commit-style"];
  config.skills["lead-notes"] = { "SKILL.md": "# Lead\n" };
  config.roles.lead.skills = ["triage", "lead-notes"];
  const app = config.projects["octo/app"];
  if (app === undefined) throw new Error("no project");
  app.skills = ["frontend-checks"];
  const version = dashboard.store.createVersion({
    document: config,
    author: "owner",
    message: "",
    parentId: 1,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
}

function sectionOf(html: string, title: string): string {
  const start = html.indexOf(`<h2>${title}`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

/** The text of each top-level span in the html, which is a grid row's or its head's cells. */
function cellsOf(html: string): string[] {
  const cells: string[] = [];
  let depth = 0;
  let start = 0;
  for (const tag of html.matchAll(/<(\/?)span\b[^>]*>/g)) {
    if (tag[1] === "") {
      if (depth === 0) start = tag.index + tag[0].length;
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) cells.push(pageText(html.slice(start, tag.index)).trim());
    }
  }
  return cells;
}

/** Each instruction set's row on the Agents tab, its cells keyed by their column's heading. */
function instructionRows(section: string): [string, Record<string, string>][] {
  const list = section.indexOf("<ul");
  const head = cellsOf(section.slice(section.lastIndexOf("<div", list), list));
  return [...section.matchAll(/<a [^>]*href="\/settings\/agents\/(\w+)"[^>]*>(.*?)<\/a>/g)].map(
    (match) => {
      const cells = cellsOf(match[2] ?? "");
      return [
        match[1] ?? "",
        Object.fromEntries(head.map((label, at) => [label, cells[at] ?? ""])),
      ];
    },
  );
}

describe("Agents tab instructions", () => {
  it("lists the six sets as a table of one-line descriptions, the model, and the skill count", async () => {
    await start();

    const html = sectionOf((await current().get("/settings/agents")).html, "Instructions");

    const rows = instructionRows(html);
    expect(rows.map(([name]) => name)).toEqual([
      "communicator",
      "lead",
      "improver",
      "screener",
      "auditor",
      "threads",
    ]);
    const skills: Record<string, string> = {
      communicator: "1",
      lead: "2",
      improver: "0",
      screener: "0",
      auditor: "0",
      threads: "1 + project",
    };
    for (const [name, row] of rows) {
      expect(row["What it does"], name).not.toBe("");
      expect(row["Model"], name).toBe(name === "threads" ? "coding" : "planning");
      expect(row["Skills"], name).toBe(skills[name]);
    }
    expect(html).toMatch(/<a [^>]*href="\/settings\/models\/planning"/);
    expect(html).toMatch(/<a [^>]*href="\/settings\/models"/);
  });

  it("gives each role's page what starts it, its model, its tools, and a link to the skills", async () => {
    await start();

    const { html } = await current().get("/settings/agents/lead");

    const head = html.slice(0, html.indexOf("<h2>"));
    expect(pageText(head)).toContain(ROLES.lead.startedBy);
    expect(head).toMatch(/<a [^>]*href="\/settings\/models\/planning"/);
    const tools = sectionOf(html, "Tools");
    const listed = [...tools.matchAll(/<code>(\w+)<\/code>/g)].map((match) => match[1]);
    expect(listed).toEqual(expect.arrayContaining(["file_issue", "start_work"]));
    expect([...listed].sort()).toEqual([...ROLE_TOOLS.lead].sort());
    expect(sectionOf(html, "Skills it loads")).toMatch(
      /<a [^>]*href="\/settings\/agents#skills"[^>]*>Manage skills<\/a>/,
    );
  });

  it("puts the instructions after the tools and skills, and the shipped text in a fold after them", async () => {
    await start();

    const { html } = await current().get("/settings/agents/lead");

    const order = [
      "<h2>Tools",
      "<h2>Skills it loads",
      "<h2>Your instructions",
      "Shipped with Hephaestus (read-only, ",
    ].map((marker) => html.indexOf(marker));
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain(
      '<label class="message"><span>What changed</span><input type="text" name="message" value=""></label>',
    );
  });
});

describe("Agents tab skills", () => {
  it("is a table of each skill with what loads it and its file count, linking a project's", async () => {
    await start();

    const html = sectionOf((await current().get("/settings/agents")).html, "Skills");

    expect(html).toContain('<span>Skill</span><span>Used by</span><span class="r">Files</span>');
    expect(html).toContain(
      '<a class="title" href="/settings/skills/commit-style">commit-style</a><span class="subline">Write commits.</span>',
    );
    expect(html).toContain("<span>Coding threads</span>");
    expect(html).toContain('octo/app&#39;s threads <a href="/projects/octo/app">project</a>');
  });
});
