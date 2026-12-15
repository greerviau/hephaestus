import { afterEach, describe, expect, it } from "vitest";
import { startDashboard, type Dashboard } from "./dashboard.js";
import { postProject } from "./project-form.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

const github = {
  repos: () => Promise.resolve(["octo/app"]),
  canonicalName: (repo: string) => Promise.resolve(repo.toLowerCase()),
};

function markDeployed(id: number): Promise<Record<string, never>> {
  dashboard?.store.markDeployed(id);
  return Promise.resolve({});
}

/** Posts the project page's form with `changes` applied. */
function submit(
  changes: Record<string, string | string[] | null>,
  html?: string,
): Promise<Response> {
  return postProject(current(), changes, html);
}

/** Adds a draft version on top of the deployed one. */
function draftOnTop(): number {
  const base = current().store.current();
  if (base === undefined) throw new Error("no version");
  const document = structuredClone(base.document);
  document.factory.threadSkills = [];
  return current().store.createVersion({
    document,
    author: "owner",
    message: "Draft",
    parentId: base.id,
  }).id;
}

describe("Projects list", () => {
  it("is a table of repo, preset, the merge rule, and active tasks, with GitHub as an icon button", async () => {
    dashboard = await startDashboard({ github });
    const { html } = await current().get("/projects");

    expect(html).toContain(
      '<span class="c-repo">Repo</span><span class="c-preset">Preset</span><span class="c-rule">Merges on its own</span><span class="r c-active">Active</span>',
    );
    expect(html).toContain(
      '<span class="c-preset"><span class="chip">standard</span></span><span class="c-rule">reviewed PRs with passing checks, except .github/workflows/**, that declare no deploy requirements</span>',
    );
    expect(html).toContain(
      '<a class="btn icon-btn" href="https://github.com/octo/app" target="_blank" rel="noopener noreferrer" title="Open on GitHub" aria-label="Open octo/app on GitHub (opens in a new tab)">',
    );
    const list = html.slice(html.indexOf('<div class="projects">'));
    expect(list).not.toContain('class="st ');
  });

  it("says in one line that a newer draft waits, and links it", async () => {
    dashboard = await startDashboard({ github });
    const base = current().store.current()?.id ?? 0;
    const draft = draftOnTop();

    const { html } = await current().get("/projects");

    expect(html).toContain(
      `<span class="grow">Version ${String(draft)} is a draft. Changes here build on version ${String(base)}, the deployed one.</span><a href="/settings/versions/${String(draft)}">Open version ${String(draft)}</a></div>`,
    );
    expect(html).not.toContain("box-title");
  });
});

describe("Project page", () => {
  it("has one form with one save bar that says which part saves a version, and no save per section", async () => {
    dashboard = await startDashboard({ github });
    const { html } = await current().get("/projects/octo/app");

    expect(
      html.match(/<form class="form wide" method="post" action="\/projects\/save">/g),
    ).toHaveLength(1);
    expect(html.match(/class="savebar sticky"/g)).toHaveLength(1);
    expect(html).toContain(
      '<span class="grow" data-unsaved role="status">A change to the skills saves a version.</span>',
    );
    expect(html).toMatch(/<button type="submit" class="primary"[^>]*>Save<\/button><\/div>/);
    for (const old of ["Save policy", "Save skills", "Save title", "Save survey"]) {
      expect(html).not.toContain(old);
    }
    const order = [
      "<h2>Merge policy",
      "<h2>Skills",
      "<h2>T3<",
      "<h2>Audits",
      "<h2>Remove project",
    ].map((marker) => html.indexOf(marker));
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.indexOf('class="savebar sticky"')).toBeGreaterThan(order[4] ?? 0);
    expect(html).toContain(
      '<div class="acts"><button type="button" popovertarget="pause-project">Pause project</button><a class="btn" href="https://github.com/octo/app" target="_blank" rel="noopener noreferrer">GitHub',
    );
  });

  it("puts a newer draft in the facts line under the title", async () => {
    dashboard = await startDashboard({ github });
    const base = current().store.current()?.id ?? 0;
    const draft = draftOnTop();

    const { html } = await current().get("/projects/octo/app");

    expect(html).toContain(
      `<span>changes build on v${String(base)}; v${String(draft)} is a draft (<a href="/settings/versions/${String(draft)}">open</a>)</span>`,
    );
    expect(html).not.toContain("box-title");
  });

  it("opens the rules under Rules with the preset value in each select, and marks a custom rule", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const plain = (await current().get("/projects/octo/app")).html;

    expect(plain).toContain('<details class="fold rules"><summary>Rules</summary>');
    expect(plain).toContain(
      '<select id="s-autoMerge" name="autoMerge"><option value="" selected>Preset (on)</option>',
    );
    expect(plain).toContain('placeholder="Preset (2)"');
    expect(plain).not.toContain('<span class="chip">custom</span>');

    await submit({ allowNoChecks: "on", deploy: "on" });
    await current().deploysSettled();
    const custom = (await current().get("/projects/octo/app")).html;
    expect(custom).toContain('<details class="fold rules" open><summary>Rules</summary>');
    expect(custom).toContain('<h2>Merge policy</h2><span class="r">1 custom rule</span>');
    expect(custom).toContain(
      '<label for="s-allowNoChecks">Allow merging with no checks</label> <span class="chip">custom</span><span class="hint">Otherwise a PR with no checks waits for you. Preset: off.</span>',
    );
  });
});

describe("The schedule words route", () => {
  it("answers the words for a schedule the owner types", async () => {
    dashboard = await startDashboard({ github });
    const words = async (cron: string): Promise<string> =>
      (await current().get(`/schedule-words?cron=${encodeURIComponent(cron)}`)).html;

    expect(await words("0 4 1 * *")).toBe("1st of each month at 04:00");
    expect(await words("0 */6 * * *")).toBe("Every 6 hours, at minute 0");
    expect(await words("0 4 1-7 * 1")).toMatch(
      /^Custom schedule <code>0 4 1-7 \* 1<\/code>, next run <time datetime=/,
    );
    expect(await words("<b>")).toBe(
      '<span class="err">Not a cron schedule: give five fields, minute, hour, day of month, month, and weekday.</span>',
    );
    expect(await words("")).toContain('<span class="err">');
  });
});

describe("Saving the project page", () => {
  it("saves the skills as a version and the title at once in one save, and names both", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });

    const both = await submit({ t3Title: "App", skills: ["triage"], deploy: "on" });

    expect(both.headers.get("location")).toMatch(/^\/projects\?change=edited&saved=\d+$/);
    expect(current().store.count()).toBe(2);
    expect(current().store.current()?.message).toBe("Change the skills and T3 title of octo/app");
    // The version holds the skills; the title is a setting, in force beside it.
    expect(current().store.current()?.document.projects["octo/app"]?.skills).toEqual(["triage"]);
    expect(current().store.settings.current()?.document.projects["octo/app"]).toMatchObject({
      skills: ["triage"],
      t3Title: "App",
    });
  });

  it("applies a change to the title alone at once, and refuses a form that changes nothing", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });

    const title = await submit({ t3Title: "App", deploy: "on" });
    expect(title.headers.get("location")).toBe("/projects?change=title&applied=1");
    expect(current().store.count()).toBe(1);
    expect(current().store.settings.deployed()?.document.projects["octo/app"]?.t3Title).toBe("App");

    const count = current().store.count();
    const same = await submit({ deploy: "on" });
    expect(same.status).toBe(400);
    expect(await same.text()).toContain("Nothing to save: the form matches version");
    expect(current().store.count()).toBe(count);
  });

  it("returns a stale form with the whole project as it is in force", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const old = (await current().get("/projects/octo/app")).html;
    await submit({ t3Title: "App", deploy: "on" }, old);

    const stale = await submit({ t3Title: "Other", preset: "yolo", deploy: "on" }, old);

    expect(stale.status).toBe(400);
    const html = await stale.text();
    expect(html).toContain("The form now shows the project as it is in force");
    expect(html).toContain('name="t3Title" class="w-240" value="App"');
    expect(html).toContain('<input type="radio" name="preset" value="standard" checked>');
  });
});

describe("Pausing a project from its page", () => {
  it("pauses and resumes the project alone, and the pages show it paused", async () => {
    dashboard = await startDashboard({ github });
    const page = await current().get("/projects/octo/app");
    expect(page.html).toContain('popovertarget="pause-project"');
    expect(page.html).toContain(
      "<p>No task thread starts or resumes for <strong>octo/app</strong>, and none of its task planning, scheduled audits, or Triage suggestions start, until you resume it. Running threads finish, and other projects keep running.</p>",
    );
    expect(page.html).toContain('action="/factory/project/pause"');
    expect(page.html).toContain('<span class="facts"><span>0 active tasks</span>');

    const paused = await current().post("/factory/project/pause", {
      repo: "octo/app",
      back: "/projects/octo/app",
    });
    expect(paused.status).toBe(303);
    expect(paused.headers.get("location")).toBe("/projects/octo/app?notice=project-paused");
    expect(current().h.pipeline.pause.pausedProjects()).toEqual(["octo/app"]);
    expect(current().h.pipeline.pause.paused()).toBe(false);

    const shown = await current().get("/projects/octo/app?notice=project-paused");
    expect(shown.html).toContain("The project is paused");
    expect(shown.html).toMatch(
      /<span class="facts"><span><span class="st t-you">.*?Paused<\/span><\/span>/,
    );
    expect(shown.html).toContain('action="/factory/project/resume"');
    expect(shown.html).toContain("Resume project");
    const list = (await current().get("/projects")).html;
    expect(list.slice(list.indexOf('<div class="projects">'))).toContain('<span class="st t-you">');

    const resumed = await current().post("/factory/project/resume", {
      repo: "octo/app",
      back: "/projects/octo/app",
    });
    expect(resumed.headers.get("location")).toBe("/projects/octo/app?notice=project-resumed");
    expect(current().h.pipeline.pause.pausedProjects()).toEqual([]);
  });

  it("changes nothing for a repo that is not a factory project", async () => {
    dashboard = await startDashboard({ github });
    const refused = await current().post("/factory/project/pause", {
      repo: "octo/elsewhere",
      back: "/projects",
    });
    expect(refused.headers.get("location")).toBe("/projects?notice=project-pause-failed");
    expect(current().h.pipeline.pause.pausedProjects()).toEqual([]);
    expect(current().h.pipeline.pause.paused()).toBe(false);
    const { html } = await current().get("/projects?notice=project-pause-failed");
    expect(html).toContain("That repo is not a factory project");
  });
});
