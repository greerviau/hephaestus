import { afterEach, describe, expect, it } from "vitest";
import { sampleConfig } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

/** A dashboard whose config gives the coding threads one skill and octo/app another. */
async function start(): Promise<void> {
  dashboard = await startDashboard({ configRepo: "octo/hephaestus-config" });
  const config = sampleConfig();
  config.skills["commit-style"] = { "SKILL.md": "---\ndescription: Write commits.\n---\n" };
  config.skills["frontend-checks"] = { "SKILL.md": "# Frontend\n" };
  config.factory.threadSkills = ["commit-style"];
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

describe("Agents tab instructions", () => {
  it("lists the six sets as a table of one-line descriptions, the model, and the skill count", async () => {
    await start();

    const html = sectionOf((await current().get("/settings/agents")).html, "Instructions");

    expect(html).toContain(
      '<span>Agent</span><span class="desc">What it does</span><span class="c-model">Model</span><span class="r">Skills</span>',
    );
    const rows = [...html.matchAll(/<a class="grid-row" href="\/settings\/agents\/(\w+)"/g)].map(
      (match) => match[1],
    );
    expect(rows).toEqual(["communicator", "lead", "improver", "screener", "auditor", "threads"]);
    expect(html).toContain(
      '<span class="title">Communicator</span></span><span class="desc">Answers you in chat and turns requests into issues.</span><span class="c-model">planning</span><span class="r">1</span>',
    );
    expect(html).toContain(
      "Runs each project&#39;s audits on their schedules and files findings to Triage or as tasks, by each audit&#39;s admission. Reads only.",
    );
    expect(html).toContain(
      '<span class="c-model">coding</span><span class="r">1 <span class="muted">+ project</span></span>',
    );
    expect(html).toContain(
      'planning: <a href="/settings/models/planning">the planning and chat model</a>. coding: <a href="/settings/models">the coding models</a>.',
    );
    expect(html).not.toContain("file_issue");
  });

  it("gives each role's page what starts it, its model, its tools, and a link to the skills", async () => {
    await start();

    const { html } = await current().get("/settings/agents/lead");

    expect(html).toContain(
      '<span class="facts"><span><span class="k">started by</span>an admitted or returned task, or an escalation</span><span><span class="k">model</span><a href="/settings/models/planning">planning and chat</a></span></span>',
    );
    const tools = sectionOf(html, "Tools");
    expect(tools).toContain('<span class="r">what it can change</span>');
    expect(tools).toMatch(/<code>file_issue<\/code>, <code>start_work<\/code>/);
    expect(tools).toMatch(/It also reads with <code>\w+<\/code>/);
    expect(sectionOf(html, "Skills it loads")).toContain(
      '<a href="/settings/agents#skills">Manage skills</a>',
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
