import { describe, expect, it } from "vitest";
import { VersionCheck, type GitExec } from "../src/version-check.js";

const RUNNING = "abcdef1234567890";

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
  const exec: GitExec = (args) => {
    const line = args.join(" ");
    const tips = answers.tips ?? { [answers.branch ?? "main"]: "f".repeat(16) };
    if (line === "rev-parse HEAD") return Promise.resolve(`${RUNNING}\n`);
    if (line === "symbolic-ref --quiet --short HEAD") {
      return Promise.resolve(`${answers.running ?? "main"}\n`);
    }
    if (args[0] === "fetch") {
      fetches.push(line);
      const name = /^\+refs\/heads\/(.+):/.exec(args[3] ?? "")?.[1] ?? "";
      return answers.fetch && name in tips
        ? Promise.resolve("")
        : Promise.reject(new Error("offline"));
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
  const version = new VersionCheck({ exec, branch: () => answers.branch ?? "main" });
  return { version, fetches, logs, answers };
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
});
