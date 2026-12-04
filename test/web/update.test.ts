import { afterEach, describe, expect, it } from "vitest";
import { setUp, startDashboard, type Dashboard } from "./dashboard.js";
import { CheckRunningError, VersionCheck, type GitExec } from "../../src/version-check.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function fakeUpdater(state: {
  running: boolean;
  log?: string;
  exitCode?: number;
  refuse?: string;
}) {
  const started: number[] = [];
  return {
    started,
    updater: {
      start: () => {
        if (state.refuse !== undefined) throw new Error(state.refuse);
        started.push(1);
        state.running = true;
      },
      status: () => ({
        running: state.running,
        ...(state.log === undefined ? {} : { log: state.log }),
        ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
      }),
    },
  };
}

/** The facts line under the page title. */
function facts(html: string): string | undefined {
  return /<p class="sub"><span class="facts">.*?<\/p>/s.exec(html)?.[0];
}

/** The HTML of the page section with this heading. */
function sectionNamed(html: string, title: string): string | undefined {
  return new RegExp(
    `<section class="sec"><div class="sec-head"><h2>${title}</h2>[^]*?</section>`,
  ).exec(html)?.[0];
}

const version = () => ({
  commit: "abcdef1234567890",
  behind: 2,
  command: "node /srv/hephaestus/dist/cli.js update",
});

describe("Update", () => {
  it("links from the sidebar when origin/main is ahead, and starts an update from its page", async () => {
    const fake = fakeUpdater({ running: false });
    dashboard = await startDashboard({ ...setUp(), updater: fake.updater, version });

    const home = await dashboard.get("/");
    expect(home.html).toContain('<a href="/update" class="t-you">2 behind</a>');
    const page = await dashboard.get("/update");
    expect(page.status).toBe(200);
    // The button sits at the right of the page head, as on other pages with one main action.
    const head = /<div class="head">[^]*?(?:<\/div><\/div>|<p class="sub">)/.exec(page.html)?.[0];
    expect(head).toContain('action="/update"');
    expect(head).toContain("Update now");
    const versionSection = facts(page.html);
    expect(versionSection).toContain('<span class="k">running</span><code>abcdef1</code>');
    expect(versionSection).toContain('<span class="k">origin/main</span>2 new commits');
    expect(page.html).toContain("node /srv/hephaestus/dist/cli.js update");

    const response = await dashboard.post("/update");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/update");
    expect(fake.started).toHaveLength(1);
  });

  it("says when the service is up to date and disables Update now", async () => {
    const fake = fakeUpdater({ running: false });
    dashboard = await startDashboard({
      updater: fake.updater,
      version: () => ({ ...version(), behind: 0 }),
    });

    const page = await dashboard.get("/update");
    const head = /<div class="head">[^]*?(?:<\/div><\/div>|<p class="sub">)/.exec(page.html)?.[0];
    expect(head).toContain("Up to date at <code>abcdef1</code>");
    expect(head).toMatch(/<button type="submit" class="primary" disabled>Update now<\/button>/);
  });

  it("shows Update now enabled and no up-to-date mark when an update is available", async () => {
    dashboard = await startDashboard({ updater: fakeUpdater({ running: false }).updater, version });

    const page = await dashboard.get("/update");
    const head = /<div class="head">[^]*?(?:<\/div><\/div>|<p class="sub">)/.exec(page.html)?.[0];
    expect(head).not.toContain("Up to date");
    expect(head).toMatch(/<button type="submit" class="primary">Update now<\/button>/);
    expect(facts(page.html)).toContain('<span class="k">origin/main</span>2 new commits');
  });

  it("does not claim to be up to date when the last check failed", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => ({
        commit: "abcdef1234567890",
        command: "node /srv/hephaestus/dist/cli.js update",
      }),
    });

    const page = await dashboard.get("/update");
    expect(page.html).not.toContain("Up to date");
    expect(page.html).toMatch(/<button type="submit" class="primary">Update now<\/button>/);
  });

  it("names the branch it updates to under the title", async () => {
    dashboard = await startDashboard({ updater: fakeUpdater({ running: false }).updater, version });

    const page = await dashboard.get("/update");
    expect(facts(page.html)).toContain('<span class="k">origin/main</span>');
  });

  it("names the branch under the title even when the running version is unknown", async () => {
    dashboard = await startDashboard({ updater: fakeUpdater({ running: false }).updater });

    const page = await dashboard.get("/update");
    expect(facts(page.html)).toContain('<span class="k">origin/main</span>Unknown');
    expect(page.html).not.toContain('<span class="k">running</span>');
  });

  it("says in the sidebar of every page how far behind the service is, with no notice on top", async () => {
    const fake = fakeUpdater({ running: false });
    let calls = 0;
    const updater = {
      ...fake.updater,
      status: () => {
        calls += 1;
        return fake.updater.status();
      },
    };
    let behind = 0;
    let updating = false;
    dashboard = await startDashboard({
      ...setUp(),
      updater,
      version: () => ({ ...version(), behind }),
      updating: () => updating,
    });

    expect((await dashboard.get("/")).html).not.toContain("behind");

    behind = 2;
    for (const path of ["/", "/work", "/settings"]) {
      const page = await dashboard.get(path);
      expect(page.html, path).toContain('<a href="/update" class="t-you">2 behind</a>');
      expect(page.html, path).not.toContain("update-notice");
    }
    // Rendering the line reads the update lock, never systemd.
    expect(calls).toBe(0);
    expect((await dashboard.get("/update")).html).not.toContain("update-notice");

    // An update holds the lock whether the dashboard or a shell started it.
    updating = true;
    const running = await dashboard.get("/work");
    expect(running.html).toContain('<a href="/update" class="t-you">updating</a>');
  });

  it("shows a running update's log and reloads until it finishes, then shows the result", async () => {
    const state = { running: true, log: "Fast-forwarded <a> to <b>\n" } as {
      running: boolean;
      log?: string;
      exitCode?: number;
    };
    dashboard = await startDashboard({ updater: fakeUpdater(state).updater, version });

    const running = await dashboard.get("/update");
    expect(running.html).toContain('http-equiv="refresh"');
    expect(running.html).toContain("Fast-forwarded &lt;a&gt; to &lt;b&gt;");
    expect(running.html).not.toContain('action="/update"');
    expect(sectionNamed(running.html, "Last run")).toContain("Running");

    state.running = false;
    state.exitCode = 1;
    const failed = await dashboard.get("/update");
    expect(failed.html).not.toContain('http-equiv="refresh"');
    expect(failed.html).toMatch(/did not finish|failed/i);
  });

  it("marks a finished update in its log's heading, without a callout", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false, log: "Fast-forwarded a to b\n", exitCode: 0 }).updater,
      version: () => ({ ...version(), behind: 0 }),
    });

    const page = await dashboard.get("/update");
    expect(page.html).not.toContain('class="box');
    expect(facts(page.html)).toContain(
      '<span class="k">origin/main</span>Nothing newer at the last check',
    );
    const lastRun = sectionNamed(page.html, "Last run");
    expect(/<div class="sec-head">[^]*?<\/div>/.exec(lastRun ?? "")?.[0]).toContain(
      ">Finished</span>",
    );
    expect(lastRun).toContain("Fast-forwarded a to b");
  });

  it("says origin/main is unknown when the last fetch failed", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => ({
        commit: "abcdef1234567890",
        command: "node /srv/hephaestus/dist/cli.js update",
      }),
    });

    const page = await dashboard.get("/update");
    expect(facts(page.html)).toContain('<span class="k">origin/main</span>Unknown');
  });

  it("says when the last update stopped before it finished", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false, log: "Fast-forwarded a to b\nnpm ci\n" }).updater,
      version,
    });

    const page = await dashboard.get("/update");
    expect(page.html).toContain("The last update stopped before it finished");
    expect(page.html).toContain("node /srv/hephaestus/dist/cli.js update");
  });

  it("does not point at a command it cannot show when an update stopped partway", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false, log: "Fast-forwarded a to b\nnpm ci\n" }).updater,
    });

    const page = await dashboard.get("/update");
    expect(page.html).toContain("The last update stopped before it finished");
    expect(page.html).not.toContain("command below");
  });

  it("says why an update did not start", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false, refuse: "An update is already running." }).updater,
      version,
    });

    const response = await dashboard.post("/update");
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("An update is already running.");
  });

  it("has no update page when the service cannot update itself", async () => {
    dashboard = await startDashboard();
    expect((await dashboard.get("/update")).status).toBe(404);
  });
});

/** An update branch setting over a fake origin that has the branches in `heads`. */
function fakeBranch(heads: string[], start = "main") {
  let current = start;
  const saved: string[] = [];
  return {
    saved,
    setting: {
      current: () => current,
      save: (raw: string) => {
        const name = raw.trim();
        if (name === "") return Promise.resolve("Enter a branch name.");
        if (!heads.includes(name)) {
          return Promise.resolve(`origin has no branch named ${name}. Nothing was changed.`);
        }
        current = name;
        saved.push(name);
        return Promise.resolve(undefined);
      },
    },
  };
}

describe("the update branch", () => {
  it("shows main by default, with a save button that waits for a change", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version,
      updateBranch: fakeBranch(["main"]).setting,
    });

    const page = await dashboard.get("/update");
    const branch = sectionNamed(page.html, "Branch");
    expect(branch).toContain('action="/update/branch"');
    expect(branch).toMatch(
      /<input type="text" id="branch" name="branch" value="main"[^>]* required/,
    );
    expect(branch).toMatch(
      /<button type="submit" class="primary" data-unchanged="[^"]+">Save branch/,
    );
    expect(page.html).toContain('<script src="/assets/unchanged.js" defer></script>');
  });

  it("saves another branch, and the page then checks against it", async () => {
    const fake = fakeBranch(["main", "try-fix"]);
    let behind = 2;
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => ({ ...version(), branch: fake.setting.current(), behind }),
      updateBranch: fake.setting,
    });

    const response = await dashboard.post("/update/branch", { branch: " try-fix " });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/update");
    expect(fake.saved).toEqual(["try-fix"]);

    behind = 0;
    const page = await dashboard.get("/update");
    expect(sectionNamed(page.html, "Branch")).toContain('value="try-fix"');
    expect(facts(page.html)).toContain(
      '<span class="k">origin/try-fix</span>Nothing newer at the last check',
    );
    expect(page.html).toContain("Up to date at <code>abcdef1</code>");

    behind = 4;
    const ahead = await dashboard.get("/update");
    expect(facts(ahead.html)).toContain('<span class="k">origin/try-fix</span>4 new commits');
    expect(ahead.html).not.toContain("Up to date at");
  });

  it("shows a clear error and saves nothing for a branch origin does not have", async () => {
    const fake = fakeBranch(["main"]);
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version,
      updateBranch: fake.setting,
    });

    const response = await dashboard.post("/update/branch", { branch: "gone" });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("origin has no branch named gone. Nothing was changed.");
    expect(sectionNamed(html, "Branch")).toContain('value="gone"');
    expect(fake.saved).toEqual([]);
    expect(fake.setting.current()).toBe("main");
  });

  it("says when the saved branch is gone from origin", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => ({ commit: "abcdef1234567890", branch: "gone", missing: true, command: "x" }),
      updateBranch: fakeBranch(["main"], "gone").setting,
    });

    const page = await dashboard.get("/update");
    expect(page.html).toContain("origin has no branch named gone");
    expect(facts(page.html)).toContain(
      '<span class="k">origin/gone</span>No such branch on origin',
    );
    expect(page.html).not.toContain("Up to date at");
  });
});

describe("Update page layout", () => {
  const commits = [
    { sha: "2222222bbbb", date: "2026-11-25T10:00:00Z", title: "feat(web): show the new commits" },
    { sha: "1111111aaaa", date: "2026-11-24T09:00:00Z", title: "fix: keep <the> log short" },
  ];

  it("says what runs, what is newer, and that updating restarts the service, under the title", async () => {
    dashboard = await startDashboard({ updater: fakeUpdater({ running: false }).updater, version });

    const { html } = await dashboard.get("/update");

    expect(html).toContain(
      '<p class="sub"><span class="facts"><span><span class="k">running</span><code>abcdef1</code></span><span><span class="k">origin/main</span>2 new commits</span><span class="muted">updating restarts the service</span></span></p>',
    );
    expect(html).not.toContain("<h2>Version</h2>");
  });

  it("lists the new commits by title, and says how many more there are", async () => {
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => ({ ...version(), behind: 3, commits }),
    });

    const { html } = await dashboard.get("/update");

    expect(html).toMatch(
      /<li class="row"><div class="main"><span class="title">feat\(web\): show the new commits<\/span><span class="subline"><code>2222222<\/code> &middot; <time[^>]*>/,
    );
    expect(html).toContain('<span class="title">fix: keep &lt;the&gt; log short</span>');
    expect(html).toContain('<p class="note">And 1 older commit.</p>');
    expect(html).toContain("node /srv/hephaestus/dist/cli.js update");
  });
});

/** A version check whose next answer the test sets, like the one the service runs. */
function fakeCheck(start: { behind?: number; tip?: string; checkedAt?: string }) {
  let found = start;
  let next: typeof found | Error = start;
  let checks = 0;
  return {
    get checks() {
      return checks;
    },
    answer(value: typeof found | Error) {
      next = value;
    },
    version: () => ({ ...version(), upToDate: found.behind === 0, ...found }),
    checkForUpdates: () => {
      checks += 1;
      if (next instanceof Error) return Promise.reject(next);
      found = next;
      return Promise.resolve();
    },
  };
}

describe("Check for updates", () => {
  const EARLIER = "2026-12-04T09:00:00.000Z";
  const LATER = "2026-12-04T09:30:00.000Z";

  it("has its own button beside Update now", async () => {
    const fake = fakeCheck({ behind: 0, checkedAt: EARLIER });
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: fake.version,
      checkForUpdates: fake.checkForUpdates,
    });

    const page = await dashboard.get("/update");
    const head = /<div class="head">[^]*?<p class="sub">/.exec(page.html)?.[0];
    expect(head).toMatch(
      /<form class="inline" method="post" action="\/update\/check"><button type="submit">Check for updates<\/button><\/form><form class="inline" method="post" action="\/update">/,
    );
    expect(facts(page.html)).toContain(
      `<span class="k">last check</span><time datetime="${EARLIER}"`,
    );
  });

  it("finds nothing newer, and the page says so with the new check time", async () => {
    const fake = fakeCheck({ behind: 3, checkedAt: EARLIER });
    const runner = fakeUpdater({ running: false });
    dashboard = await startDashboard({
      updater: runner.updater,
      version: fake.version,
      checkForUpdates: fake.checkForUpdates,
    });
    expect(facts((await dashboard.get("/update")).html)).toContain(
      '<span class="k">origin/main</span>3 new commits',
    );

    fake.answer({ behind: 0, tip: "abcdef1234567890", checkedAt: LATER });
    const response = await dashboard.post("/update/check");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/update");
    expect(fake.checks).toBe(1);
    expect(runner.started).toHaveLength(0);

    const page = await dashboard.get("/update");
    expect(facts(page.html)).toContain(
      '<span class="k">origin/main</span>Nothing newer at the last check',
    );
    expect(facts(page.html)).toContain(`<time datetime="${LATER}"`);
    expect(page.html).toContain("Up to date at <code>abcdef1</code>");
  });

  it("finds a newer commit and names its short hash", async () => {
    const fake = fakeCheck({ behind: 0, checkedAt: EARLIER });
    const runner = fakeUpdater({ running: false });
    dashboard = await startDashboard({
      updater: runner.updater,
      version: fake.version,
      checkForUpdates: fake.checkForUpdates,
    });

    fake.answer({ behind: 1, tip: "9876543210fedcba", checkedAt: LATER });
    expect((await dashboard.post("/update/check")).status).toBe(303);
    expect(runner.started).toHaveLength(0);

    const page = await dashboard.get("/update");
    expect(facts(page.html)).toContain(
      '<span class="k">origin/main</span>1 new commit, newest 9876543</span>',
    );
    expect(facts(page.html)).toContain(`<time datetime="${LATER}"`);
    expect(page.html).not.toContain("Up to date at");
    expect(page.html).toMatch(/<button type="submit" class="primary">Update now<\/button>/);
  });

  it("shows why a check failed and keeps the last status", async () => {
    const fake = fakeCheck({ behind: 2, tip: "9876543210fedcba", checkedAt: EARLIER });
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: fake.version,
      checkForUpdates: fake.checkForUpdates,
    });

    fake.answer(new Error("git fetch failed: Could not resolve host"));
    const response = await dashboard.post("/update/check");
    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("The check for updates failed");
    expect(html).toContain("git fetch failed: Could not resolve host");
    expect(facts(html)).toContain(
      '<span class="k">origin/main</span>2 new commits, newest 9876543</span>',
    );
    expect(facts(html)).toContain(`<time datetime="${EARLIER}"`);
  });

  it("refuses a check while another runs", async () => {
    const fake = fakeCheck({ behind: 0, checkedAt: EARLIER });
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: fake.version,
      checkForUpdates: () => Promise.reject(new CheckRunningError()),
    });

    const response = await dashboard.post("/update/check");
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("A check for updates is already running.");
  });

  it("does not check while an update runs", async () => {
    const fake = fakeCheck({ behind: 2, checkedAt: EARLIER });
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: true }).updater,
      version: fake.version,
      checkForUpdates: fake.checkForUpdates,
    });

    const page = await dashboard.get("/update");
    expect(page.html).not.toContain("Check for updates");
    const response = await dashboard.post("/update/check");
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain("Not started");
    expect(html).toContain("An update is running. Check for updates after it ends.");
    expect(html).not.toContain("The check for updates failed");
    expect(fake.checks).toBe(0);
  });

  it("has no check when the service cannot check", async () => {
    dashboard = await startDashboard({ updater: fakeUpdater({ running: false }).updater, version });
    expect((await dashboard.get("/update")).html).not.toContain("Check for updates");
    expect((await dashboard.post("/update/check")).status).toBe(404);
  });

  it("checks origin through the service's version check, from the button to the page", async () => {
    let behind = "0";
    let online = true;
    const exec: GitExec = (args) => {
      const line = args.join(" ");
      if (line === "rev-parse HEAD") return Promise.resolve("abcdef1234567890\n");
      if (args[0] === "symbolic-ref") return Promise.resolve("main\n");
      if (args[0] === "ls-remote") {
        return online
          ? Promise.resolve("x\trefs/heads/main\n")
          : Promise.reject(new Error("Could not resolve host"));
      }
      if (args[0] === "fetch") return Promise.resolve("");
      if (args[0] === "rev-list") return Promise.resolve(`${behind}\n`);
      if (args[0] === "rev-parse") {
        return Promise.resolve(behind === "0" ? "abcdef1234567890\n" : "9876543210fedcba\n");
      }
      if (args[0] === "log") return Promise.resolve("");
      return Promise.reject(new Error(`unexpected git ${line}`));
    };
    const check = new VersionCheck({ exec, branch: () => "main" });
    dashboard = await startDashboard({
      updater: fakeUpdater({ running: false }).updater,
      version: () => {
        const state = check.state();
        return state === undefined ? undefined : { ...state, command: "update" };
      },
      checkForUpdates: () => check.check(),
    });

    expect((await dashboard.post("/update/check")).status).toBe(303);
    expect(facts((await dashboard.get("/update")).html)).toContain(
      "Nothing newer at the last check",
    );

    behind = "1";
    expect((await dashboard.post("/update/check")).status).toBe(303);
    expect(facts((await dashboard.get("/update")).html)).toContain("1 new commit, newest 9876543");

    online = false;
    const failed = await dashboard.post("/update/check");
    expect(failed.status).toBe(502);
    const html = await failed.text();
    expect(html).toContain("Could not resolve host");
    expect(facts(html)).toContain("1 new commit, newest 9876543");
  });
});
