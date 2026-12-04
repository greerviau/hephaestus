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
  it("has one form with one save bar that names the next version, and no save per section", async () => {
    dashboard = await startDashboard({ github });
    const base = current().store.current()?.id ?? 0;
    const { html } = await current().get("/projects/octo/app");

    expect(
      html.match(/<form class="form wide" method="post" action="\/projects\/save">/g),
    ).toHaveLength(1);
    expect(html.match(/class="savebar sticky"/g)).toHaveLength(1);
    expect(html).toContain(`>Save as v${String(base + 1)} on v${String(base)}</button>`);
    for (const old of ["Save policy", "Save skills", "Save title", "Save survey"]) {
      expect(html).not.toContain(old);
    }
    const order = [
      "<h2>Merge policy",
      "<h2>Skills",
      "<h2>T3<",
      "<h2>Design survey",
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

  it("says the survey's run state in its head and names the host's zone in the schedule hint", async () => {
    dashboard = await startDashboard({
      github,
      deploy: markDeployed,
      surveys: {
        status: () => ({
          nextRunAt: "2026-12-07T03:00:00.000Z",
          running: false,
          last: {
            id: 1,
            repo: "octo/app",
            maxIssues: 3,
            calls: 12,
            filed: [],
            held: [],
            startedAt: "2026-11-30T03:00:00.000Z",
            endedAt: "2026-11-30T03:10:00.000Z",
            durationMs: 600_000,
            outcome: "finished",
            error: null,
          },
        }),
      },
    });
    await submit({ enabled: "on", deploy: "on" });
    await current().deploysSettled();

    const { html } = await current().get("/projects/octo/app");

    expect(html).toMatch(
      /<h2>Design survey<\/h2><span class="r">Mondays at 03:00 &middot; next run <time[^>]*>[^<]*<\/time> &middot; last run filed nothing<\/span>/,
    );
    expect(html).toContain("Five cron fields, in the host's time zone (");
    expect(html).toContain(
      'files each finding as an issue that waits on <a href="/triage">Triage</a>. It changes no code.</p>',
    );
  });
});

describe("The design survey's schedule in words", () => {
  it("shows the saved schedule in words in the section head and under the field, without scripts", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    const off = (await current().get("/projects/octo/app")).html;
    expect(off).toContain('<h2>Design survey</h2><span class="r">Mondays at 03:00, off</span>');
    expect(off).toContain('data-schedule-words="schedule-words"');
    expect(off).toContain(
      '<span class="hint" id="schedule-words" aria-live="polite">Mondays at 03:00</span>',
    );
    expect(off).toContain('<script src="/assets/schedule-words.js" defer></script>');

    await submit({ enabled: "on", schedule: "30 9 * * 1-5", deploy: "on" });
    await current().deploysSettled();
    const on = (await current().get("/projects/octo/app")).html;
    expect(on).toContain('<h2>Design survey</h2><span class="r">Weekdays at 09:30</span>');
    expect(on).toContain('id="schedule-words" aria-live="polite">Weekdays at 09:30</span>');
  });

  it("shows a custom schedule with its cron, and a refused schedule as an error under the field", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });
    await submit({ enabled: "on", schedule: "0 4 1-7 * 1", deploy: "on" });
    await current().deploysSettled();
    const custom = (await current().get("/projects/octo/app")).html;
    expect(custom).toContain('<span class="r">Custom schedule <code>0 4 1-7 * 1</code></span>');
    expect(custom).toMatch(
      /id="schedule-words" aria-live="polite">Custom schedule <code>0 4 1-7 \* 1<\/code>, next run <time datetime="[^"]+"/,
    );

    const refused = await (await submit({ schedule: "0 9 * * FUN", deploy: "on" })).text();
    expect(refused).toContain(
      'id="schedule-words" aria-live="polite"><span class="err">Not a cron schedule: give five fields, minute, hour, day of month, month, and weekday.</span></span>',
    );
  });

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
  it("saves every changed part in one version and names them in its message", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });

    const both = await submit({ t3Title: "App", skills: ["triage"], deploy: "on" });

    expect(both.headers.get("location")).toMatch(/^\/projects\?change=edited&saved=\d+$/);
    expect(current().store.current()?.message).toBe("Change the skills and T3 title of octo/app");
    expect(current().store.current()?.document.projects["octo/app"]).toMatchObject({
      skills: ["triage"],
      t3Title: "App",
    });
  });

  it("names one changed part as before, and refuses a form that changes nothing", async () => {
    dashboard = await startDashboard({ github, deploy: markDeployed });

    const title = await submit({ t3Title: "App", deploy: "on" });
    expect(title.headers.get("location")).toMatch(/^\/projects\?change=title&saved=\d+$/);
    expect(current().store.current()?.message).toBe("Change the T3 title of octo/app");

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
    expect(page.html).toContain('action="/factory/project/pause"');
    expect(page.html).toContain('<span class="facts"><span>0 active tasks</span>');

    const paused = await current().post("/factory/project/pause", {
      repo: "octo/app",
      back: "/projects/octo/app",
    });
    expect(paused.status).toBe(303);
    expect(paused.headers.get("location")).toBe("/projects/octo/app?notice=project-paused");
    expect(current().h.pipeline.pausedProjects()).toEqual(["octo/app"]);
    expect(current().h.pipeline.paused()).toBe(false);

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
    expect(current().h.pipeline.pausedProjects()).toEqual([]);
  });

  it("changes nothing for a repo that is not a factory project", async () => {
    dashboard = await startDashboard({ github });
    const refused = await current().post("/factory/project/pause", {
      repo: "octo/elsewhere",
      back: "/projects",
    });
    expect(refused.headers.get("location")).toBe("/projects?notice=project-pause-failed");
    expect(current().h.pipeline.pausedProjects()).toEqual([]);
    expect(current().h.pipeline.paused()).toBe(false);
    const { html } = await current().get("/projects?notice=project-pause-failed");
    expect(html).toContain("That repo is not a factory project");
  });
});
