import { afterEach, describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/web/projects.js";
import { sampleConfig } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";
import { postProject } from "./project-form.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const github = {
  repos: () => Promise.resolve(["octo/app", "octo/lib", "octo/site"]),
  // GitHub resolves any casing to its own spelling.
  canonicalName: (repo: string) =>
    repo.toLowerCase() === "octo/missing"
      ? Promise.reject(new Error("not found"))
      : Promise.resolve(repo.toLowerCase()),
};

/** What the service's deploy does to the store once workers have the version. */
function markDeployed(id: number): Promise<Record<string, never>> {
  dashboard?.store.markDeployed(id);
  return Promise.resolve({});
}

/** The fields the Add form posts for `repo` with the standard preset and no changes. */
function added(repo: string, parentId: number, extra: Record<string, string> = {}) {
  return {
    mode: "add",
    repo,
    parentId: String(parentId),
    preset: "standard",
    deploy: "on",
    ...extra,
  };
}

describe("Projects", () => {
  it("lists the factory projects and suggests repos that are not projects yet", async () => {
    dashboard = await startDashboard({ github });
    const { status, html } = await dashboard.get("/projects");

    expect(status).toBe(200);
    expect(html).toContain('href="https://github.com/octo/app" target="_blank"');
    expect(html).toContain('<a class="title" href="/projects/octo/app">octo/app</a>');
    expect(html).toContain(
      '<span class="c-rule">reviewed PRs with passing checks, except .github/workflows/**, that declare no deploy requirements</span>',
    );
    expect(html).toContain('<option value="octo/lib"></option>');
    expect(html).not.toContain('<option value="octo/app"></option>');
    expect(html).toContain('href="/projects"');
  });

  it("has no subheading on the list of projects", async () => {
    dashboard = await startDashboard({ github });
    const { html } = await dashboard.get("/projects");

    expect(html).toContain('<h1 id="page-title">Projects</h1>');
    expect(html).not.toContain('<p class="sub">');
  });

  it("opens the add form as a dialog on a page that does not reload", async () => {
    dashboard = await startDashboard({ github });
    const { html } = await dashboard.get("/projects");

    expect(html).toContain('popovertarget="add-project">Add project</button>');
    expect(html).toMatch(
      /<div class="dlg" id="add-project" popover[^>]*><form method="post" action="\/projects\/save">/,
    );
    expect(html).toContain('<input type="hidden" name="mode" value="add">');
    expect(html).toContain('list="repos"');
    expect(html).toContain('<script src="/assets/suggest.js" defer></script>');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it("counts a project's active tasks and puts Remove behind a menu that asks first", async () => {
    dashboard = await startDashboard({ github });
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "Work" }).id;
    dashboard.h.tasks.transition(id, "Queued", "the lead queued the work");
    dashboard.h.tasks.transition(id, "Implementing", "started");
    const { html } = await dashboard.get("/projects");

    expect(html).toContain("1 active");
    expect(html).toMatch(
      /<details class="menu"[^>]*>.*popovertarget="remove-0">Remove project<\/button>/s,
    );
    expect(html).toMatch(
      /id="remove-0" popover[^>]*><form method="post" action="\/projects\/remove">/,
    );
    expect(html).toContain("1 active task waits until you add the repo again or abandon it.");
    expect(html).toContain('<button type="submit" class="danger solid">Remove project</button>');
  });

  it("keeps what was typed in the add dialog when the server refuses it", async () => {
    dashboard = await startDashboard({ github });
    const base = dashboard.store.current()?.id ?? 0;
    const response = await dashboard.post("/projects/save", added("not a repo", base));
    const html = await response.text();

    expect(html).toContain("Not saved");
    expect(html).toContain('value="not a repo"');
  });

  it("answers 404 for a repo that is not a project, and for the old edit path", async () => {
    dashboard = await startDashboard({ github });

    const missing = await dashboard.get("/projects/octo/nope");
    expect(missing.status).toBe(404);
    expect(missing.html).toContain("octo/nope is not a factory project.");
    expect((await dashboard.get("/projects/edit?repo=octo%2Fapp")).status).toBe(404);
  });

  it("adds a project, which applies at once with no version to deploy", async () => {
    const deployed: number[] = [];
    dashboard = await startDashboard({
      github,
      deploy: (id) => {
        deployed.push(id);
        return markDeployed(id);
      },
    });
    const base = dashboard.store.current()?.id ?? 0;

    const response = await dashboard.post(
      "/projects/save",
      added("octo/lib", base, { requireReview: "off", maxReviewRounds: "3" }),
    );

    expect(response.headers.get("location")).toBe("/projects?change=added&applied=1");
    expect(dashboard.store.settings.deployed()?.document.projects["octo/lib"]).toEqual({
      policy: { preset: "standard", overrides: { requireReview: false, maxReviewRounds: 3 } },
    });
    expect(dashboard.store.list()).toHaveLength(1);
    expect(deployed).toEqual([]);
    const notice = (await dashboard.get(response.headers.get("location") ?? "")).html;
    expect(notice).toContain("Project added");
    expect(notice).toContain("Saved and applied at once, with no version to deploy");
  });

  it("adds a project at once whether or not the form asks to deploy", async () => {
    dashboard = await startDashboard({ github });
    const base = dashboard.store.current()?.id ?? 0;
    const fields = added("octo/lib", base);
    delete (fields as Partial<typeof fields>).deploy;

    const response = await dashboard.post("/projects/save", fields);

    expect(response.headers.get("location")).toBe("/projects?change=added&applied=1");
    expect(dashboard.store.list()).toHaveLength(1);
    expect(dashboard.store.settings.deployed()?.document.projects["octo/lib"]).toEqual({
      policy: { preset: "standard", overrides: {} },
    });
  });

  it("refuses a repo gh cannot read, one already added, a bad name, and a stale form", async () => {
    dashboard = await startDashboard({ github });
    const base = dashboard.store.current()?.id ?? 0;

    for (const [fields, message] of [
      [added("octo/missing", base), "cannot read octo/missing"],
      [added("octo/app", base), "already a factory project"],
      [added("not a repo", base), "owner/name"],
      [added("octo/lib", base - 1), "changed since the page was loaded"],
    ] as const) {
      const response = await dashboard.post("/projects/save", fields);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(message);
    }
    expect(dashboard.store.list()).toHaveLength(1);
  });

  it("describes yolo as reviewed, with a liberal merge policy", async () => {
    dashboard = await startDashboard({ github });
    const { html } = await dashboard.get("/projects/octo/app");

    expect(html).toContain(
      "Merges on green checks and a review, without you, whatever the PR changes or declares.",
    );
    expect(html).not.toContain("no review");
  });

  it("edits a project's policy and removes a project", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const base = dashboard.store.current()?.id ?? 0;
    const edit = await dashboard.get("/projects/octo/app");
    expect(edit.html).toContain('<input type="radio" name="preset" value="standard" checked>');
    // The presets run from most to least strict.
    expect(
      [...edit.html.matchAll(/<input type="radio" name="preset" value="(\w+)"/g)].map((m) => m[1]),
    ).toEqual(["strict", "standard", "yolo"]);
    expect(edit.html).toContain("One glob per line. Preset: .github/workflows/**.");
    expect(edit.html).toContain('<a href="/projects">Projects</a>');
    expect(edit.html).toContain("<summary>Rules</summary>");
    expect(edit.html).toMatch(/<button type="submit" class="primary"[^>]*>Save<\/button>/);
    expect(edit.html).toContain(
      '<input type="checkbox" name="deploy" value="on" checked>Deploy now',
    );

    const saved = await postProject(dashboard, {
      preset: "strict",
      "escalationPaths.mode": "custom",
      escalationPaths: "ci/**\n\n infra/** ",
      deploy: "on",
    });
    expect(saved.headers.get("location")).toBe("/projects?change=saved&applied=1");
    expect(dashboard.store.settings.deployed()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "strict", overrides: { escalationPaths: ["ci/**", "infra/**"] } },
    });
    // A policy is a setting, so its save makes no version.
    expect(dashboard.store.list()).toHaveLength(1);
    expect(dashboard.store.current()?.id).toBe(base);
    const changed = (await dashboard.get("/projects/octo/app")).html;
    expect(changed).toContain('<details class="fold rules" open><summary>Rules</summary>');
    expect((await dashboard.get("/projects")).html).toContain('<span class="chip">strict</span>');

    const next = dashboard.store.current()?.id ?? 0;
    const removed = await dashboard.post("/projects/remove", {
      repo: "octo/app",
      parentId: String(next),
    });
    expect(removed.headers.get("location")).toBe("/projects?change=removed&applied=1");
    expect(dashboard.store.settings.deployed()?.document.projects).toEqual({});
    expect(dashboard.store.list()).toHaveLength(1);
    expect((await dashboard.get("/projects")).html).toContain("No project yet.");
  });

  it("shows and edits the skills a project's threads load, and a policy save keeps them", async () => {
    const live = await startDashboard({ github, deploy: markDeployed });
    dashboard = live;
    const latest = (): number => live.store.current()?.id ?? 0;
    const config = structuredClone(live.store.current()?.document ?? sampleConfig());
    config.skills.migrations = {
      "SKILL.md": "---\nname: migrations\ndescription: Write a schema migration.\n---\n",
    };
    config.factory.threadSkills = ["triage"];
    const start = dashboard.store.createVersion({
      document: config,
      author: "owner",
      message: "Two skills",
      parentId: latest(),
    });
    dashboard.store.approve(start.id);
    dashboard.store.markDeployed(start.id);
    const box = (name: string, checked: boolean): string =>
      `<input type="checkbox" name="skills" value="${name}"${checked ? " checked" : ""}>`;

    const page = (await dashboard.get("/projects/octo/app")).html;
    expect(page).toContain(box("migrations", false));
    expect(page).toContain("Write a schema migration.");
    // A skill every thread loads already is shown as such, not offered again.
    expect(page).toContain("Every thread already loads triage.");
    expect(page).not.toContain('value="triage"');

    const saved = await postProject(live, { skills: ["migrations"], deploy: "on" });
    expect(saved.headers.get("location")).toMatch(/^\/projects\?change=skills&saved=\d+$/);
    expect(dashboard.store.current()?.message).toBe("Change the skills of octo/app");
    expect(dashboard.store.current()?.document.projects["octo/app"]?.skills).toEqual([
      "migrations",
    ]);
    expect((await dashboard.get("/projects/octo/app")).html).toContain(box("migrations", true));

    const versions = dashboard.store.list().length;
    await postProject(live, { preset: "strict", deploy: "on" });
    expect(dashboard.store.list()).toHaveLength(versions);
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "strict", overrides: {} },
      skills: ["migrations"],
    });

    const unknown = await postProject(live, { skills: ["ghost"], deploy: "on" });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("projects.octo/app.skills names unknown skill ghost");

    await postProject(live, { skills: null, deploy: "on" });
    expect(dashboard.store.list()).toHaveLength(versions + 1);
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "strict", overrides: {} },
    });
  });

  it("sets a project's T3 title, keeps it on a policy save, and clears it when left blank", async () => {
    const live = await startDashboard({ github, deploy: markDeployed });
    dashboard = live;

    const page = (await dashboard.get("/projects/octo/app")).html;
    expect(page).toContain('placeholder="factory/octo/app"');

    const project = (): unknown => live.store.settings.deployed()?.document.projects["octo/app"];

    const saved = await postProject(live, { t3Title: "  App (factory)  ", deploy: "on" });
    expect(saved.headers.get("location")).toBe("/projects?change=title&applied=1");
    expect(dashboard.store.list()).toHaveLength(1);
    expect(dashboard.store.settings.changes()[0]).toMatchObject({
      key: "projects",
      author: "dashboard",
    });
    expect(project()).toMatchObject({ t3Title: "App (factory)" });
    expect((await dashboard.get("/projects/octo/app")).html).toContain('value="App (factory)"');

    const old = (await dashboard.get("/projects/octo/app")).html;
    await postProject(live, { preset: "strict", deploy: "on" });
    expect(project()).toMatchObject({ t3Title: "App (factory)" });

    const stale = await postProject(live, { t3Title: "Other", deploy: "on" }, old);
    expect(stale.status).toBe(400);
    expect(project()).toMatchObject({ t3Title: "App (factory)" });

    const long = await postProject(live, { t3Title: "a".repeat(201), deploy: "on" });
    expect(long.status).toBe(400);
    expect(await long.text()).toContain("t3Title must be text of at most 200 characters");

    await postProject(live, { t3Title: "   ", deploy: "on" });
    expect(project()).toEqual({
      policy: { preset: "strict", overrides: {} },
    });
  });

  it("shows in the sidebar when the approved version could not be deployed", async () => {
    dashboard = await startDashboard({
      github,
      deploy: () => Promise.reject(new Error("no config repo")),
    });
    // A project's skills are what a project save still keeps in a version, which deploys.
    const response = await postProject(dashboard, { skills: ["triage"], deploy: "on" });
    await dashboard.deploysSettled();
    expect(response.headers.get("location")).toMatch(/^\/projects\?change=skills&saved=\d+$/);
    expect(dashboard.store.list()[0]?.state).toBe("approved");
    expect((await dashboard.get("/projects")).html).toContain("failed</span>");
  });

  it("refuses actions from another origin", async () => {
    dashboard = await startDashboard({ github });
    const base = dashboard.store.current()?.id ?? 0;
    const response = await fetch(`${dashboard.base}/projects/save`, {
      method: "POST",
      headers: {
        cookie: dashboard.cookie,
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(added("octo/lib", base)).toString(),
      redirect: "manual",
    });
    expect(response.status).toBe(403);
    expect(dashboard.store.list()).toHaveLength(1);
  });
});

describe("Projects, under concurrent changes", () => {
  it("refuses an add when Config deployed a version while the repo was looked up", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    dashboard = await startDashboard({
      deploy: markDeployed,
      github: {
        ...github,
        canonicalName: async (repo: string) => {
          await held;
          return repo;
        },
      },
    });
    const base = dashboard.store.current()?.id ?? 0;
    const adding = dashboard.post("/projects/save", added("octo/lib", base));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Meanwhile Config deploys a version that every thread loads the triage skill in.
    const next = structuredClone(dashboard.store.current()?.document);
    if (next === undefined) throw new Error("no config");
    next.factory.threadSkills = ["triage"];
    const version = dashboard.store.createVersion({
      document: next,
      author: "owner",
      message: "Load triage everywhere",
      parentId: base,
    });
    dashboard.store.approve(version.id);
    dashboard.store.markDeployed(version.id);
    release();

    const response = await adding;
    expect(response.status).toBe(400);
    expect(dashboard.store.current()?.document.factory.threadSkills).toEqual(["triage"]);
    expect(dashboard.store.settings.deployed()?.document.projects["octo/lib"]).toBeUndefined();
  });

  it("keeps a thread limit saved while an add looked the repo up", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    dashboard = await startDashboard({
      deploy: markDeployed,
      github: {
        ...github,
        canonicalName: async (repo: string) => {
          await held;
          return repo;
        },
      },
    });
    const base = dashboard.store.current()?.id ?? 0;
    const adding = dashboard.post("/projects/save", added("octo/lib", base));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Meanwhile the owner saves a lower thread limit, which applies at once.
    dashboard.store.settings.save({ key: "factory.limits.threads", value: 1, author: "dashboard" });
    release();

    await adding;
    expect(dashboard.store.settings.deployed()?.document.factory.limits.threads).toBe(1);
  });

  it("refuses the same repo under another casing", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const base = dashboard.store.current()?.id ?? 0;
    const response = await dashboard.post("/projects/save", added("Octo/App", base));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("octo/app is already a factory project");
  });

  it("re-adds a repo under the spelling its tasks were recorded with", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    dashboard.h.tasks.create({ repo: "Octo/Lib", issueNumber: 1, title: "Old" });
    await dashboard.post("/projects/save", added("octo/lib", dashboard.store.current()?.id ?? 0));
    expect(Object.keys(dashboard.store.settings.deployed()?.document.projects ?? {})).toContain(
      "Octo/Lib",
    );
  });

  it("returns a stale edit with the policy now in force", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const old = (await dashboard.get("/projects/octo/app")).html;
    await postProject(dashboard, { preset: "strict", deploy: "on" }, old);
    const response = await postProject(dashboard, { preset: "yolo", deploy: "on" }, old);
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain('<input type="radio" name="preset" value="strict" checked>');
    expect(dashboard.store.settings.deployed()?.document.projects["octo/app"]?.policy.preset).toBe(
      "strict",
    );
  });

  it("removes a project with a merge in flight, and says the merge finishes under its policy", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const id = dashboard.h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "Work" }).id;
    dashboard.h.tasks.transition(id, "Queued", "the lead queued the work");
    dashboard.h.tasks.transition(id, "Implementing", "started");
    dashboard.h.tasks.transition(id, "Reviewing", "PR #5");
    dashboard.h.tasks.transition(id, "Merging", "approved");
    dashboard.h.tasks.transition(id, "Validating", "merged");
    expect((await dashboard.get("/projects/octo/app")).html).toContain(
      "1 task is merging, validating, or reverting a merge; it finishes under the policy it started with.",
    );
    const response = await dashboard.post("/projects/remove", {
      repo: "octo/app",
      parentId: String(dashboard.store.current()?.id ?? 0),
    });
    expect(response.headers.get("location")).toBe("/projects?change=removed&applied=1");
    expect(dashboard.store.settings.deployed()?.document.projects["octo/app"]).toBeUndefined();
  });

  it("checks for a stale form before other errors, and says a refused add applies at once", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const old = (await dashboard.get("/projects/octo/app")).html;
    await postProject(dashboard, { preset: "strict", deploy: "on" }, old);
    // The old form, with a bad number too, comes back with the policy now in force.
    const html = await (
      await postProject(
        dashboard,
        { preset: "standard", maxReviewRounds: "1001", deploy: "on" },
        old,
      )
    ).text();
    expect(html).toContain('<input type="radio" name="preset" value="strict" checked>');
    expect(html).toContain("The config changed since the page was loaded.");

    const draft = await (
      await dashboard.post("/projects/save", {
        mode: "add",
        repo: "not a repo",
        parentId: String(dashboard.store.current()?.id ?? 0),
        preset: "standard",
      })
    ).text();
    expect(draft).toContain("Not saved");
    expect(draft).toContain('<span class="hint">Applies at once, outside config versions.</span>');
  });

  it("says when no version is deployed, so the projects listed are not live yet", async () => {
    dashboard = await startDashboard({
      github,
      deploy: () => Promise.reject(new Error("no config repo")),
    });
    // As on a fresh install: the only version is approved, none deployed.
    dashboard.h.db.prepare("UPDATE config_versions SET state = 'approved'").run();
    await dashboard.post("/projects/save", added("octo/lib", dashboard.store.current()?.id ?? 0));
    const html = (await dashboard.get("/projects")).html;
    expect(html).toContain("Not deployed yet");
    expect(html).toContain("the factory works on none of these projects yet");
    expect(html).toContain('<a href="/settings">Settings</a>');
    expect(html).toMatch(/href="\/settings\/versions\/\d+"/);
    expect(html).not.toContain("/environments");
  });

  it("shows in the sidebar when the factory Hermes root was not updated", async () => {
    dashboard = await startDashboard({
      github,
      deploy: (id) => {
        dashboard?.store.markDeployed(id);
        return Promise.resolve({ hermesError: "hermes failed" });
      },
    });
    const response = await postProject(dashboard, { skills: ["triage"], deploy: "on" });
    await dashboard.deploysSettled();
    expect(response.headers.get("location")).toMatch(/^\/projects\?change=skills&saved=\d+$/);
    expect((await dashboard.get("/projects")).html).toContain("not applied on the host");
  });
});

describe("Projects, while a deploy runs", () => {
  it("saves a policy at once, and holds a change to the skills until the deploy ends", async () => {
    let finish: () => void = () => undefined;
    const deploying = new Promise<void>((resolve) => {
      finish = resolve;
    });
    dashboard = await startDashboard({
      github,
      deploy: async (id) => {
        await deploying;
        return markDeployed(id);
      },
    });
    const started = await postProject(dashboard, { skills: ["triage"], deploy: "on" });
    expect(started.headers.get("location")).toMatch(/^\/projects\?change=skills&saved=\d+$/);
    const versions = dashboard.store.list().length;

    const policy = await postProject(dashboard, { preset: "strict", deploy: "on" });
    expect(policy.headers.get("location")).toBe("/projects?change=saved&applied=1");
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]?.policy).toEqual({
      preset: "strict",
      overrides: {},
    });
    const add = await dashboard.post(
      "/projects/save",
      added("octo/lib", dashboard.store.list()[0]?.id ?? 0),
    );
    expect(add.headers.get("location")).toBe("/projects?change=added&applied=1");

    const skills = await postProject(dashboard, { skills: null, deploy: "on" });
    expect(skills.status).toBe(400);
    expect(await skills.text()).toContain("is deploying. Saving opens again once the deploy ends.");
    expect(dashboard.store.list()).toHaveLength(versions);

    finish();
    await dashboard.deploysSettled();
    expect(dashboard.store.settings.deployed()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "strict", overrides: {} },
      skills: ["triage"],
    });
    expect(dashboard.store.settings.deployed()?.document.projects["octo/lib"]).toBeDefined();
  });
});

describe("removing a project while a deploy runs", () => {
  it("removes a project that loads skills at once, leaving its skills in the version", async () => {
    let finish: () => void = () => undefined;
    const deploying = new Promise<void>((resolve) => {
      finish = resolve;
    });
    dashboard = await startDashboard({
      github,
      deploy: async (id) => {
        await deploying;
        return markDeployed(id);
      },
    });
    const started = await postProject(dashboard, { skills: ["triage"], deploy: "on" });
    expect(started.headers.get("location")).toMatch(/^\/projects\?change=skills&saved=\d+$/);
    const versions = dashboard.store.list().length;

    const removed = await dashboard.post("/projects/remove", {
      repo: "octo/app",
      parentId: String(dashboard.store.list()[0]?.id ?? 0),
    });

    expect(removed.headers.get("location")).toBe("/projects?change=removed&applied=1");
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]).toBeUndefined();
    expect(dashboard.store.list()).toHaveLength(versions);
    expect(dashboard.store.list()[0]?.document.projects["octo/app"]?.skills).toEqual(["triage"]);
    finish();
    await dashboard.deploysSettled();
    expect(dashboard.store.settings.deployed()?.document.projects).toEqual({});
  });

  /** Deploys octo/app loading triage, then removes it, which leaves triage in the version. */
  async function removeSkilled(): Promise<number> {
    const config = sampleConfig();
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    const version = dashboard?.store.createVersion({
      document: config,
      author: "owner",
      message: "",
      parentId: 1,
    });
    if (dashboard === undefined || version === undefined) throw new Error("no dashboard");
    dashboard.store.approve(version.id);
    dashboard.store.markDeployed(version.id);
    dashboard.store.settings.saveFrom({ config, author: "dashboard" });
    const removed = await dashboard.post("/projects/remove", {
      repo: "octo/app",
      parentId: String(version.id),
    });
    expect(removed.headers.get("location")).toBe("/projects?change=removed&applied=1");
    return version.id;
  }

  it("adds back a removed project with the skills its version kept, saving no version", async () => {
    dashboard = await startDashboard({ github });
    const id = await removeSkilled();
    const versions = dashboard.store.count();

    const response = await dashboard.post("/projects/save", added("octo/app", id));

    expect(response.headers.get("location")).toBe("/projects?change=added&applied=1");
    expect(dashboard.store.count()).toBe(versions);
    expect(dashboard.store.get(id).document.projects["octo/app"]?.skills).toEqual(["triage"]);
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    });
  });

  it("adds back a removed project that loads skills while a deploy runs", async () => {
    let finish: () => void = () => undefined;
    const deploying = new Promise<void>((resolve) => {
      finish = resolve;
    });
    dashboard = await startDashboard({
      github,
      deploy: async (id) => {
        await deploying;
        return markDeployed(id);
      },
    });
    const id = await removeSkilled();
    const started = await dashboard.post("/settings/agents/threads", {
      parentId: String(id),
      text: "Keep commits small.",
      deploy: "on",
    });
    const next = Number(/saved=(\d+)/.exec(started.headers.get("location") ?? "")?.[1]);
    expect(next).toBe(id + 1);
    const versions = dashboard.store.count();

    const response = await dashboard.post("/projects/save", added("octo/app", next));

    expect(response.headers.get("location")).toBe("/projects?change=added&applied=1");
    expect(dashboard.store.count()).toBe(versions);
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]?.skills).toEqual([
      "triage",
    ]);
    finish();
    await dashboard.deploysSettled();
    expect(dashboard.store.settings.deployed()?.document.projects["octo/app"]).toEqual({
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    });
  });
});

describe("parsePolicy", () => {
  it("lets the selector decide a list, and asks when the list changed on the preset", () => {
    // Switching a custom list back to the preset leaves the shown text in the box.
    const back = new URLSearchParams({
      preset: "standard",
      "escalationPaths.mode": "preset",
      escalationPaths: "docs/**",
      "escalationPaths.shown": "docs/**",
    });
    expect(parsePolicy(back)).toEqual({
      policy: { preset: "standard", overrides: {} },
      errors: [],
    });
    const typed = new URLSearchParams({
      preset: "standard",
      "requiredChecks.mode": "preset",
      requiredChecks: "unit",
      "requiredChecks.shown": "",
    });
    const parsed = parsePolicy(typed);
    expect(parsed.errors[0]).toContain("you changed the list but left it on the preset");
    // The form comes back with the typed list, so resubmitting keeps it.
    expect(parsed.policy.overrides).toEqual({ requiredChecks: ["unit"] });
  });

  it("refuses a switch that is not the preset, on, or off, and a number too large", () => {
    const { errors } = parsePolicy(
      new URLSearchParams({
        preset: "standard",
        autoMerge: "yes",
        maxReviewRounds: "9007199254740993",
      }),
    );
    expect(errors).toHaveLength(2);
  });

  it("leaves settings on their preset and reads changed ones", () => {
    const form = new URLSearchParams({
      preset: "yolo",
      autoRevert: "",
      allowNoChecks: "on",
      maxReviewRounds: "",
      "requiredChecks.mode": "preset",
      requiredChecks: "",
    });
    expect(parsePolicy(form)).toEqual({
      policy: { preset: "yolo", overrides: { allowNoChecks: true } },
      errors: [],
    });
  });

  it("refuses an unknown preset and a bad number", () => {
    const { errors } = parsePolicy(new URLSearchParams({ preset: "wild", maxReviewRounds: "-1" }));
    expect(errors).toHaveLength(2);
  });
});
