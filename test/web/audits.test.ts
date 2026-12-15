import { FactoryProjects } from "../../src/factory/projects.js";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { AUDIT_PRESETS, type AuditConfig } from "../../src/config/audit.js";
import { AuditRuns, Audits, type AuditRun, type AuditStatus } from "../../src/factory/audit.js";
import type { HermesRun } from "../../src/hermes/cli.js";
import { parseCron } from "../../src/web/schedule-time.js";
import { STYLESHEET } from "../../src/web/style.js";
import { saveSettingsOf } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";
import { postAudit } from "./project-form.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

function markDeployed(id: number): Promise<Record<string, never>> {
  dashboard?.store.markDeployed(id);
  return Promise.resolve({});
}

const DRIFT = AUDIT_PRESETS.find((preset) => preset.id === "design-drift");

/** Gives octo/app the audits in audits as a saved setting, which applies at once. */
function saveAudits(audits: unknown[]): void {
  const { store } = current();
  const document = structuredClone(store.settings.current()?.document);
  const project = document?.projects["octo/app"];
  if (document === undefined || project === undefined) throw new Error("no project");
  project.audits = audits as never;
  saveSettingsOf(store, document);
}

/** The audits of octo/app now in force, from the saved settings. */
function auditsInForce(): AuditConfig[] | undefined {
  return current().store.settings.deployed()?.document.projects["octo/app"]?.audits;
}

const audit = (fields: Record<string, unknown>): Record<string, unknown> => ({
  name: "Design drift",
  goal: "Find drift.",
  evidence: "Quote the lines.",
  ...fields,
});

/** An ended run of the Design drift audit of octo/app, with the fields given. */
const endedRun = (fields: Partial<AuditRun>): AuditRun => ({
  id: 1,
  repo: "octo/app",
  audit: "Design drift",
  maxIssues: 3,
  calls: 12,
  filed: [],
  held: [],
  startedAt: "2026-11-30T03:00:00.000Z",
  endedAt: "2026-11-30T03:10:00.000Z",
  durationMs: 600_000,
  outcome: "finished",
  error: null,
  summary: null,
  ...fields,
});

/** The page's text outside the schedule field, which may hold a cron. */
function outsideFields(html: string): string {
  return html.replace(/<div class="schedule-field".*?aria-live="polite">.*?<\/span><\/div>/gs, "");
}

describe("The project page's Audits section", () => {
  it("lists each audit with its schedule in words, cap, admission, next run, and last run", async () => {
    const statuses = new Map<string, AuditStatus>([
      [
        "Design drift",
        {
          nextRunAt: "2026-12-07T03:00:00.000Z",
          running: false,
          queued: false,
          last: endedRun({ filed: [41, 42] }),
        },
      ],
      ["Test cleanup", { running: true, queued: false }],
    ]);
    dashboard = await startDashboard({
      audits: { status: () => statuses, recent: () => [], request: () => "unknown" },
    });
    saveAudits([
      audit({ enabled: true }),
      audit({ name: "Test cleanup", enabled: true, schedule: "0 4 1 * *", maxIssues: 5 }),
      audit({ name: "Odd days", schedule: "0 4 1-7 * 1", admission: "auto" }),
    ]);

    const { html } = await current().get("/projects/octo/app");

    expect(html).toContain('<a class="btn" href="/projects/octo/app/new-audit">Add audit</a>');
    const row = (name: string): string => {
      const start = html.indexOf(`>${name}</a>`);
      return html.slice(start, html.indexOf("</li>", start));
    };
    expect(row("Design drift")).toContain("Mondays at 03:00");
    expect(row("Design drift")).toContain("3 per run");
    expect(row("Design drift")).toContain("Wait on Triage");
    expect(row("Design drift")).toMatch(/<time datetime="2026-12-07T03:00:00.000Z"/);
    expect(row("Design drift")).toContain(
      'Filed <a href="https://github.com/octo/app/issues/41">#41</a>, <a href="https://github.com/octo/app/issues/42">#42</a>',
    );
    expect(row("Test cleanup")).toContain("1st of each month at 04:00");
    expect(row("Test cleanup")).toContain("5 per run");
    expect(row("Test cleanup")).toContain("Running now");
    expect(row("Odd days")).toContain("Custom schedule");
    expect(row("Odd days")).toContain("Admit on filing");
    expect(row("Odd days")).toContain("Off");
    expect(row("Odd days")).toContain("Never run");
    for (const cron of ["0 3 * * 1", "0 4 1 * *", "0 4 1-7 * 1"]) {
      expect(outsideFields(html)).not.toContain(cron);
    }
  });

  it("shows the last run's outcome: filed nothing, failed, or never run", async () => {
    const statuses = new Map<string, AuditStatus>([
      [
        "Design drift",
        { running: false, queued: false, last: endedRun({ summary: "Read src/." }) },
      ],
      [
        "Test cleanup",
        {
          running: false,
          queued: false,
          last: endedRun({ outcome: "failed", error: "The run failed: boom" }),
        },
      ],
      ["Dead code", { running: false, queued: false }],
    ]);
    dashboard = await startDashboard({
      audits: { status: () => statuses, recent: () => [], request: () => "unknown" },
    });
    saveAudits([
      audit({ enabled: true }),
      audit({ name: "Test cleanup", enabled: true }),
      audit({ name: "Dead code", enabled: true }),
    ]);

    const { html } = await current().get("/projects/octo/app");
    const row = (name: string): string => {
      const start = html.indexOf(`>${name}</a>`);
      return html.slice(start, html.indexOf("</li>", start));
    };
    expect(row("Design drift")).toContain("Filed nothing");
    expect(row("Test cleanup")).toContain("Failed");
    expect(row("Dead code")).toContain("Never run");
  });

  it("shows a skipped last run with its reason on the project page and the audit's page", async () => {
    const skipped: AuditStatus = {
      running: false,
      queued: false,
      last: {
        id: 2,
        repo: "octo/app",
        audit: "Design drift",
        maxIssues: 0,
        calls: 0,
        filed: [],
        held: [],
        startedAt: "2026-11-30T03:00:00.000Z",
        endedAt: "2026-11-30T03:00:00.000Z",
        durationMs: 0,
        outcome: "skipped",
        error: "3 of its tasks are unfinished",
        summary: null,
      },
    };
    dashboard = await startDashboard({
      audits: {
        status: () => new Map([["Design drift", skipped]]),
        recent: () => [],
        request: () => "unknown",
      },
    });
    saveAudits([audit({ enabled: true, admission: "auto" })]);

    for (const path of ["/projects/octo/app", "/projects/octo/app/audits/Design%20drift"]) {
      const { html } = await current().get(path);
      expect(html, path).toContain("Skipped: 3 of its tasks are unfinished");
      expect(html, path).not.toContain("Filed nothing");
    }
  });

  it("says when the project has no audit yet", async () => {
    dashboard = await startDashboard();
    const { html } = await current().get("/projects/octo/app");
    expect(html).toContain("<h2>Audits</h2>");
    expect(html).toContain('<p class="empty">No audit yet.</p>');
  });

  it("shows the store error banner on the project page and the audit's page when the audit runs cannot be read", async () => {
    dashboard = await startDashboard({
      audits: {
        status: () => {
          throw new Error("database is locked");
        },
        recent: () => {
          throw new Error("database is locked");
        },
        request: () => "unknown",
      },
    });
    saveAudits([audit({ enabled: true })]);

    for (const path of ["/projects/octo/app", "/projects/octo/app/audits/Design%20drift"]) {
      const { status, html } = await current().get(path);
      expect(status).toBe(200);
      expect(html).toContain("Hephaestus could not read its store");
      expect(html).toContain(">Design drift<");
    }
  });
});

describe("An audit's Recent runs", () => {
  /** The Recent runs section of the audit page. */
  async function recentRuns(runs: AuditRun[]): Promise<{ html: string; asked: string[][] }> {
    const asked: string[][] = [];
    dashboard = await startDashboard({
      audits: {
        status: () => new Map(),
        recent: (repo, name) => {
          asked.push([repo, name]);
          return runs;
        },
        request: () => "unknown",
      },
    });
    saveAudits([audit({ enabled: true })]);
    const { html } = await current().get("/projects/octo/app/audits/Design%20drift");
    const start = html.indexOf("<h2>Recent runs</h2>");
    expect(start).toBeGreaterThan(-1);
    return { html: html.slice(start, html.indexOf("</section>", start)), asked };
  }

  it("lists each run newest first with its outcome, time, duration, calls, filed issues, and summary", async () => {
    const { html, asked } = await recentRuns([
      endedRun({
        id: 3,
        filed: [41, 42],
        calls: 34,
        startedAt: "2026-12-01T03:00:00.000Z",
        durationMs: 754_000,
        summary: "Read src/factory.\nFiled two modules that build the branch name.",
      }),
      endedRun({
        id: 2,
        calls: 1,
        startedAt: "2026-11-30T03:00:00.000Z",
        durationMs: 20_000,
        summary: "Read src/ and docs/. Nothing met the evidence bar, so I filed nothing.",
      }),
    ]);
    expect(asked).toEqual([["octo/app", "Design drift"]]);
    const first = html.indexOf("#41");
    const second = html.indexOf("Filed nothing");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(html).toContain(
      'Filed <a href="https://github.com/octo/app/issues/41">#41</a>, <a href="https://github.com/octo/app/issues/42">#42</a>',
    );
    expect(html).toContain('<time datetime="2026-12-01T03:00:00.000Z"');
    expect(html).toContain("12 min, 34 calls");
    expect(html).toContain('<span class="line">Read src/factory.</span>');
    expect(html).toContain(
      '<span class="line">Filed two modules that build the branch name.</span>',
    );
    expect(html).toContain('<time datetime="2026-11-30T03:00:00.000Z"');
    expect(html).toContain("under 1 min, 1 call");
    expect(html).toContain(
      "Read src/ and docs/. Nothing met the evidence bar, so I filed nothing.",
    );
  });

  it("says so for a run that ended without a summary, and gives a failed run's reason", async () => {
    const { html } = await recentRuns([
      endedRun({ id: 2, outcome: "failed", error: "The run took longer than 20 minutes." }),
      endedRun({ id: 1, summary: "<b>not bold</b>" }),
    ]);
    expect(html).toContain("Failed");
    expect(html).toContain("The run took longer than 20 minutes.");
    expect(html).toContain("No summary: the auditor ended the run without one.");
    expect(html).toContain("&lt;b&gt;not bold&lt;/b&gt;");
  });

  it("links the issues a failed run filed before it failed, beside its reason", async () => {
    const { html } = await recentRuns([
      endedRun({ id: 2, outcome: "failed", error: "The run failed: boom", filed: [43] }),
    ]);
    expect(html).toContain(
      'Failed</span>, filed <a href="https://github.com/octo/app/issues/43">#43</a>',
    );
    expect(html).toContain("The run failed: boom");
  });

  it("gives a skipped run's reason and no missing-summary note, since it started no session", async () => {
    const { html } = await recentRuns([
      endedRun({ id: 2, outcome: "skipped", error: "3 of its tasks are unfinished", calls: 0 }),
    ]);
    expect(html).toContain("Skipped: 3 of its tasks are unfinished");
    expect(html).not.toContain("No summary");
  });

  it("says when no run of the audit has ended", async () => {
    const { html } = await recentRuns([]);
    expect(html).toContain('<p class="empty">No run has ended yet.</p>');
  });
});

describe("The new audit page", () => {
  it("offers six presets, starting from Design drift", async () => {
    dashboard = await startDashboard();
    const drift = (await current().get("/projects/octo/app/new-audit")).html;
    const picker = /<div class="presets" role="group" aria-label="Preset">(.*?)<\/div>/s.exec(
      drift,
    )?.[1];
    const cards = [
      ...(picker ?? "").matchAll(
        /<a class="preset" href="([^"]*)"([^>]*)><strong>([^<]*)<\/strong>/g,
      ),
    ];
    expect(cards.map((card) => card[3])).toEqual([
      "Design drift",
      "Test cleanup",
      "Module deepening",
      "Dependency check",
      "Dead code",
      "Blank",
    ]);
    expect(cards.map((card) => card[1])).toEqual(
      [
        "design-drift",
        "test-cleanup",
        "module-deepening",
        "dependency-check",
        "dead-code",
        "blank",
      ].map((id) => `/projects/octo/app/new-audit?preset=${id}`),
    );
    expect(cards.map((card) => card[2])).toEqual([' aria-current="true"', "", "", "", "", ""]);
    expect(drift).toContain('name="name" class="w-240" value="Design drift"');
    expect(drift).toContain("Find design drift: problems that no single pull request shows");
    expect(drift).toContain('<input type="checkbox" name="enabled" value="on">');
    expect(drift).toContain(
      '<span class="hint" id="schedule-words" aria-live="polite">Mondays at 03:00</span>',
    );

    const blank = (await current().get("/projects/octo/app/new-audit?preset=blank")).html;
    expect(blank).toContain('name="name" class="w-240" value=""');
    expect(blank).toContain(
      '<textarea id="goal" name="goal" rows="8" maxlength="4000" required aria-describedby="goal-hint"></textarea>',
    );
  });

  it("fills the goal and evidence bar from Module deepening when it is chosen", async () => {
    dashboard = await startDashboard();
    const page = (await current().get("/projects/octo/app/new-audit?preset=module-deepening")).html;
    expect(page).toContain('aria-current="true"><strong>Module deepening</strong>');
    expect(page).toContain('name="name" class="w-240" value="Module deepening"');
    const goal = /<textarea id="goal"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    const evidence = /<textarea id="evidence"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    expect(goal).toMatch(/pass-through wrappers/i);
    expect(goal).toContain("deletion test");
    expect(goal).toContain("renames");
    expect(evidence).toContain("get_change_hotspots");
    expect(evidence).toContain("caller");
  });

  it("offers Test cleanup, whose goal names what to find and whose evidence bar asks for the guarded behavior and the covering test", async () => {
    dashboard = await startDashboard();
    const page = (await current().get("/projects/octo/app/new-audit")).html;
    expect(page).toContain(
      '<a class="preset" href="/projects/octo/app/new-audit?preset=test-cleanup"><strong>Test cleanup</strong>',
    );

    const cleanup = (await current().get("/projects/octo/app/new-audit?preset=test-cleanup")).html;
    expect(cleanup).toContain(
      '<a class="preset" href="/projects/octo/app/new-audit?preset=test-cleanup" aria-current="true"><strong>Test cleanup</strong>',
    );
    expect(cleanup).toContain('name="name" class="w-240" value="Test cleanup"');
    const goal = /<textarea id="goal"[^>]*>([^<]*)<\/textarea>/.exec(cleanup)?.[1] ?? "";
    for (const kind of [
      "Tautological tests",
      "Tests that cannot fail",
      "Tests that break on a refactor that keeps behavior",
      "Duplicate tests of one behavior",
      "Skipped or disabled tests left in",
      "Dead test helpers and fixtures",
      "Tests that pin incidental output",
    ]) {
      expect(goal).toContain(kind);
    }
    const evidence = /<textarea id="evidence"[^>]*>([^<]*)<\/textarea>/.exec(cleanup)?.[1] ?? "";
    expect(evidence).toContain("Quote each test by its file and name");
    expect(evidence).toContain("name the behavior it claims to guard");
    expect(evidence).toContain("the other test that covers that behavior");
    expect(evidence).toContain("why the test guards no behavior");
    expect(evidence).toContain("Propose deleting or merging a test only on that evidence");
  });

  it("fills the name, goal, and evidence bar from Dependency check, which leaves version bumps and vulnerabilities out", async () => {
    dashboard = await startDashboard();
    const page = (await current().get("/projects/octo/app/new-audit?preset=dependency-check")).html;
    expect(page).toContain('aria-current="true"><strong>Dependency check</strong>');
    expect(page).toContain('name="name" class="w-240" value="Dependency check"');
    const goal = /<textarea id="goal"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    const evidence = /<textarea id="evidence"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    for (const kind of [
      "Packages the manifest declares that no code imports",
      "Two packages that do the same job",
      "A package used for a few lines the code could own",
      "A runtime package declared as a dev dependency, or the reverse",
      "A lockfile that holds several versions of one package",
    ]) {
      expect(goal).toContain(kind);
    }
    expect(goal).toContain("Leave version bumps and known vulnerabilities out");
    expect(evidence).toContain("Name the manifest line");
    expect(evidence).toContain("Show the search for its imports");
    expect(evidence).toContain("quote every line that uses it");
  });

  it("fills the name, goal, and evidence bar from Dead code, whose evidence bar checks entry points, config, and code loaded by name", async () => {
    dashboard = await startDashboard();
    const page = (await current().get("/projects/octo/app/new-audit?preset=dead-code")).html;
    expect(page).toContain('aria-current="true"><strong>Dead code</strong>');
    expect(page).toContain('name="name" class="w-240" value="Dead code"');
    const goal = /<textarea id="goal"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    const evidence = /<textarea id="evidence"[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    for (const kind of [
      "Exports no other file imports",
      "Functions with no callers",
      "Branches behind flags or settings that can no longer be set",
      "Commented-out blocks",
      "Files nothing loads",
    ]) {
      expect(goal).toContain(kind);
    }
    expect(evidence).toContain("Show the search for every reference");
    expect(evidence).toContain("outside its own definition and its own tests");
    expect(evidence).toContain("the entry points");
    expect(evidence).toContain("the config");
    expect(evidence).toContain("anything loaded by name, such as routes, plugins, or tools");
  });

  it("answers 404 for a project that is not a factory project, or an audit it does not have", async () => {
    dashboard = await startDashboard();
    expect((await current().get("/projects/octo/none/new-audit")).status).toBe(404);
    expect((await current().get("/projects/octo/app/audits/Missing")).status).toBe(404);
    expect((await current().get("/projects/octo/app/audits/%E0%A4%A")).status).toBe(404);
  });
});

describe("Saving an audit", () => {
  it("adds a Design drift audit from the preset, turned on, and goes back to the project", async () => {
    const deployed: number[] = [];
    dashboard = await startDashboard({
      deploy: (id) => {
        deployed.push(id);
        return markDeployed(id);
      },
    });
    const saved = await postAudit(current(), "/projects/octo/app/new-audit", { enabled: "on" });
    expect(saved.headers.get("location")).toBe("/projects/octo/app?change=audit&applied=1");
    expect(current().store.count()).toBe(1);
    expect(deployed).toEqual([]);
    expect(auditsInForce()).toEqual([
      {
        name: "Design drift",
        goal: DRIFT?.goal,
        evidence: DRIFT?.evidence,
        schedule: "0 3 * * 1",
        maxIssues: 3,
        admission: "triage",
        enabled: true,
      },
    ]);
    const back = (await current().get(saved.headers.get("location") ?? "")).html;
    expect(back).toContain("Audit saved");
    expect(back).toContain('<a href="/settings/changes">See the log of changes</a>');
    expect(back).not.toContain("applied at once");
  });

  it("saves the owner's edit to the Test cleanup text, which a later change to the preset leaves as saved", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    const preset = AUDIT_PRESETS.find((each) => each.id === "test-cleanup") as
      { goal: string; evidence: string } | undefined;
    if (preset === undefined) throw new Error("no Test cleanup preset");
    const shipped = { goal: preset.goal, evidence: preset.evidence };
    const evidence = `${shipped.evidence} Leave the end-to-end tests under test/e2e alone.`;
    const saved = await postAudit(current(), "/projects/octo/app/new-audit?preset=test-cleanup", {
      evidence,
    });
    expect(saved.status).toBe(303);
    const stored = () => auditsInForce()?.[0];
    expect(stored()).toMatchObject({ name: "Test cleanup", goal: shipped.goal, evidence });

    try {
      preset.goal = "A later release's goal.";
      preset.evidence = "A later release's evidence bar.";
      expect(stored()).toMatchObject({ goal: shipped.goal, evidence });
      const page = (await current().get("/projects/octo/app/audits/Test%20cleanup")).html;
      expect(page).toContain("Leave the end-to-end tests under test/e2e alone.");
      expect(page).toContain("Find tests that cost upkeep and guard no behavior");
      expect(page).not.toContain("A later release");
    } finally {
      Object.assign(preset, shipped);
    }
  });

  it("refuses a duplicate name, an empty goal or evidence, a bad cron, and a cap outside 1 to 20", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({})]);
    const count = current().store.count();
    const changes = current().store.settings.changes().length;
    for (const [changes, error] of [
      [{ name: "design DRIFT" }, "The project already has an audit named design DRIFT."],
      [{ goal: " " }, "Give the audit a goal of at most 4000 characters."],
      [{ evidence: "" }, "Give the audit an evidence bar of at most 4000 characters."],
      [{ cron: "every day" }, "Give the Advanced cron as five fields"],
      [{ time: "25:00" }, "Give the time of day as HH:MM on a 24-hour clock, such as 03:00."],
      [{ maxIssues: "0" }, "Give the issues per run as a whole number from 1 to 20."],
      [{ maxIssues: "21" }, "Give the issues per run as a whole number from 1 to 20."],
      [{ name: ".." }, "Give the audit a name of 1 to 60 characters that is not only dots."],
      [
        { admission: "sometimes" },
        "Choose whether findings wait on Triage or are admitted on their own.",
      ],
    ] as const) {
      const refused = await postAudit(current(), "/projects/octo/app/new-audit?preset=blank", {
        name: "Other",
        goal: "A goal.",
        evidence: "Some evidence.",
        deploy: "on",
        ...changes,
      });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain(error);
    }
    expect(current().store.count()).toBe(count);
    expect(current().store.settings.changes()).toHaveLength(changes);
    expect(auditsInForce()).toMatchObject([{ name: "Design drift" }]);
  });

  it("edits an audit on its own page, renames it, and refuses a form that changes nothing", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({ enabled: true })]);

    const page = (await current().get("/projects/octo/app/audits/Design%20drift")).html;
    expect(page).toContain(
      '<span class="hint" id="schedule-words" aria-live="polite">Mondays at 03:00</span>',
    );
    expect(page).toContain('<script src="/assets/schedule-picker.js" defer></script>');
    expect(outsideFields(page)).not.toContain("0 3 * * 1");

    const same = await postAudit(current(), "/projects/octo/app/audits/Design%20drift", {
      deploy: "on",
    });
    expect(same.status).toBe(400);
    expect(await same.text()).toContain("Nothing to save: the form matches version");

    const renamed = await postAudit(current(), "/projects/octo/app/audits/Design%20drift", {
      name: "Drift",
      cron: "0 4 1 * *",
    });
    expect(renamed.headers.get("location")).toBe("/projects/octo/app?change=audit&applied=1");
    expect(current().store.count()).toBe(1);
    expect(auditsInForce()).toMatchObject([
      { name: "Drift", schedule: "0 4 1 * *", enabled: true },
    ]);
    const words = (await current().get("/projects/octo/app/audits/Drift")).html;
    expect(words).toContain("1st of each month at 04:00");

    const off = await postAudit(current(), "/projects/octo/app/audits/Drift", { enabled: null });
    expect(off.status).toBe(303);
    expect(auditsInForce()).toMatchObject([{ name: "Drift", enabled: false }]);
    expect(current().store.settings.changes()[0]).toMatchObject({
      key: "projects",
      author: "dashboard",
    });
  });

  it("removes an audit, which applies at once", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({})]);
    const base = current().store.current()?.id ?? 0;
    const page = (await current().get("/projects/octo/app/audits/Design%20drift")).html;
    expect(page).toMatch(
      /action="\/projects\/audits\/remove">.*<button type="submit" class="danger solid">Remove audit<\/button>/s,
    );
    const removed = await current().post("/projects/audits/remove", {
      repo: "octo/app",
      name: "Design drift",
      parentId: String(base),
    });
    expect(removed.headers.get("location")).toBe(
      "/projects/octo/app?change=audit-removed&applied=1",
    );
    expect(current().store.count()).toBe(1);
    expect(auditsInForce()).toBeUndefined();
  });

  it("answers the store error page, and changes nothing, when the config cannot be read on save or remove", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({})]);
    const base = current().store.current();
    const fields = {
      repo: "octo/app",
      name: "Design drift",
      original: "Design drift",
      goal: "Find more drift.",
      evidence: "Quote the lines.",
      days: "mon",
      time: "03:00",
      maxIssues: "3",
      admission: "triage",
      parentId: String(base?.id ?? 0),
      deploy: "on",
    };
    const locked = vi.spyOn(current().store, "current").mockImplementation(() => {
      throw new Error("database is locked");
    });

    for (const path of ["/projects/audits/save", "/projects/audits/remove"]) {
      const response = await current().post(path, fields);
      const html = await response.text();
      expect(response.status, path).toBe(503);
      expect(html, path).toContain("Hephaestus could not read its store");
      expect(html, path).not.toContain("database is locked");
    }
    locked.mockRestore();
    expect(current().store.current()?.id).toBe(base?.id);
    expect(auditsInForce()).toMatchObject([{ name: "Design drift", goal: "Find drift." }]);
  });
});

/** A dashboard whose audits are the real scheduler on its own store, with a stopped clock. */
async function withScheduler(): Promise<{ audits: Audits; hermes: Mock<HermesRun> }> {
  const holder: { audits?: Audits } = {};
  const real = (): Audits => {
    if (holder.audits === undefined) throw new Error("no scheduler");
    return holder.audits;
  };
  dashboard = await startDashboard({
    deploy: markDeployed,
    audits: {
      status: (repo) => real().status(repo),
      recent: (repo, name) => real().recent(repo, name),
      request: (repo, name) => real().request(repo, name),
    },
  });
  const live = current();
  const clock = { now: new Date("2026-12-06T12:00:00Z") };
  const hermes = vi.fn<HermesRun>(() => Promise.resolve(""));
  const audits = new Audits({
    db: live.h.db,
    runs: new AuditRuns({ db: live.h.db, now: () => clock.now }),
    intake: live.h.intake,
    config: () => live.store.settings.deployed()?.document,
    projects: new FactoryProjects(() => live.store.settings.deployed()?.document.projects),
    hermes: () => hermes,
    timeZone: () => "UTC",
    now: () => clock.now,
  });
  holder.audits = audits;
  return { audits, hermes };
}

describe("The audit schedule picker", () => {
  const PATH = "/projects/octo/app/audits/Design%20drift";
  const stored = () => auditsInForce()?.[0];
  const ticked = (html: string): string[] =>
    [...html.matchAll(/<input type="checkbox" name="days" value="(\w+)" checked>/g)].map(
      (match) => match[1] ?? "",
    );

  it("shows a new audit's schedule as days and a time of day, with no cron box", async () => {
    dashboard = await startDashboard();
    const html = (await current().get("/projects/octo/app/new-audit")).html;
    expect(ticked(html)).toEqual(["mon"]);
    expect(html).toContain('name="time" value="03:00"');
    expect(html).toContain('<details class="fold"><summary>Advanced: cron</summary>');
    expect(html).toContain('name="cron" value=""');
    expect(html).toContain('<span class="hint">None ticked runs it every day.</span>');
    expect(html).toContain("in the host's time zone (");
    expect(html).not.toContain('name="schedule"');
  });

  it("shows a saved 0 3 * * 1 as Monday at 03:00, and a daily schedule as every day ticked", async () => {
    dashboard = await startDashboard();
    saveAudits([audit({}), audit({ name: "Daily", schedule: "15 22 * * *" })]);
    const weekly = (await current().get(PATH)).html;
    expect(ticked(weekly)).toEqual(["mon"]);
    expect(weekly).toContain('name="time" value="03:00"');
    expect(weekly).toContain('name="cron" value=""');
    const daily = (await current().get("/projects/octo/app/audits/Daily")).html;
    expect(ticked(daily)).toEqual(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);
    expect(daily).toContain('name="time" value="22:15"');
    expect(daily).toContain("Every day at 22:15");
  });

  it("saves the picked days and time as cron, whose next run falls on them", async () => {
    const { audits } = await withScheduler();
    saveAudits([audit({ enabled: true })]);
    const saved = await postAudit(current(), PATH, {
      days: ["sat", "thu"],
      time: "05:30",
      deploy: "on",
    });
    expect(saved.status).toBe(303);
    await current().deploysSettled();
    expect(stored()?.schedule).toBe("30 5 * * 4,6");
    expect(parseCron(stored()?.schedule ?? "")).toBeDefined();
    await audits.tick();
    expect(audits.status("octo/app").get("Design drift")?.nextRunAt).toBe(
      "2026-12-10T05:30:00.000Z",
    );
    expect((await current().get(PATH)).html).toContain("Thursdays and Saturdays at 05:30");
  });

  it("saves no ticked days as every day, whose next run is the next time of day", async () => {
    const { audits } = await withScheduler();
    saveAudits([audit({ enabled: true })]);
    const saved = await postAudit(current(), PATH, { days: null, time: "18:45", deploy: "on" });
    expect(saved.status).toBe(303);
    await current().deploysSettled();
    expect(stored()?.schedule).toBe("45 18 * * *");
    await audits.tick();
    expect(audits.status("octo/app").get("Design drift")?.nextRunAt).toBe(
      "2026-12-06T18:45:00.000Z",
    );
  });

  it.each(["*/15 * * * *", "0 0 1 * *"])(
    "shows %s, which the picker cannot express, in Advanced, and a save that leaves it keeps it",
    async (schedule) => {
      dashboard = await startDashboard({ deploy: markDeployed });
      saveAudits([audit({ schedule })]);
      const html = (await current().get(PATH)).html;
      expect(html).toContain('<details class="fold" open><summary>Advanced: cron</summary>');
      expect(html).toContain(`name="cron" value="${schedule}"`);
      expect(ticked(html)).toEqual([]);

      const saved = await postAudit(current(), PATH, { goal: "Find more drift.", deploy: "on" });
      expect(saved.status).toBe(303);
      await current().deploysSettled();
      expect(stored()).toMatchObject({ goal: "Find more drift.", schedule });
    },
  );

  it("saves days and time once the owner empties the Advanced cron", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({ schedule: "0 0 1 * *" })]);
    const saved = await postAudit(current(), PATH, {
      cron: "",
      days: "fri",
      time: "07:00",
      deploy: "on",
    });
    expect(saved.status).toBe(303);
    await current().deploysSettled();
    expect(stored()?.schedule).toBe("0 7 * * 5");
  });

  it("puts a refused form's days and time back as the owner set them", async () => {
    dashboard = await startDashboard({ deploy: markDeployed });
    saveAudits([audit({})]);
    const refused = await postAudit(current(), PATH, {
      days: ["tue", "wed"],
      time: "7 am",
      deploy: "on",
    });
    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(ticked(html)).toEqual(["tue", "wed"]);
    expect(html).toContain('name="time" value="7 am"');
  });

  it("words the picker's schedule at /schedule-words as the owner changes it", async () => {
    dashboard = await startDashboard();
    const words = async (query: string): Promise<string> => {
      const answer = await current().get(`/schedule-words?${query}`);
      expect(answer.status).toBe(200);
      return answer.html;
    };
    expect(await words("days=mon&days=thu&time=09:30&cron=")).toBe(
      "Mondays and Thursdays at 09:30",
    );
    expect(await words("time=09:30&cron=")).toBe("Every day at 09:30");
    expect(await words("days=mon&time=09:30&cron=0+4+1+*+*")).toBe("1st of each month at 04:00");
    expect(await words("days=mon&time=noon&cron=")).toContain(
      "Give the time of day as HH:MM on a 24-hour clock",
    );
  });
});

describe("Run now", () => {
  it("queues one run from the audit's page, says so, and runs it on the next pass", async () => {
    const { audits, hermes } = await withScheduler();
    saveAudits([audit({ enabled: true })]);
    await audits.tick();
    const path = "/projects/octo/app/audits/Design%20drift";

    const idle = (await current().get(path)).html;
    expect(idle).toContain(
      '<form class="inline" method="post" action="/projects/audits/run"><input type="hidden" name="repo" value="octo/app"><input type="hidden" name="name" value="Design drift"><input type="hidden" name="back" value="/projects/octo/app/audits/Design%20drift"><button type="submit">Run now</button></form>',
    );

    const first = await current().post("/projects/audits/run", {
      repo: "octo/app",
      name: "Design drift",
      back: path,
    });
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe(`${path}?notice=audit-queued`);
    const queued = (await current().get(first.headers.get("location") ?? "")).html;
    expect(queued).toContain("Run queued");
    expect(queued).toContain(
      '<button type="submit" disabled title="A run of this audit waits for its turn.">Queued</button>',
    );

    const second = await current().post("/projects/audits/run", {
      repo: "octo/app",
      name: "Design drift",
      back: path,
    });
    expect(second.headers.get("location")).toBe(`${path}?notice=audit-already-queued`);
    expect((await current().get(second.headers.get("location") ?? "")).html).toContain(
      "Already queued",
    );

    await audits.tick();
    expect(hermes).toHaveBeenCalledTimes(1);
    expect(audits.status("octo/app").get("Design drift")?.nextRunAt).toBe(
      "2026-12-07T03:00:00.000Z",
    );
    expect((await current().get(path)).html).toContain('<button type="submit">Run now</button>');
  });

  it("offers Run now in each audit's row on the project page, and queues nothing for an audit not deployed", async () => {
    const { audits } = await withScheduler();
    saveAudits([audit({ enabled: true }), audit({ name: "Test cleanup" })]);
    expect(audits.request("octo/app", "Test cleanup")).toBe("queued");

    const { html } = await current().get("/projects/octo/app");
    const row = (name: string): string => {
      const start = html.indexOf(`>${name}</a>`);
      return html.slice(start, html.indexOf("</li>", start));
    };
    expect(row("Design drift")).toContain(
      '<button type="submit" form="run-audit-0">Run now</button>',
    );
    expect(row("Test cleanup")).toContain(
      '<button type="submit" form="run-audit-1" disabled title="A run of this audit waits for its turn.">Queued</button>',
    );
    // The project page is one form, so each Run now button names a form of its own outside it.
    expect(html).toContain(
      '<form id="run-audit-0" method="post" action="/projects/audits/run" hidden><input type="hidden" name="repo" value="octo/app"><input type="hidden" name="name" value="Design drift"><input type="hidden" name="back" value="/projects/octo/app"></form>',
    );
    expect(html.indexOf('<form id="run-audit-0"')).toBeGreaterThan(
      html.indexOf('action="/projects/save"'),
    );
    expect(html.slice(html.indexOf('action="/projects/save"')).indexOf("</form>")).toBeLessThan(
      html.slice(html.indexOf('action="/projects/save"')).indexOf('<form id="run-audit-0"'),
    );

    const missing = await current().post("/projects/audits/run", {
      repo: "octo/app",
      name: "Draft only",
      back: "/projects/octo/app",
    });
    expect(missing.headers.get("location")).toBe("/projects/octo/app?notice=audit-unknown");
  });

  it("says a run is in progress, and adds nothing, while the audit runs", async () => {
    const statuses = new Map<string, AuditStatus>([
      ["Design drift", { running: true, queued: false }],
    ]);
    const request = vi.fn(() => "running" as const);
    dashboard = await startDashboard({
      audits: { status: () => statuses, recent: () => [], request },
    });
    saveAudits([audit({ enabled: true })]);
    const path = "/projects/octo/app/audits/Design%20drift";
    expect((await current().get(path)).html).toContain(
      '<button type="submit" disabled title="A run of this audit is in progress.">Running</button>',
    );
    const pressed = await current().post("/projects/audits/run", {
      repo: "octo/app",
      name: "Design drift",
      back: path,
    });
    expect(pressed.headers.get("location")).toBe(`${path}?notice=audit-running`);
    expect(request).toHaveBeenCalledWith("octo/app", "Design drift");
  });
});

describe("An audit added on the dashboard", () => {
  it("runs, and its finding waits on Triage labeled with the audit's name", async () => {
    // The audits need the dashboard's database, so the pages reach them once they exist.
    const started: { audits?: Audits } = {};
    dashboard = await startDashboard({
      deploy: markDeployed,
      audits: {
        status: (repo) => started.audits?.status(repo) ?? new Map(),
        recent: (repo, name) => started.audits?.recent(repo, name) ?? [],
        request: () => "unknown",
      },
    });
    const live = current();
    await postAudit(live, "/projects/octo/app/new-audit", { enabled: "on", deploy: "on" });
    await live.deploysSettled();

    const clock = { now: new Date("2026-12-06T12:00:00Z") };
    const runs = new AuditRuns({ db: live.h.db, now: () => clock.now });
    const body =
      "## Problem\n\nTwo modules build the branch name.\n\n## Evidence\n\n`src/a.ts` and `src/b.ts` each build it.\n\n## Acceptance criteria\n\n1. One module builds it.";
    const hermes = vi.fn<HermesRun>(async () => {
      await runs.file({ title: "Branch name built twice", body }, live.h.intake);
      runs.summarize("Read src/. Filed the branch name built twice.");
      return "";
    });
    const audits = new Audits({
      db: live.h.db,
      runs,
      intake: live.h.intake,
      config: () => live.store.settings.deployed()?.document,
      projects: new FactoryProjects(() => live.store.settings.deployed()?.document.projects),
      hermes: () => hermes,
      timeZone: () => "UTC",
      now: () => clock.now,
    });
    started.audits = audits;
    await audits.tick();
    clock.now = new Date("2026-12-07T03:00:00Z");
    await audits.tick();
    expect(hermes).toHaveBeenCalledTimes(1);

    const finding = live.h.intake
      .issues(["awaiting-owner"])
      .find((issue) => issue.title === "Branch name built twice");
    expect(finding).toMatchObject({ filedBy: "auditor", audit: "Design drift", taskId: null });
    const { html } = await live.get(`/triage?issue=octo/app%23${String(finding?.number)}`);
    expect(html).toContain("<span>Design drift audit</span>");
    expect(html).toContain("<span>found by the Design drift audit</span>");
    const page = await live.get("/projects/octo/app/audits/Design%20drift");
    expect(page.html).toContain("Read src/. Filed the branch name built twice.");
  });
});

describe("Preset picker layout", () => {
  /** The rule for the preset grid in the media block that opens with at, or outside any block when at is empty. */
  const columns = (at: string): string | undefined => {
    const block = at === "" ? STYLESHEET : STYLESHEET.slice(STYLESHEET.indexOf(at));
    const end = at === "" ? block.length : block.indexOf("\n}");
    return /\.presets \{[^}]*grid-template-columns: ([^;]*);/.exec(block.slice(0, end))?.[1];
  };

  it("puts the presets in three columns, two below 1100px, and one on a phone", () => {
    expect(columns("")).toBe("repeat(3, minmax(0, 1fr))");
    expect(columns("@media (max-width: 1100px)")).toBe("repeat(2, minmax(0, 1fr))");
    expect(columns("@media (max-width: 600px)")).toBe("minmax(0, 1fr)");
  });
});
