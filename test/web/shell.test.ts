import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { THEME_COOKIE } from "../../src/web/theme.js";
import { sampleConfig } from "../config/fixtures.js";
import {
  escalatedTask,
  externalIssue,
  linked,
  NOW,
  readyWorker,
  setUp,
  signInWorker,
  startDashboard,
  type Dashboard,
} from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** Deploys a config with a second project, so the picker has a choice to make. */
function addProject(running: Dashboard, repo: string): void {
  const document = sampleConfig();
  document.projects[repo] = { policy: { preset: "standard", overrides: {} } };
  const version = running.store.createVersion({
    document,
    author: "t",
    message: "second",
    parentId: running.store.list()[0]?.id ?? 1,
  });
  running.store.approve(version.id);
  running.store.markDeployed(version.id);
}

function withProject(running: Dashboard, repo: string): { cookie: string } {
  return { cookie: `${running.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` };
}

async function page(running: Dashboard, path: string, repo?: string): Promise<string> {
  const response = await fetch(`${running.base}${path}`, {
    headers: repo === undefined ? { cookie: running.cookie } : withProject(running, repo),
  });
  return response.text();
}

/** The project the head's picker shows as chosen for a request with these cookies, or undefined for all projects. */
async function picked(running: Dashboard, cookies: string): Promise<string | undefined> {
  const response = await fetch(`${running.base}/activity`, {
    headers: { cookie: `${running.cookie}; ${cookies}` },
  });
  const form = /<form class="scope".*?<\/form>/s.exec(await response.text())?.[0] ?? "";
  return /<option value="([^"]+)" selected>/.exec(form)?.[1];
}

/** The badge on the sidebar link to `href`, or undefined when it has none. */
function badge(html: string, href: string): number | undefined {
  const link = new RegExp(`<a href="${href}"[^>]*><span class="lbl">[^<]*</span>(.*?)</a>`).exec(
    html,
  );
  const count = /<span class="count">(\d+)</.exec(link?.[1] ?? "");
  return count === null ? undefined : Number(count[1]);
}

/** Adds a draft proposal on top of the deployed version. */
function propose(running: Dashboard, message: string): void {
  running.store.createVersion({
    document: sampleConfig(),
    author: "improver",
    message,
    parentId: running.store.list()[0]?.id ?? 1,
  });
}

describe("the page shell", () => {
  it("counts each thing once, so Home is Work plus Settings plus Machines", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      workers: [readyWorker(), { ...signInWorker(), environmentId: "w2", label: "worker two" }],
    });
    const { h } = dashboard;
    const task = escalatedTask(h);
    await externalIssue(h);
    h.tasks.notify("Reverted PR #9 in octo/app", task);
    propose(dashboard, "Tighten the brief");
    propose(dashboard, "Shorter reviews");

    const html = await page(dashboard, "/activity");

    // A task for Work, two proposals for Settings, a worker's step for Machines; the notice counts nowhere.
    expect(badge(html, "/work")).toBe(1);
    expect(badge(html, "/settings")).toBe(2);
    expect(badge(html, "/machines")).toBe(1);
    expect(badge(html, "/")).toBe(4);
    // The outside issue is Triage's alone.
    expect(badge(html, "/triage")).toBe(1);
    expect(badge(html, "/activity")).toBeUndefined();
  });

  it("counts a machine T3 says needs the owner on Home's heading and in the badges alike", async () => {
    const reachable = linked(1).environments[0];
    if (reachable === undefined) throw new Error("no linked machine");
    const offline = {
      ...reachable,
      environmentId: "w2",
      label: "worker two",
      reachable: false,
      status: "unreachable",
      expiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
    } as const;
    dashboard = await startDashboard({
      ...setUp(),
      workers: [readyWorker(), { ...readyWorker(), environmentId: "w2", label: "worker two" }],
      environments: {
        environments: () =>
          Promise.resolve({ localEnvironmentId: "local", environments: [reachable, offline] }),
      },
    });

    const home = await page(dashboard, "/");

    // worker one's link expires in a day and worker two is unreachable: two machines, each once.
    expect(home).toMatch(/<h2>Needs you<span class="n you">2<\/span>/);
    expect(badge(home, "/")).toBe(2);
    expect(badge(home, "/machines")).toBe(2);
    expect(badge(await page(dashboard, "/activity"), "/machines")).toBe(2);
  });

  it("lists the eight pages in two groups", async () => {
    dashboard = await startDashboard(setUp());

    const html = await page(dashboard, "/activity");

    const links = [...html.matchAll(/<a href="([^"]+)"[^>]*><span class="lbl">([^<]+)<\/span>/g)];
    expect(links.map((link) => `${link[1] ?? ""} ${link[2] ?? ""}`)).toEqual([
      "/ Home",
      "/triage Triage",
      "/work Work",
      "/activity Activity",
      "/analytics Analytics",
      "/projects Projects",
      "/machines Machines",
      "/settings Settings",
    ]);
  });

  it("hides the badges, the holds, and the picker until setup is done", async () => {
    dashboard = await startDashboard({ workers: [signInWorker()] });
    escalatedTask(dashboard.h);
    propose(dashboard, "Tighten the brief");

    const html = await page(dashboard, "/");

    expect(html).not.toContain('class="count"');
    expect(html).not.toContain('<form class="scope"');
    expect(html).not.toContain("need you</a>");
  });

  it("follows the chosen project in Work's and Triage's badges, but not in Settings' or Machines'", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      workers: [readyWorker(), { ...signInWorker(), environmentId: "w2", label: "worker two" }],
    });
    addProject(dashboard, "octo/site");
    escalatedTask(dashboard.h);
    await externalIssue(dashboard.h);
    propose(dashboard, "Tighten the brief");

    const html = await page(dashboard, "/activity", "octo/site");

    expect(badge(html, "/work")).toBeUndefined();
    expect(badge(html, "/triage")).toBeUndefined();
    expect(badge(html, "/settings")).toBe(1);
    expect(badge(html, "/machines")).toBe(1);
    expect(badge(html, "/")).toBe(2);
  });

  it("shows the sidebar's logo, groups, and badges with no notice about the chosen project", async () => {
    dashboard = await startDashboard(setUp());
    addProject(dashboard, "octo/site");
    propose(dashboard, "Tighten the brief");

    const scoped = await page(dashboard, "/machines", "octo/site");
    const side = /<aside class="side".*?<\/aside>/s.exec(scoped)?.[0] ?? "";

    expect(side).toContain('class="side-head"');
    expect(side).toContain("Factory");
    expect(side).toContain('<a href="/triage"');
    expect(badge(scoped, "/")).toBe(1);
    expect(badge(scoped, "/settings")).toBe(1);
    expect(side).not.toContain("octo/site");
    expect(side).not.toContain(">clear</button>");
  });

  it("recounts Home when the picker changes, on the page it returns to", async () => {
    dashboard = await startDashboard(setUp());
    addProject(dashboard, "octo/site");
    escalatedTask(dashboard.h);
    const running = dashboard;

    async function pick(project: string): Promise<string> {
      const response = await running.post("/project-filter", { project, back: "/activity" });
      const set = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const next = await fetch(`${running.base}${response.headers.get("location") ?? ""}`, {
        headers: { cookie: `${running.cookie}; ${set}` },
      });
      return next.text();
    }

    expect(badge(await pick("octo/site"), "/")).toBeUndefined();
    expect(badge(await pick("octo/app"), "/")).toBe(1);
    expect(badge(await pick(""), "/")).toBe(1);
  });

  it("offers the factory's projects in the page head's picker, returning to the page it is on", async () => {
    dashboard = await startDashboard(setUp());
    addProject(dashboard, "octo/site");

    const html = await page(dashboard, "/work?tab=finished&notice=paused");

    const head = /<div class="head scoped">.*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(head).toContain('<h1 id="page-title">Work</h1>');
    expect(head).toContain('<input type="hidden" name="back" value="/work?tab=finished">');
    expect(head).toContain('<option value="">All projects</option>');
    expect(head).toContain('<option value="octo/app">app</option>');
    expect(head).toContain('<option value="octo/site">site</option>');
    expect(head).not.toContain("selected");
  });

  it.each(["/", "/triage", "/work", "/activity", "/analytics"])(
    "gives %s, a page the project filters, the picker beside its title",
    async (path) => {
      dashboard = await startDashboard(setUp());

      const html = await page(dashboard, path);

      expect(html).toContain('<form class="scope"');
      expect(html).toContain('popovertarget="pause-dialog"');
    },
  );

  it.each(["/projects", "/machines", "/settings", "/settings/versions"])(
    "gives %s no picker, since the project does not filter it",
    async (path) => {
      dashboard = await startDashboard(setUp());

      const html = await page(dashboard, path);

      expect(html).not.toContain('<form class="scope"');
      expect(html).toContain('popovertarget="pause-dialog"');
    },
  );

  it("serves the script that applies a picked project at once", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/assets/project-filter.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toContain("data-submit-on-change");
  });

  it("pauses from the sidebar of any page and comes back to it", async () => {
    dashboard = await startDashboard();

    const before = await page(dashboard, "/activity");
    expect(before).toContain('<button type="button" popovertarget="pause-dialog">Pause</button>');
    expect(before).toMatch(
      /<form method="post" action="\/factory\/pause"><input type="hidden" name="back" value="\/activity">/,
    );
    const paused = await dashboard.post("/factory/pause", { back: "/activity" });
    expect(paused.headers.get("location")).toBe("/activity?notice=paused");

    const after = await page(dashboard, "/activity");
    expect(after).toContain("Paused</span>");
    expect(after).toContain('action="/factory/resume"');
    expect(after).not.toContain("pause-dialog");
  });

  it("turns the pause control off when the store cannot be read", async () => {
    dashboard = await startDashboard(setUp());
    dashboard.h.db.close();

    const html = await page(dashboard, "/activity");

    expect(html).toContain('<button type="button" disabled>Pause</button>');
    expect(html).not.toContain('class="scope"');
  });

  it("wraps a page that does not exist in the same shell", async () => {
    dashboard = await startDashboard();

    const { status, html } = await dashboard.get("/no-such-page");

    expect(status).toBe(404);
    expect(html).toContain('<aside class="side"');
    expect(html).toContain('popovertarget="pause-dialog"');
    expect(html).not.toContain("Use the tabs above");
  });

  it("names each account a usage reserve holds in the sidebar footer, linked to Accounts", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      usage: {
        usage: () => [],
        instances: () => [],
        reserves: () => undefined,
        holds: () => [
          {
            subject: "Claude account work",
            why: "",
            provider: "claude",
            worker: undefined,
            window: "weekly",
            usedPercent: 85,
            reserve: 20,
            source: "account",
            resetsAt: "2026-11-28T00:00:00.000Z",
          },
        ],
      },
    });

    const html = await page(dashboard, "/activity");

    expect(html).toMatch(
      /<a href="\/machines#accounts" class="t-you">Claude account work held until <time datetime="2026-11-28T00:00:00.000Z" data-local [^>]*>Nov 28 00:00 UTC<\/time><\/a>/,
    );
  });

  it("shows the update as one sidebar line, and no notice on top of the page", async () => {
    dashboard = await startDashboard({
      ...setUp(),
      version: () => ({ commit: "a70ad08aaaa", behind: 4, command: "hephaestus update" }),
      updater: {
        start: () => undefined,
        status: () => ({ running: false }),
      },
    });

    const html = await page(dashboard, "/activity");

    expect(html).toContain(
      '<a href="/update" aria-label="Version a70ad08, check for updates">a70ad08</a>',
    );
    expect(html).toContain('<a href="/update" class="t-you">4 behind</a>');
    expect(html).not.toContain("update-notice");
    expect(html).not.toContain("Update available");
  });

  it("offers Auto, Light, and Dark as one row of buttons", async () => {
    dashboard = await startDashboard();

    const html = await page(dashboard, "/activity");

    const form = /<form class="theme-pick".*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(form).toContain('action="/theme"');
    expect(form).toContain(
      '<button type="submit" name="theme" value="system" aria-pressed="true">Auto</button>',
    );
    expect(form).toContain(
      '<button type="submit" name="theme" value="dark" aria-pressed="false">Dark</button>',
    );
  });
});

describe("moved pages", () => {
  it.each([
    ["/config", "/settings"],
    ["/config/models/planning?x=1", "/settings/models/planning?x=1"],
    ["/chat", "/settings/chat"],
    ["/chat/connect/discord", "/settings/chat/connect/discord"],
    ["/workers?open=w1", "/machines?open=w1"],
  ])("sends %s to %s", async (from, to) => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}${from}`, {
      headers: { cookie: dashboard.cookie },
      redirect: "manual",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(to);
  });
});

describe("the project filter", () => {
  it("remembers the chosen project in a cookie and returns to the page", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/project-filter", {
      project: "octo/app",
      back: "/work?tab=finished",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/work?tab=finished");
    expect(response.headers.get("set-cookie")).toBe(
      `${PROJECT_COOKIE}=octo%2Fapp; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
    );
  });

  it("clears the cookie for all projects", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/project-filter", { project: "", back: "/activity" });

    expect(response.headers.get("location")).toBe("/activity");
    expect(response.headers.get("set-cookie")).toBe(
      `${PROJECT_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    );
  });

  it("clears the cookie for a repo that is not a factory project", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/project-filter", { project: "evil/repo", back: "/" });

    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it.each(["https://evil.example/", "//evil.example", "/\\evil.example", "work"])(
    "returns to Home instead of %s",
    async (back) => {
      dashboard = await startDashboard();

      const response = await dashboard.post("/project-filter", { project: "octo/app", back });

      expect(response.headers.get("location")).toBe("/");
    },
  );

  it("returns to Home when the form names no page", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/project-filter", { project: "octo/app" });

    expect(response.headers.get("location")).toBe("/");
  });

  it("refuses a request from another origin", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/project-filter`, {
      method: "POST",
      headers: {
        cookie: dashboard.cookie,
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "project=octo%2Fapp",
      redirect: "manual",
    });

    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("needs a session", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/project-filter`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "project=octo%2Fapp",
      redirect: "manual",
    });

    expect(response.headers.get("location")).toBe("/login");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("reads the selection back from the cookie", async () => {
    dashboard = await startDashboard(setUp());

    expect(await picked(dashboard, `a=b; ${PROJECT_COOKIE}=octo%2Fapp; c=d`)).toBe("octo/app");
    expect(await picked(dashboard, "a=b")).toBeUndefined();
    expect(await picked(dashboard, `${PROJECT_COOKIE}=`)).toBeUndefined();
  });

  it("ignores a cookie naming a repo that is no longer a factory project", async () => {
    dashboard = await startDashboard(setUp());
    addProject(dashboard, "octo/site");
    const cookie = `${PROJECT_COOKIE}=octo%2Fsite`;
    expect(await picked(dashboard, cookie)).toBe("octo/site");

    const without = dashboard.store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "remove site",
      parentId: dashboard.store.list()[0]?.id ?? 1,
    });
    dashboard.store.approve(without.id);
    dashboard.store.markDeployed(without.id);

    expect(await picked(dashboard, cookie)).toBeUndefined();
  });

  it("ignores a cookie that does not decode", async () => {
    dashboard = await startDashboard(setUp());

    expect(await picked(dashboard, `${PROJECT_COOKIE}=%E0%A4%A`)).toBeUndefined();
  });
});

describe("the theme picker", () => {
  it.each(["light", "dark"])(
    "remembers %s in a cookie for a year and returns to the page",
    async (theme) => {
      dashboard = await startDashboard();

      const response = await dashboard.post("/theme", { theme, back: "/work?tab=finished" });

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/work?tab=finished");
      expect(response.headers.get("set-cookie")).toBe(
        `${THEME_COOKIE}=${theme}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      );
    },
  );

  it.each(["system", "", "blue"])("clears the cookie for %s", async (theme) => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/theme", { theme, back: "/activity" });

    expect(response.headers.get("location")).toBe("/activity");
    expect(response.headers.get("set-cookie")).toBe(
      `${THEME_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    );
  });

  it("returns to Home instead of another site", async () => {
    dashboard = await startDashboard();

    const response = await dashboard.post("/theme", { theme: "dark", back: "//evil.example" });

    expect(response.headers.get("location")).toBe("/");
  });

  it("renders every page in the theme the cookie names, and System for anything else", async () => {
    dashboard = await startDashboard();
    const running = dashboard;

    async function root(path: string, value?: string): Promise<string> {
      const response = await fetch(`${running.base}${path}`, {
        headers: {
          cookie:
            value === undefined ? running.cookie : `${running.cookie}; ${THEME_COOKIE}=${value}`,
        },
      });
      return /<html[^>]*>/.exec(await response.text())?.[0] ?? "";
    }

    for (const path of ["/", "/work", "/analytics", "/settings"]) {
      expect(await root(path, "dark")).toBe('<html lang="en" data-theme="dark">');
      expect(await root(path, "light")).toBe('<html lang="en" data-theme="light">');
      expect(await root(path)).toBe('<html lang="en">');
      expect(await root(path, "nope")).toBe('<html lang="en">');
    }
  });

  it("renders the sign-in page in the chosen theme", async () => {
    dashboard = await startDashboard();

    const response = await fetch(`${dashboard.base}/login`, {
      headers: { cookie: `${THEME_COOKIE}=dark` },
    });

    expect(await response.text()).toContain('<html lang="en" data-theme="dark">');
  });
});
