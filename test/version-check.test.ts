import { describe, expect, it } from "vitest";
import { CheckRunningError, VersionCheck, type GitExec } from "../src/version-check.js";

const RUNNING = "abcdef1234567890";
const NOW = "2026-12-04T10:00:00.000Z";

/** A checkout on `running` at RUNNING, and an origin whose branches are listed in `tips`. */
function check(answers: {
  fetch: boolean;
  behind?: string;
  branch?: string;
  running?: string;
  tips?: Record<string, string>;
  log?: string;
}) {
  const fetches: string[] = [];
  const logs: string[] = [];
  const commands = new Set<string>();
  const fetching = { now: 0, most: 0 };
  const exec: GitExec = (args) => {
    const line = args.join(" ");
    commands.add(args[0] ?? "");
    const tips = answers.tips ?? { [answers.branch ?? "main"]: "f".repeat(16) };
    if (line === "rev-parse HEAD") return Promise.resolve(`${RUNNING}\n`);
    if (line === "symbolic-ref --quiet --short HEAD") {
      return Promise.resolve(`${answers.running ?? "main"}\n`);
    }
    if (args[0] === "fetch") {
      fetches.push(line);
      const name = /^\+refs\/heads\/(.+):/.exec(args[3] ?? "")?.[1] ?? "";
      fetching.now += 1;
      fetching.most = Math.max(fetching.most, fetching.now);
      // A fetch takes a while, so a check started during one overlaps it.
      return new Promise<string>((resolve, reject) => {
        setTimeout(() => {
          fetching.now -= 1;
          if (answers.fetch && name in tips) resolve("");
          else reject(new Error("offline"));
        }, 5);
      });
    }
    if (args[0] === "rev-list") return Promise.resolve(answers.behind ?? "0\n");
    if (args[0] === "log") {
      logs.push(line);
      return answers.log === undefined
        ? Promise.reject(new Error("no log"))
        : Promise.resolve(answers.log);
    }
    if (args[0] === "rev-parse") {
      const name = (args[1] ?? "").replace("refs/remotes/origin/", "");
      return Promise.resolve(`${tips[name] ?? ""}\n`);
    }
    if (args[0] === "ls-remote") {
      if (!answers.fetch) return Promise.reject(new Error("offline"));
      const name = (args[3] ?? "").replace("refs/heads/", "");
      return Promise.resolve(name in tips ? `x\trefs/heads/${name}\n` : "");
    }
    return Promise.reject(new Error(`unexpected ${line}`));
  };
  const version = new VersionCheck({
    exec,
    branch: () => answers.branch ?? "main",
    now: () => Date.parse(NOW),
  });
  return { version, exec, fetches, logs, commands, fetching, answers };
}

describe("VersionCheck", () => {
  it("knows the running commit and fetches origin/main on every check, so a new commit shows within one check", async () => {
    const t = check({ fetch: true, behind: "3\n" });
    await t.version.refresh();
    expect(t.version.state()).toEqual({
      commit: RUNNING,
      branch: "main",
      behind: 3,
      upToDate: false,
      tip: "f".repeat(16),
      checkedAt: NOW,
    });
    expect(t.fetches).toEqual(["fetch --quiet origin +refs/heads/main:refs/remotes/origin/main"]);

    t.answers.behind = "5\n";
    await t.version.refresh();
    expect(t.fetches).toHaveLength(2);
    expect(t.version.state()).toMatchObject({ behind: 5 });
  });

  it("says nothing about the branch when the fetch fails", async () => {
    const t = check({ fetch: false, behind: "3\n" });
    await t.version.refresh();
    expect(t.version.state()).toEqual({ commit: RUNNING, branch: "main" });
  });

  it("compares against the configured branch, and drops the old branch's answer when it changes", async () => {
    const t = check({
      fetch: true,
      behind: "0\n",
      tips: { main: RUNNING, "try-fix": "c".repeat(16) },
    });
    await t.version.refresh();
    expect(t.version.state()).toMatchObject({ branch: "main", behind: 0, upToDate: true });

    t.answers.branch = "try-fix";
    // Until a check of the new branch ends, main's answer does not stand in for it.
    expect(t.version.state()).toEqual({ commit: RUNNING, branch: "try-fix" });
    t.answers.behind = "2\n";
    await t.version.refresh();
    expect(t.fetches.at(-1)).toBe(
      "fetch --quiet origin +refs/heads/try-fix:refs/remotes/origin/try-fix",
    );
    expect(t.version.state()).toEqual({
      commit: RUNNING,
      branch: "try-fix",
      behind: 2,
      upToDate: false,
      tip: "c".repeat(16),
      checkedAt: NOW,
    });
  });

  it("is not up to date on another branch with nothing newer, since update would switch", async () => {
    const t = check({
      fetch: true,
      behind: "0\n",
      branch: "older",
      running: "main",
      tips: { older: "c".repeat(16) },
    });
    await t.version.refresh();
    expect(t.version.state()).toMatchObject({ branch: "older", behind: 0, upToDate: false });
  });

  it("says when origin has no branch by the configured name", async () => {
    const t = check({ fetch: true, branch: "gone", tips: { main: RUNNING } });
    await t.version.refresh();
    expect(t.version.state()).toEqual({ commit: RUNNING, branch: "gone", missing: true });
  });

  it("reads the titles of the new commits, newest first, when the branch is ahead", async () => {
    const t = check({
      fetch: true,
      behind: "2\n",
      log: "2222222bbbb\x1f2026-11-25T10:00:00+00:00\x1ffeat(web): show the new commits\n1111111aaaa\x1f2026-11-24T09:00:00+00:00\x1ffix: keep the log short\n",
    });
    await t.version.refresh();

    expect(t.version.state()?.commits).toEqual([
      {
        sha: "2222222bbbb",
        date: "2026-11-25T10:00:00+00:00",
        title: "feat(web): show the new commits",
      },
      { sha: "1111111aaaa", date: "2026-11-24T09:00:00+00:00", title: "fix: keep the log short" },
    ]);
    expect(t.logs).toEqual([
      `log --format=%H%x1f%cI%x1f%s -n 20 ${RUNNING}..refs/remotes/origin/main`,
    ]);
  });

  it("reads no log when nothing is newer, and keeps the count when the log fails", async () => {
    const none = check({ fetch: true, behind: "0\n", tips: { main: RUNNING } });
    await none.version.refresh();
    expect(none.logs).toEqual([]);
    expect(none.version.state()?.commits).toBeUndefined();

    const failed = check({ fetch: true, behind: "3\n" });
    await failed.version.refresh();
    expect(failed.version.state()).toMatchObject({ behind: 3 });
    expect(failed.version.state()?.commits).toBeUndefined();
  });

  describe("a check asked for on the Update page", () => {
    it("finds nothing newer and records when it checked", async () => {
      const t = check({ fetch: true, behind: "0\n", tips: { main: RUNNING } });
      await t.version.check();
      expect(t.version.state()).toEqual({
        commit: RUNNING,
        branch: "main",
        behind: 0,
        upToDate: true,
        tip: RUNNING,
        checkedAt: NOW,
      });
      expect(t.fetches).toEqual(["fetch --quiet origin +refs/heads/main:refs/remotes/origin/main"]);
    });

    it("finds a newer commit on the configured branch", async () => {
      const t = check({
        fetch: true,
        behind: "1\n",
        branch: "try-fix",
        running: "try-fix",
        tips: { "try-fix": "1234567".padEnd(16, "a") },
      });
      await t.version.check();
      expect(t.version.state()).toMatchObject({
        branch: "try-fix",
        behind: 1,
        upToDate: false,
        tip: "1234567aaaaaaaaa",
      });
      expect(t.fetches).toEqual([
        "fetch --quiet origin +refs/heads/try-fix:refs/remotes/origin/try-fix",
      ]);
    });

    it("runs only git reads and the fetch of the branch, changing nothing in the checkout", async () => {
      const t = check({ fetch: true, behind: "2\n", log: "" });
      await t.version.check();
      expect(t.commands).toEqual(
        new Set(["rev-parse", "symbolic-ref", "ls-remote", "fetch", "rev-list", "log"]),
      );
    });

    it("rejects with why the fetch failed and keeps what the last check found", async () => {
      const t = check({ fetch: true, behind: "2\n" });
      await t.version.check();
      const before = t.version.state();

      t.answers.fetch = false;
      t.answers.behind = "0\n";
      await expect(t.version.check()).rejects.toThrow("offline");
      expect(t.version.state()).toEqual(before);
    });

    it("rejects for a branch origin does not have and keeps what the last check found", async () => {
      const t = check({ fetch: true, behind: "2\n", tips: { main: "f".repeat(16) } });
      await t.version.check();
      const before = t.version.state();

      t.answers.tips = {};
      await expect(t.version.check()).rejects.toThrow("origin has no branch named main.");
      expect(t.version.state()).toEqual(before);
    });

    it("refuses a second check while one runs", async () => {
      const t = check({ fetch: true, behind: "0\n" });
      const first = t.version.check();
      await expect(t.version.check()).rejects.toBeInstanceOf(CheckRunningError);
      await first;
      await expect(t.version.check()).resolves.toBeUndefined();
    });

    it("refuses a check while a scheduled one runs, and allows one after", async () => {
      const t = check({ fetch: true, behind: "0\n" });
      await t.version.check();
      const scheduled = t.version.refresh();
      await expect(t.version.check()).rejects.toBeInstanceOf(CheckRunningError);
      await scheduled;
      await expect(t.version.check()).resolves.toBeUndefined();
    });

    it("makes a scheduled check wait for one asked for, so one fetch runs at a time", async () => {
      const t = check({ fetch: true, behind: "1\n", log: "" });
      const asked = t.version.check();
      const scheduled = t.version.refresh();
      await Promise.all([asked, scheduled]);
      expect(t.fetches).toHaveLength(2);
      expect(t.fetching.most).toBe(1);
      expect(t.version.state()).toMatchObject({ behind: 1, checkedAt: NOW });
    });

    it("checks the branch saved while it waited, not the one before", async () => {
      const t = check({
        fetch: true,
        behind: "0\n",
        tips: { main: RUNNING, "try-fix": "c".repeat(16) },
      });
      const asked = t.version.check();
      const saved = t.version.refresh();
      t.answers.branch = "try-fix";
      await Promise.all([asked, saved]);
      expect(t.fetches.at(-1)).toBe(
        "fetch --quiet origin +refs/heads/try-fix:refs/remotes/origin/try-fix",
      );
      expect(t.version.state()).toMatchObject({ branch: "try-fix", behind: 0 });
    });

    it("checks again after a check whose branch read failed", async () => {
      const t = check({ fetch: true, behind: "2\n", log: "" });
      let reads = 0;
      const version = new VersionCheck({
        exec: t.exec,
        branch: () => {
          reads += 1;
          if (reads === 1) throw new Error("database is locked");
          return "main";
        },
        now: () => Date.parse(NOW),
      });
      await expect(version.refresh()).rejects.toThrow("database is locked");
      await version.refresh();
      expect(version.state()).toMatchObject({ behind: 2, checkedAt: NOW });
      await expect(version.check()).resolves.toBeUndefined();
    });

    it("rejects when git gives no count, keeping what the last check found", async () => {
      const t = check({ fetch: true, behind: "1\n", log: "" });
      await t.version.check();
      const before = t.version.state();

      t.answers.behind = "fatal: bad revision\n";
      await expect(t.version.check()).rejects.toThrow("git rev-list gave no count");
      expect(t.version.state()).toEqual(before);
    });
  });
});
