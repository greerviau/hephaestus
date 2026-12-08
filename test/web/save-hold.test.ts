import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { openStore } from "../../src/store.js";
import { BackgroundDeploys } from "../../src/web/deploys.js";
import { shownVersion } from "../../src/web/config-page.js";
import { saveHold } from "../../src/web/versions.js";
import { sampleConfig } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";
import { postProject } from "./project-form.js";

const HOLD = "Version 2 is deploying. Saving opens again once the deploy ends.";

const FACTORY_FIELDS = {
  parentId: "1",
  "limits.tasksPerWorker": "2",
  "limits.threadsPerWorker": "2",
  "limits.threads": "4",
  "limits.startsPerDay": "40",
  "limits.reserveFiveHourPercent": "40",
  "limits.reserveWeeklyPercent": "25",
  triageAlertMinutes: "30",
  suggestions: "1",
};

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** A dashboard whose deploys wait until the test lets them end, the way they succeed or fail. */
async function held(): Promise<{
  dashboard: Dashboard;
  succeed: () => Promise<void>;
  fail: () => Promise<void>;
}> {
  let end: (ok: boolean) => void = () => undefined;
  const ending = new Promise<boolean>((done) => {
    end = done;
  });
  const started = await startDashboard({
    configRepo: "octo/hephaestus-config",
    deploy: async (id) => {
      if (!(await ending)) throw new Error("A worker refused the deploy.");
      started.store.markDeployed(id);
      return {};
    },
  });
  dashboard = started;
  return {
    dashboard: started,
    succeed: async () => {
      end(true);
      await started.deploysSettled();
    },
    fail: async () => {
      end(false);
      await started.deploysSettled();
    },
  };
}

/** The save bar's HTML: the submit button and what follows it in its row. */
function saveBarOf(html: string): string {
  return /<div class="savebar[^"]*">.*?<\/div>/.exec(html)?.[0] ?? "";
}

describe("the save hold", () => {
  it("is off with nothing deploying, and names the newest version on its way out", async () => {
    const store = new ConfigStore(openStore(":memory:"));
    const first = store.createVersion({ document: sampleConfig(), author: "owner", message: "" });
    store.approve(first.id);
    store.markDeployed(first.id);
    const second = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      open = done;
    });
    const deploys = new BackgroundDeploys(() => gate.then(() => ({})));

    expect(saveHold(deploys)).toBeUndefined();
    expect(saveHold(undefined)).toBeUndefined();
    expect(shownVersion({ store, deploys })?.id).toBe(first.id);

    deploys.start(first.id);
    deploys.start(second.id);

    expect(saveHold(deploys)).toBe(HOLD);
    expect(shownVersion({ store, deploys })?.id).toBe(second.id);
    open();
    await deploys.settled();
    expect(saveHold(deploys)).toBeUndefined();
  });
});

/**
 * Saves the coding threads' instructions as version 2 with Deploy now, a versioned change, so its
 * deploy holds every other versioned save until it ends.
 */
async function deployThreads(dashboard: Dashboard): Promise<void> {
  const saved = await dashboard.post("/settings/agents/threads", {
    parentId: "1",
    text: "Keep commits small.",
    deploy: "on",
  });
  expect(saved.headers.get("location")).toBe("/settings/agents/threads?saved=2");
}

describe("a settings page while its save deploys", () => {
  it("shows the saved values at once and keeps Save off, with the reason, until the deploy ends", async () => {
    const { dashboard, succeed } = await held();

    await deployThreads(dashboard);

    const during = (await dashboard.get("/settings/agents/threads?saved=2")).html;
    expect(during).toContain(">\nKeep commits small.</textarea>");
    expect(during).toContain('<input type="hidden" name="parentId" value="2">');
    expect(during).toContain("Version 2 is saved and deploying.");
    const bar = saveBarOf(during);
    expect(bar).toContain(
      `<button type="submit" class="primary" disabled title="${HOLD}">Save as v3 on v2</button>`,
    );
    expect(bar).toContain(`<span class="grow" data-unsaved role="status">${HOLD}</span>`);
    expect(bar).not.toContain("data-unchanged");

    // A reload asks the host again, so it shows the same.
    expect(saveBarOf((await dashboard.get("/settings/agents/threads")).html)).toContain(
      `disabled title="${HOLD}"`,
    );

    await succeed();
    const after = (await dashboard.get("/settings/agents/threads?saved=2")).html;
    expect(after).toContain(">\nKeep commits small.</textarea>");
    expect(after).toContain("Version 2 is saved and deployed.");
    expect(after).not.toContain("Version 2 is saved and deploying.");
    const open = saveBarOf(after);
    expect(open).toContain('<button type="submit" class="primary" data-unchanged=');
    expect(open).not.toContain("disabled");
    expect(open).toContain("Save as v3 on v2</button>");
  });

  it("refuses a version save posted while the deploy runs, keeps what was typed, and creates no version", async () => {
    const { dashboard, succeed } = await held();
    await deployThreads(dashboard);
    const before = dashboard.store.count();

    const refused = await dashboard.post("/settings/agents/threads", {
      parentId: "2",
      text: "Write tests first.",
      deploy: "on",
    });
    const html = await refused.text();

    expect(refused.status).toBe(400);
    expect(html).toContain(HOLD);
    expect(html).toContain(">\nWrite tests first.</textarea>");
    expect(dashboard.store.count()).toBe(before);
    await succeed();
  });

  it("turns Save back on after a failed deploy, and shows the version the host still runs", async () => {
    const { dashboard, fail } = await held();
    await deployThreads(dashboard);

    await fail();
    const html = (await dashboard.get("/settings/agents/threads?saved=2")).html;

    expect(html).toContain("Version 2 is saved, but its deploy failed.");
    expect(html).not.toContain("Keep commits small.");
    expect(html).toContain('<input type="hidden" name="parentId" value="1">');
    expect(saveBarOf(html)).not.toContain("disabled");
  });

  it("saves the Factory tab's settings at once while a version deploys, and keeps its Save on", async () => {
    const { dashboard, succeed } = await held();
    await deployThreads(dashboard);
    const before = dashboard.store.count();

    const bar = saveBarOf((await dashboard.get("/settings")).html);
    expect(bar).not.toContain("disabled");
    expect(bar).not.toContain(HOLD);
    const saved = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: "2",
      "limits.threads": "6",
      deploy: "on",
    });

    expect(saved.headers.get("location")).toBe("/settings?applied=1");
    expect(dashboard.store.count()).toBe(before);
    expect(dashboard.store.settings.current()?.document.factory.limits.threads).toBe(6);
    const html = (await dashboard.get("/settings?applied=1")).html;
    expect(html).toContain('name="limits.threads" min="0" step="1" value="6"');
    expect(html).toContain("Saved and applied at once, with no version to deploy");
    await succeed();
    expect(dashboard.store.settings.deployed()?.document.factory.limits.threads).toBe(6);
  });

  it("refuses a Factory tab schedule change posted while a deploy runs, and saves none of the form", async () => {
    const { dashboard, succeed } = await held();
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "0 3 * * *", prompt: "Improve." }];
    const scheduled = dashboard.store.createVersion({
      document: config,
      author: "owner",
      message: "",
      parentId: 1,
    });
    dashboard.store.approve(scheduled.id);
    dashboard.store.markDeployed(scheduled.id);
    const deployed = await dashboard.post("/settings/agents/threads", {
      parentId: String(scheduled.id),
      text: "Keep commits small.",
      deploy: "on",
    });
    const deploying = Number(/saved=(\d+)/.exec(deployed.headers.get("location") ?? "")?.[1]);
    const before = dashboard.store.count();

    const refused = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(deploying),
      "limits.threads": "6",
      "cron.improver.nightly.on": "1",
      "cron.improver.nightly.time": "04:15",
      "cron.improver.nightly.custom": "",
      deploy: "on",
    });
    const html = await refused.text();

    expect(refused.status).toBe(400);
    expect(html).toContain(
      `Version ${String(deploying)} is deploying. Saving opens again once the deploy ends.`,
    );
    expect(html).toContain('name="cron.improver.nightly.time" value="04:15"');
    expect(dashboard.store.count()).toBe(before);
    expect(dashboard.store.settings.current()?.document.factory.limits.threads).toBe(4);
    await succeed();
  });

  it("holds the save on every page that saves and deploys a version, and not on pages that save settings", async () => {
    const { dashboard, succeed } = await held();
    await deployThreads(dashboard);

    for (const path of ["/settings/agents/threads", "/settings/agents/lead"]) {
      const html = (await dashboard.get(path)).html;
      expect(html, path).toContain(
        `<button type="submit" class="primary" disabled title="${HOLD}">Save as v3 on v2</button>`,
      );
    }
    for (const path of ["/settings", "/settings/models", "/projects/octo/app"]) {
      const bar = saveBarOf((await dashboard.get(path)).html);
      expect(bar, path).toContain(">Save</button>");
      expect(bar, path).not.toContain("disabled");
      expect(bar, path).not.toContain(HOLD);
    }
    await succeed();
    for (const path of ["/settings/agents/threads", "/settings/agents/lead"]) {
      expect((await dashboard.get(path)).html, path).not.toContain(HOLD);
    }
  });

  it("holds every dialog that saves a version, and lets them go once the deploy ends", async () => {
    const { dashboard, succeed } = await held();
    await deployThreads(dashboard);
    const dialogs = [
      ["/settings/agents", "new-skill", "primary", "Create skill"],
      ["/settings/skills/triage", "rename-skill", "primary", "Rename skill"],
      ["/settings/skills/triage", "delete-skill", "danger solid", "Delete skill"],
    ] as const;
    // Adding or removing a project saves a setting, which a deploy never holds.
    const settings = [
      ["/projects", "add-project", "primary", "Add project"],
      ["/projects", "remove-0", "danger solid", "Remove project"],
      ["/projects/octo/app", "remove-project", "danger solid", "Remove project"],
    ] as const;
    const footOf = (html: string, id: string): string =>
      new RegExp(`<div class="dlg" id="${id}".*?<div class="dlg-foot">(.*?)</div></form>`).exec(
        html,
      )?.[1] ?? "";

    for (const [path, id, kind, label] of dialogs) {
      const foot = footOf((await dashboard.get(path)).html, id);
      expect(foot, id).toContain(`<span class="hint" role="status">${HOLD}</span>`);
      expect(foot, id).toContain(
        `<button type="submit" class="${kind}" disabled title="${HOLD}">${label}</button>`,
      );
    }
    for (const [path, id, kind, label] of settings) {
      const foot = footOf((await dashboard.get(path)).html, id);
      expect(foot, id).not.toContain(HOLD);
      expect(foot, id).toContain(`<button type="submit" class="${kind}">${label}</button>`);
    }
    // Add file only opens the editor on a new path, so it saves nothing and stays on.
    expect(footOf((await dashboard.get("/settings/skills/triage")).html, "add-file")).not.toContain(
      "disabled",
    );

    await succeed();
    for (const [path, id, kind, label] of dialogs) {
      expect(footOf((await dashboard.get(path)).html, id), id).toContain(
        `<button type="submit" class="${kind}">${label}</button>`,
      );
    }
  });

  it("refuses a project's skills posted while a deploy runs, but saves its T3 title at once", async () => {
    const { dashboard, succeed } = await held();
    await deployThreads(dashboard);
    const before = dashboard.store.count();

    const refused = await postProject(dashboard, { skills: ["triage"], deploy: "on" });

    expect(await refused.text()).toContain(HOLD);
    expect(dashboard.store.count()).toBe(before);

    const titled = await postProject(dashboard, { t3Title: "App", deploy: "on" });

    expect(titled.headers.get("location")).toBe("/projects?change=title&applied=1");
    expect(dashboard.store.count()).toBe(before);
    expect(dashboard.store.settings.current()?.document.projects["octo/app"]?.t3Title).toBe("App");
    await succeed();
  });
});

describe("a settings save after removing a project that loads skills", () => {
  /** Deploys a version whose octo/app loads a skill, then removes the project, which keeps the skill in that version. */
  async function removeSkilledProject(dashboard: Dashboard): Promise<number> {
    const config = sampleConfig();
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    const version = dashboard.store.createVersion({
      document: config,
      author: "owner",
      message: "",
      parentId: 1,
    });
    dashboard.store.approve(version.id);
    dashboard.store.markDeployed(version.id);
    dashboard.store.settings.saveFrom({ config, author: "dashboard" });
    const removed = await dashboard.post("/projects/remove", {
      repo: "octo/app",
      parentId: String(version.id),
    });
    expect(removed.headers.get("location")).toBe("/projects?change=removed&applied=1");
    expect(dashboard.store.get(version.id).document.projects["octo/app"]?.skills).toEqual([
      "triage",
    ]);
    return version.id;
  }

  it("applies a limits change at once and saves no draft", async () => {
    const { dashboard } = await held();
    const id = await removeSkilledProject(dashboard);
    const before = dashboard.store.count();

    const saved = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(id),
      "limits.threads": "6",
      deploy: "on",
    });

    expect(saved.headers.get("location")).toBe("/settings?applied=1");
    expect(dashboard.store.count()).toBe(before);
    expect(dashboard.store.settings.current()?.document.factory.limits.threads).toBe(6);
  });

  it("applies a limits change while a deploy runs, with no save hold", async () => {
    const { dashboard, succeed } = await held();
    const id = await removeSkilledProject(dashboard);
    const deployed = await dashboard.post("/settings/agents/threads", {
      parentId: String(id),
      text: "Keep commits small.",
      deploy: "on",
    });
    const deploying = Number(/saved=(\d+)/.exec(deployed.headers.get("location") ?? "")?.[1]);
    expect(deploying).toBe(id + 1);
    expect(dashboard.store.get(deploying).document.projects["octo/app"]?.skills).toEqual([
      "triage",
    ]);
    const before = dashboard.store.count();

    const saved = await dashboard.post("/settings/factory", {
      ...FACTORY_FIELDS,
      parentId: String(deploying),
      "limits.threads": "6",
      deploy: "on",
    });

    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/settings?applied=1");
    expect(dashboard.store.count()).toBe(before);
    expect(dashboard.store.settings.current()?.document.factory.limits.threads).toBe(6);
    await succeed();
  });
});

describe("the notice a save leads to, once its deploy ends", () => {
  it("says on Projects whether a project's version is deploying, deployed, or failed", async () => {
    for (const ending of ["succeed", "fail"] as const) {
      const run = await held();
      const saved = await postProject(run.dashboard, { skills: ["triage"], deploy: "on" });
      const location = saved.headers.get("location") ?? "";
      expect(location).toBe("/projects?change=skills&saved=2");

      const during = (await run.dashboard.get(location)).html;
      expect(during).toContain("Skills saved");
      // The live refresh fetches this address, so the notice follows the deploy to its end.
      expect(during).toContain('data-live-url="/projects?change=skills&amp;saved=2"');
      expect(during).toContain(
        "Version 2 is saved and deploying. Once it is deployed, the project&#39;s next factory threads load them.",
      );

      await run[ending]();
      const after = (await run.dashboard.get(location)).html;
      expect(after).not.toContain("is saved and deploying");
      if (ending === "succeed") {
        expect(after).toContain(
          "Version 2 is saved and deployed. The project&#39;s next factory threads load them.",
        );
      } else {
        expect(after).toContain("Version 2 is saved, but its deploy failed.");
      }
      await run.dashboard.close();
      dashboard = undefined;
    }
  });

  it("sends the page of a new skill whose deploy failed to the Agents tab, which says so", async () => {
    const { dashboard, fail } = await held();
    const created = await dashboard.post("/settings/skills", {
      parentId: "1",
      name: "fresh",
      description: "A new skill.",
      deploy: "on",
    });
    const location = created.headers.get("location") ?? "";
    expect(location).toBe("/settings/skills/fresh?saved=2");
    expect((await dashboard.get(location)).status).toBe(200);

    await fail();
    const page = await fetch(`${dashboard.base}${location}`, {
      headers: { cookie: dashboard.cookie },
      redirect: "manual",
    });

    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/settings/agents?saved=2");
    expect((await dashboard.get("/settings/agents?saved=2")).html).toContain(
      "Version 2 is saved, but its deploy failed.",
    );
    // Without a save to report, a missing skill is still not found.
    expect((await dashboard.get("/settings/skills/fresh")).status).toBe(404);
  });
});
