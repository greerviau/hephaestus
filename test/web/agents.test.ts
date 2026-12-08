import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROLE_NAMES, ROLES, type FactoryConfig } from "../../src/config/document.js";
import { ROLE_TOOLS, changeTools } from "../../src/factory/mcp.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { escapeHtml } from "../../src/web/html.js";
import { sampleConfig, saveSettingsOf } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard;
let base: number;

/** A config with two skills: `triage` loaded by the communicator and by coding threads, `brief` by nothing. */
function agentsConfig(): FactoryConfig {
  const config = sampleConfig();
  config.skills = {
    triage: {
      "SKILL.md":
        "---\nname: triage\ndescription: Decide whether an issue is <ready>.\n---\n\n# Triage\n",
      "examples/good.md": "A good one.\n",
    },
    brief: { "SKILL.md": "# Brief\n" },
  };
  config.factory.threadSkills = ["triage"];
  return config;
}

/** The row of the Agents tab that links to an instruction set's page. */
function agentRow(html: string, name: string): string {
  const row = new RegExp(`<a class="grid-row" href="/settings/agents/${name}".*?</a>`, "s").exec(
    html,
  );
  return row?.[0] ?? "";
}

beforeEach(async () => {
  dashboard = await startDashboard({
    configRepo: "octo/hephaestus-config",
    deploy: (id) => {
      dashboard.store.markDeployed(id);
      return Promise.resolve({});
    },
  });
  const version = dashboard.store.createVersion({
    document: agentsConfig(),
    author: "owner",
    message: "Two skills",
    parentId: 1,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  base = version.id;
});

afterEach(async () => {
  await dashboard.close();
});

function post(path: string, fields: Record<string, string | string[]>): Promise<Response> {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) body.append(name, one);
  }
  return fetch(`${dashboard.base}${path}`, {
    method: "POST",
    headers: { cookie: dashboard.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    redirect: "manual",
  });
}

function newest(): { id: number; state: string; message: string; document: FactoryConfig } {
  const version = dashboard.store.list()[0];
  if (version === undefined) throw new Error("no version");
  return version;
}

function unescape(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** What a browser sends when the owner presses Save on the editor form of a page, as the page came back. */
function editorFields(html: string, action: string): Record<string, string | string[]> {
  const form =
    new RegExp(`<form class="form wide" method="post" action="${action}">(.*?)</form>`, "s").exec(
      html,
    )?.[1] ?? "";
  const fields: Record<string, string | string[]> = {};
  for (const [, name, value] of form.matchAll(
    /<input type="hidden" name="([^"]*)" value="([^"]*)">/g,
  )) {
    fields[name ?? ""] = unescape(value ?? "");
  }
  fields.text = unescape(
    /<textarea[^>]* name="text"[^>]*>\n(.*?)<\/textarea>/s.exec(form)?.[1] ?? "no editor",
  );
  fields.message = unescape(/ name="message" value="([^"]*)"/.exec(form)?.[1] ?? "");
  fields.skills = [
    ...form.matchAll(/<input type="checkbox" name="skills" value="([^"]*)" checked>/g),
  ].map(([, skill]) => unescape(skill ?? ""));
  if (form.includes('name="deploy" value="on" checked')) fields.deploy = "on";
  return fields;
}

/** Another edit that lands while a form is open: a deployed version on top of `base`. */
function editMeanwhile(change: (config: FactoryConfig) => void): number {
  const document = agentsConfig();
  change(document);
  const version = dashboard.store.createVersion({
    document,
    author: "owner",
    message: "Meanwhile",
    parentId: base,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  return version.id;
}

describe("A stale editor form", () => {
  it("comes back with the saved skill text, so saving again cannot undo a newer edit", async () => {
    const newer = editMeanwhile((config) => {
      const files = config.skills.triage;
      if (files !== undefined) files["SKILL.md"] = "# Triage, rewritten\n";
    });

    const refused = await post("/settings/skills/triage", {
      parentId: String(base),
      file: "SKILL.md",
      text: "# Triage, my <stale> draft\n",
      message: "Mine",
      deploy: "on",
    });
    const html = await refused.text();

    expect(refused.status).toBe(400);
    expect(newest().id).toBe(newer);
    // The editor holds the saved text; what was typed is kept where it cannot be sent.
    const again = editorFields(html, "/settings/skills/triage");
    expect(again.parentId).toBe(String(newer));
    expect(again.text).toBe("# Triage, rewritten\n");
    expect(html).toContain("The config changed since the page was loaded");
    expect(html).toContain(
      `Version ${String(newer)} is now the current one, and this form was built from version ${String(base)}`,
    );
    expect(html).toMatch(
      /<textarea id="typed-text" class="config" readonly[^>]*>\n# Triage, my &lt;stale&gt; draft\n<\/textarea>/,
    );
    expect(html).not.toMatch(/<textarea[^>]*name="text"[^>]*>\n# Triage, my/);

    await post("/settings/skills/triage", again);

    expect(newest().document.skills.triage?.["SKILL.md"]).toBe("# Triage, rewritten\n");
    for (const version of dashboard.store.list()) {
      expect(version.document.skills.triage?.["SKILL.md"]).not.toContain("my <stale> draft");
    }
  });

  it("comes back with the saved instructions and skills, so saving again drops no skill a newer edit added", async () => {
    const newer = editMeanwhile((config) => {
      config.roles.lead.persona = "Lead, rewritten.";
      config.roles.lead.skills = ["brief"];
    });

    const refused = await post("/settings/agents/lead", {
      parentId: String(base),
      text: "Lead, my stale draft.",
      skills: ["triage"],
      message: "Mine",
      deploy: "on",
    });
    const html = await refused.text();

    expect(refused.status).toBe(400);
    expect(html).toContain("The config changed since the page was loaded");
    const again = editorFields(html, "/settings/agents/lead");
    expect(again).toMatchObject({
      parentId: String(newer),
      text: "Lead, rewritten.",
      skills: ["brief"],
    });
    expect(html).toMatch(
      /<textarea id="typed-text" class="config" readonly[^>]*>\nLead, my stale draft\.<\/textarea>/,
    );
    expect(html).toContain("You had ticked: triage.");

    await post("/settings/agents/lead", again);

    expect(newest().document.roles.lead).toMatchObject({
      persona: "Lead, rewritten.",
      skills: ["brief"],
    });
  });

  it("keeps the version a form was built from when it is refused for another reason", async () => {
    const refused = await post("/settings/agents/lead", {
      parentId: String(base),
      text: "Typed.",
      skills: ["ghost"],
      message: "m",
    });
    const again = editorFields(await refused.text(), "/settings/agents/lead");
    expect(again).toMatchObject({ parentId: String(base), text: "Typed." });

    // An edit lands before the owner corrects the form; the corrected form is stale, not current.
    const newer = editMeanwhile((config) => {
      config.roles.lead.persona = "Lead, rewritten.";
    });
    const corrected = await post("/settings/agents/lead", { ...again, skills: [] });

    expect(corrected.status).toBe(400);
    expect(newest().id).toBe(newer);
  });

  it("does not delete or rename a skill from a dialog built on an older version", async () => {
    const newer = editMeanwhile((config) => {
      config.roles.lead.skills = ["brief"];
    });

    const deleted = await post("/settings/skills/brief/delete", { parentId: String(base) });
    const renamed = await post("/settings/skills/brief/rename", {
      parentId: String(base),
      name: "briefing",
    });
    const created = await post("/settings/skills", { parentId: String(base), name: "fresh" });

    expect([deleted.status, renamed.status, created.status]).toEqual([400, 400, 400]);
    expect(newest().id).toBe(newer);
    // The confirm that comes back describes the skill as it is now.
    expect(await deleted.text()).toContain("Lead loads it; deleting it unloads it from Lead.");
  });
});

describe("Text too large to save", () => {
  it("refuses text over the limit of a skill file, says the limit, and keeps the text", async () => {
    const text = "x".repeat(256 * 1024 + 1);

    const skill = await post("/settings/skills/brief", {
      parentId: String(base),
      file: "SKILL.md",
      text,
      message: "Big",
      deploy: "on",
    });
    const html = await skill.text();
    expect(skill.status).toBe(400);
    expect(html).toContain("The text is larger than 256 KB, the most one file holds.");
    expect(html).toContain(`${text}</textarea>`);

    const set = await post("/settings/agents/lead", {
      parentId: String(base),
      text,
      message: "Big",
    });
    expect(set.status).toBe(400);
    expect(await set.text()).toContain("The text is larger than 256 KB");
    expect(newest().id).toBe(base);
  });

  it("says a form larger than it reads is too large", async () => {
    const response = await post("/settings/skills/brief", {
      parentId: String(base),
      file: "SKILL.md",
      text: "x".repeat(MAX_FORM_BYTES + 1),
      message: "Huge",
    });
    const html = await response.text();

    expect(response.status).toBe(413);
    expect(html).toContain("The form is too large to read");
    expect(newest().id).toBe(base);
  });
});

describe("Agents tab", () => {
  it("lists each instruction set with how many skills it loads", async () => {
    const { status, html } = await dashboard.get("/settings/agents");

    expect(status).toBe(200);
    for (const [name, title] of [
      ["communicator", "Communicator"],
      ["lead", "Lead"],
      ["improver", "Improver"],
      ["threads", "Coding threads"],
    ]) {
      expect(agentRow(html, name ?? "")).toContain(`<span class="title">${title ?? ""}</span>`);
    }
    expect(agentRow(html, "communicator")).toContain('<span class="r">1</span>');
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("says on each role's page what starts it, the tools it changes things with, and its model", async () => {
    const lead = (await dashboard.get("/settings/agents/lead")).html;

    expect(lead).toContain("admitted or returned task");
    expect(lead).toContain("<code>queue_work</code>");
    expect(lead.slice(0, lead.indexOf("It also reads"))).not.toContain("<code>get_status</code>");
    expect(lead).toContain('href="/settings/models/planning"');
    expect((await dashboard.get("/settings/agents/communicator")).html).toContain("chat message");
    const improver = (await dashboard.get("/settings/agents/improver")).html;
    expect(improver).toContain("nightly job");
    expect(improver).toContain("<code>propose_version</code>");
  });

  it("describes every role on its page from its tools, so a new role needs no page text", async () => {
    for (const role of ROLE_NAMES) {
      const page = (await dashboard.get(`/settings/agents/${role}`)).html;
      expect(page).toContain(`${ROLES[role].title} instructions</h1>`);
      expect(page).toContain(escapeHtml(ROLES[role].startedBy));
      expect(changeTools(role).length).toBeGreaterThan(0);
      const tools = page.slice(page.indexOf("<h2>Tools"), page.indexOf("It also reads"));
      for (const tool of ROLE_TOOLS[role]) {
        const shown = tools.includes(`<code>${tool}</code>`);
        expect(shown).toBe(changeTools(role).includes(tool));
      }
    }
  });

  it("says coding threads run as T3 threads on workers and links to the coding models", async () => {
    const threads = (await dashboard.get("/settings/agents/threads")).html;

    expect(threads).toContain("T3 threads on workers");
    expect(threads).toContain('href="/settings/models"');
  });

  it("lists each skill with its description, which instruction sets load it, and its file count", async () => {
    const { html } = await dashboard.get("/settings/agents");

    expect(html).toContain('href="/settings/skills/triage"');
    expect(html).toContain("Decide whether an issue is &lt;ready&gt;.");
    expect(html).toMatch(/<span>Communicator, Coding threads<\/span><span class="r">2<\/span>/);
    expect(html).toMatch(/<span class="muted">not used<\/span><\/span><span class="r">1<\/span>/);
    expect(html).toContain('popovertarget="new-skill">New skill</button>');
    expect(html).toContain('action="/settings/skills"');
  });

  it("says so when there are no skills", async () => {
    const none = agentsConfig();
    none.skills = {};
    none.roles.communicator.skills = [];
    none.factory.threadSkills = [];
    await post("/settings/json", {
      document: JSON.stringify(none),
      message: "No skills",
      parentId: String(base),
    });
    dashboard.store.approve(base + 1);
    dashboard.store.markDeployed(base + 1);

    expect((await dashboard.get("/settings/agents")).html).toContain("No skills yet.");
  });
});

describe("Instructions editor", () => {
  it("shows a role's instructions and which skills it loads", async () => {
    const { status, html } = await dashboard.get("/settings/agents/communicator");

    expect(status).toBe(200);
    expect(html).toContain("Communicator instructions</h1>");
    expect(html).toContain('<a href="/settings/agents">Agents</a>');
    expect(html).toContain("Plan the work.</textarea>");
    expect(html).toContain('name="skills" value="triage" checked');
    expect(html).toContain('name="skills" value="brief">');
    expect(html).toContain(`name="parentId" value="${String(base)}"`);
    expect(html).toContain('name="message"');
    expect(html).toContain("Deploy now");
  });

  it("says what starts it under the title and what the instruction set does beside the editor", async () => {
    const { html } = await dashboard.get("/settings/agents/communicator");

    expect(html).toContain(
      '<p class="sub"><span class="facts"><span><span class="k">started by</span>',
    );
    expect(html).toMatch(
      /<p class="hint"[^>]*>Answers the owner in chat, turns requests into GitHub issues on factory projects, and makes the changes the owner agrees to\. Leave it empty/,
    );
    const threads = (await dashboard.get("/settings/agents/threads")).html;
    expect(threads).toMatch(/<p class="hint"[^>]*>Added to every implement and review thread\. /);
  });

  it("shows a role's shipped instructions read-only, and says which of the owner's paragraphs repeat them", async () => {
    editMeanwhile((config) => {
      config.roles.lead.persona =
        "You are the lead for a software factory run by Hephaestus.\n\nAsk for tests.\n";
    });
    const { html } = await dashboard.get("/settings/agents/lead");

    expect(html).toContain("Shipped with Hephaestus");
    expect(html).toMatch(/<pre[^>]*>[^<]*`start_work`/);
    expect(html).toContain("Your instructions");
    expect(html).toContain("1 passage here repeats");
  });

  it("shows the factory thread instructions and the skills threads load", async () => {
    const { html } = await dashboard.get("/settings/agents/threads");

    expect(html).toContain("Coding threads instructions</h1>");
    expect(html).toContain(
      "Written to CLAUDE.md for Claude and AGENTS.md for Codex on each worker.",
    );
    expect(html).not.toMatch(/Factory (Claude|Codex)/);
    expect(html).toContain("Shipped with Hephaestus");
    expect(html).toContain("Nobody watches this thread");
    expect(html).toContain("# Evidence for frontend changes");
    expect(html).toContain("HTML dumps, and DOM or markup artifacts do not count as evidence");
    expect(html).toContain("# Docs and comments");
    expect(html).toContain("# Deleting code");
    expect(html).toContain("describe the code as it is now, in present tense");
    expect(html).toContain("Your instructions");
    expect(html).toContain("# Factory instructions\n</textarea>");
    expect(html).toContain('name="skills" value="triage" checked');
  });

  it("saves a role's instructions and skills as a deployed version with the message", async () => {
    const response = await post("/settings/agents/lead", {
      parentId: String(base),
      text: "Lead <carefully>.\r\nWrite a brief.\r\n",
      skills: ["brief", "triage"],
      message: "Sharpen the lead",
      deploy: "on",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/settings/agents/lead?saved=${String(base + 1)}`,
    );
    const saved = newest();
    expect(saved).toMatchObject({ state: "deployed", message: "Sharpen the lead" });
    // A browser sends a textarea's lines with CRLF; the config keeps LF.
    expect(saved.document.roles.lead).toEqual({
      persona: "Lead <carefully>.\nWrite a brief.\n",
      skills: ["brief", "triage"],
    });
    expect(saved.document.roles.communicator).toEqual(agentsConfig().roles.communicator);
    const { html } = await dashboard.get(`/settings/agents/lead?saved=${String(base + 1)}`);
    expect(html).toContain(`Version ${String(base + 1)} is saved and deployed.`);
    expect(html).toContain("Lead &lt;carefully&gt;.");
  });

  it("answers a save before its deploy finishes, and refuses another save until it ends", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const running: number[] = [];
    let overlap = false;
    await dashboard.close();
    dashboard = await startDashboard({
      configRepo: "octo/hephaestus-config",
      deploy: async (id) => {
        if (running.length > 0) overlap = true;
        running.push(id);
        await held;
        dashboard.store.markDeployed(id);
        running.pop();
        return {};
      },
    });
    const first = dashboard.store.createVersion({
      document: agentsConfig(),
      author: "owner",
      message: "Two skills",
      parentId: 1,
    });
    dashboard.store.approve(first.id);
    dashboard.store.markDeployed(first.id);
    const fields = (text: string) => ({
      parentId: String(first.id),
      text,
      skills: ["brief"],
      message: "Edit",
      deploy: "on",
    });

    const one = await post("/settings/agents/lead", fields("One."));
    const two = await post("/settings/agents/lead", fields("Two."));

    expect(one.status).toBe(303);
    expect(two.status).toBe(400);
    expect(await two.text()).toContain(
      "Version 3 is deploying. Saving opens again once the deploy ends.",
    );
    expect((await dashboard.get("/settings/agents/lead")).html).toContain("Deploying v");
    release();
    await dashboard.deploysSettled();
    expect(overlap).toBe(false);
  });

  it("saves the thread instructions and thread skills, as a draft when Deploy now is not ticked", async () => {
    const response = await post("/settings/agents/threads", {
      parentId: String(base),
      text: "# New rules\n",
      message: "",
    });

    expect(response.headers.get("location")).toBe(`/settings/versions/${String(base + 1)}`);
    const saved = newest();
    expect(saved.state).toBe("draft");
    expect(saved.message).toBe("Change the coding threads instructions");
    expect(saved.document.instructions.factory).toBe("# New rules\n");
    expect(saved.document.factory.threadSkills).toEqual([]);
    expect(saved.document.roles).toEqual(agentsConfig().roles);
  });

  it("refuses a skill the config does not have, and keeps what was typed", async () => {
    const response = await post("/settings/agents/lead", {
      parentId: String(base),
      text: "Typed <text>.",
      skills: ["ghost"],
      message: "Typed message",
      deploy: "on",
    });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain("Not saved");
    expect(html).toContain("roles.lead.skills names unknown skill ghost");
    expect(html).toContain("Typed &lt;text&gt;.</textarea>");
    expect(html).toContain('value="Typed message"');
    expect(newest().id).toBe(base);
  });

  it("refuses a form built on an older version", async () => {
    const response = await post("/settings/agents/lead", {
      parentId: "1",
      text: "Stale.",
      message: "m",
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("The config changed since the page was loaded.");
    expect(newest().id).toBe(base);
  });

  it("answers 404 for an instruction set that does not exist", async () => {
    expect((await dashboard.get("/settings/agents/nobody")).status).toBe(404);
    expect(
      (await post("/settings/agents/nobody", { parentId: String(base), text: "x" })).status,
    ).toBe(404);
  });

  it("answers 404 for a role name that is not a role, and saves nothing", async () => {
    expect((await dashboard.get("/settings/agents/planner")).status).toBe(404);
    const saved = await post("/settings/agents/planner", {
      parentId: String(base),
      text: "Be brief.",
      message: "Brief",
    });
    expect(saved.status).toBe(404);
    expect(newest().id).toBe(base);
  });
});

describe("Skill editor", () => {
  it("shows SKILL.md, the other files as links, and who loads the skill", async () => {
    const { status, html } = await dashboard.get("/settings/skills/triage");

    expect(status).toBe(200);
    expect(html).toContain(">triage</h1>");
    expect(html).toContain("Used by Communicator and Coding threads.");
    expect(html).toContain('<a href="/settings/skills/triage" aria-current="true">SKILL.md</a>');
    expect(html).toContain('<a href="/settings/skills/triage?file=examples%2Fgood.md">');
    expect(html).toContain("# Triage\n</textarea>");
    expect(html).toContain('name="file" value="SKILL.md"');
    expect(html).toContain('action="/settings/skills/triage/rename"');
    expect(html).toContain('action="/settings/skills/triage/delete"');
    expect(html).toContain('action="/settings/skills/triage/files"');
  });

  it("shows the file the link names", async () => {
    const { html } = await dashboard.get("/settings/skills/triage?file=examples%2Fgood.md");

    expect(html).toContain("A good one.\n</textarea>");
    expect(html).toContain('name="file" value="examples/good.md"');
  });

  it("saves one file and leaves the others", async () => {
    const response = await post("/settings/skills/triage", {
      parentId: String(base),
      file: "examples/good.md",
      text: "A better one.\r\n",
      message: "Better example",
      deploy: "on",
    });

    expect(response.headers.get("location")).toBe(
      `/settings/skills/triage?file=examples%2Fgood.md&saved=${String(base + 1)}`,
    );
    const saved = newest();
    expect(saved.message).toBe("Better example");
    expect(saved.document.skills.triage).toEqual({
      ...agentsConfig().skills.triage,
      "examples/good.md": "A better one.\n",
    });
  });

  it("adds a file: the picker opens an empty editor for the new path, and saving creates it", async () => {
    const opened = await post("/settings/skills/brief/files", { path: " examples/new.md " });
    expect(opened.headers.get("location")).toBe("/settings/skills/brief?file=examples%2Fnew.md");
    expect(newest().id).toBe(base);

    const { html } = await dashboard.get("/settings/skills/brief?file=examples%2Fnew.md");
    expect(html).toContain("examples/new.md (new)");
    expect(html).toContain('name="file" value="examples/new.md"');

    await post("/settings/skills/brief", {
      parentId: String(base),
      file: "examples/new.md",
      text: "New.",
      message: "",
      deploy: "on",
    });
    const saved = newest();
    expect(saved.message).toBe("Add examples/new.md to the skill brief");
    expect(saved.document.skills.brief).toEqual({
      "SKILL.md": "# Brief\n",
      "examples/new.md": "New.",
    });
  });

  it("refuses a file path that leaves the skill folder", async () => {
    const opened = await post("/settings/skills/brief/files", { path: "../escape.md" });
    expect(opened.status).toBe(400);
    expect(await opened.text()).toContain("must be a relative path");

    const saved = await post("/settings/skills/brief", {
      parentId: String(base),
      file: "../escape.md",
      text: "x",
      message: "m",
    });
    expect(saved.status).toBe(400);
    expect(newest().id).toBe(base);
    expect((await dashboard.get("/settings/skills/brief?file=..%2Fescape.md")).status).toBe(404);
  });

  it("refuses a file path that needs another file to be a folder, or the reverse", async () => {
    const inside = await post("/settings/skills/brief/files", { path: "SKILL.md/notes.md" });
    expect(inside.status).toBe(400);
    expect(await inside.text()).toContain(
      "&quot;SKILL.md/notes.md&quot; is inside &quot;SKILL.md&quot;, which is a file, not a folder",
    );

    const above = await post("/settings/skills/triage/files", { path: "examples" });
    expect(above.status).toBe(400);
    expect(await above.text()).toContain(
      "&quot;examples/good.md&quot; is inside &quot;examples&quot;, which is a file, not a folder",
    );

    const saved = await post("/settings/skills/brief", {
      parentId: String(base),
      file: "SKILL.md/notes.md",
      text: "x",
      message: "m",
      deploy: "on",
    });
    expect(saved.status).toBe(400);
    expect(await saved.text()).toContain("which is a file, not a folder");
    expect(newest().id).toBe(base);
  });

  it("creates a skill with a SKILL.md that carries its name and description", async () => {
    const response = await post("/settings/skills", {
      parentId: String(base),
      name: "write-brief",
      description: "Use when: a task needs a brief.",
      deploy: "on",
    });

    expect(response.headers.get("location")).toBe(
      `/settings/skills/write-brief?saved=${String(base + 1)}`,
    );
    const saved = newest();
    expect(saved.message).toBe("Add the skill write-brief");
    expect(saved.document.skills["write-brief"]).toEqual({
      "SKILL.md":
        '---\nname: write-brief\ndescription: "Use when: a task needs a brief."\n---\n\n# write-brief\n',
    });
    expect((await dashboard.get("/settings/agents")).html).toContain(
      "Use when: a task needs a brief.",
    );
  });

  it("refuses a new skill with a name that is taken or not a simple name", async () => {
    const taken = await post("/settings/skills", {
      parentId: String(base),
      name: "triage",
      description: "Again.",
    });
    expect(taken.status).toBe(400);
    expect(await taken.text()).toContain("A skill named triage already exists.");

    const bad = await post("/settings/skills", {
      parentId: String(base),
      name: "no spaces",
      description: "x",
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("has an invalid name");
    expect(newest().id).toBe(base);
  });

  it("renames a skill everywhere it is loaded, and in its SKILL.md", async () => {
    const response = await post("/settings/skills/triage/rename", {
      parentId: String(base),
      name: "triage-issues",
      message: "",
      deploy: "on",
    });

    expect(response.headers.get("location")).toBe(
      `/settings/skills/triage-issues?saved=${String(base + 1)}`,
    );
    const { document, message } = newest();
    expect(message).toBe("Rename the skill triage to triage-issues");
    expect(Object.keys(document.skills)).toEqual(["triage-issues", "brief"]);
    expect(document.skills["triage-issues"]?.["SKILL.md"]).toContain("name: triage-issues\n");
    expect(document.skills["triage-issues"]?.["examples/good.md"]).toBe("A good one.\n");
    expect(document.roles.communicator.skills).toEqual(["triage-issues"]);
    expect(document.factory.threadSkills).toEqual(["triage-issues"]);
  });

  it("renames and deletes a skill in every project that loads it", async () => {
    const config = agentsConfig();
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    config.projects["octo/lib"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["brief", "triage"],
    };
    const loaded = dashboard.store.createVersion({
      document: config,
      author: "owner",
      message: "Project skills",
      parentId: base,
    });
    dashboard.store.approve(loaded.id);
    dashboard.store.markDeployed(loaded.id);
    // The projects themselves are a setting, so the two projects exist only once it is saved.
    saveSettingsOf(dashboard.store, config);
    expect((await dashboard.get("/settings/skills/triage")).html).toContain(
      "Communicator, Coding threads, threads for octo/app, and threads for octo/lib load it",
    );

    await post("/settings/skills/triage/rename", {
      parentId: String(loaded.id),
      name: "triage-issues",
      deploy: "on",
    });
    const renamed = newest();
    expect(renamed.document.projects["octo/app"]?.skills).toEqual(["triage-issues"]);
    expect(renamed.document.projects["octo/lib"]?.skills).toEqual(["brief", "triage-issues"]);

    await post("/settings/skills/triage-issues/delete", {
      parentId: String(renamed.id),
      deploy: "on",
    });
    const deleted = newest();
    expect(deleted.id).toBe(renamed.id + 1);
    expect(deleted.document.projects["octo/app"]?.skills).toEqual([]);
    expect(deleted.document.projects["octo/lib"]?.skills).toEqual(["brief"]);
  });

  it("refuses to rename a skill onto another skill", async () => {
    const response = await post("/settings/skills/triage/rename", {
      parentId: String(base),
      name: "brief",
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("A skill named brief already exists.");
    expect(newest().id).toBe(base);
  });

  it("says in the delete confirm which instruction sets load the skill", async () => {
    expect((await dashboard.get("/settings/skills/triage")).html).toContain(
      "Communicator and Coding threads load it; deleting it unloads it from them.",
    );
    expect((await dashboard.get("/settings/skills/brief")).html).toContain(
      "No instruction set loads it.",
    );
  });

  it("deletes a skill and unloads it from every instruction set that loads it", async () => {
    const response = await post("/settings/skills/triage/delete", {
      parentId: String(base),
      message: "",
      deploy: "on",
    });

    expect(response.headers.get("location")).toBe(`/settings/agents?saved=${String(base + 1)}`);
    const { document, message, state } = newest();
    expect(state).toBe("deployed");
    expect(message).toBe("Delete the skill triage");
    expect(Object.keys(document.skills)).toEqual(["brief"]);
    expect(document.roles.communicator.skills).toEqual([]);
    expect(document.factory.threadSkills).toEqual([]);
    expect((await dashboard.get("/settings/skills/triage")).status).toBe(404);
  });

  it("answers 404 for a skill that does not exist", async () => {
    expect((await dashboard.get("/settings/skills/ghost")).status).toBe(404);
    for (const action of ["", "/rename", "/delete", "/files"]) {
      const response = await post(`/settings/skills/ghost${action}`, { parentId: String(base) });
      expect(response.status).toBe(404);
    }
    expect((await dashboard.get("/settings/skills/constructor")).status).toBe(404);
  });
});
