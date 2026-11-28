import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore } from "../src/store.js";
import { update } from "../src/update.js";
import { UpdateBranchSetting, originHasBranch } from "../src/update-branch.js";
import { VersionCheck, gitIn } from "../src/version-check.js";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

let dir: string;
let checkout: string;

// git ls-remote matches a pattern against the end of each ref, so asking for refs/heads/gone
// also lists refs/heads/refs/heads/gone. Origin here has only that look-alike.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-branch-git-"));
  const origin = join(dir, "origin.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  const seed = join(dir, "seed");
  git(dir, "clone", "--quiet", origin, seed);
  git(seed, "checkout", "--quiet", "-b", "main");
  writeFileSync(join(seed, "a"), "1\n");
  git(seed, "add", "a");
  git(seed, "commit", "--quiet", "-m", "one");
  git(seed, "push", "--quiet", "origin", "main", "main:refs/heads/refs/heads/gone");
  checkout = join(dir, "checkout");
  git(dir, "clone", "--quiet", "--branch", "main", origin, checkout);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a branch origin has only as the end of a longer ref", () => {
  it("counts as missing", async () => {
    const exec = gitIn(checkout, "git");
    expect(await originHasBranch(exec, "main")).toBe(true);
    expect(await originHasBranch(exec, "gone")).toBe(false);
  });

  it("is not saved on the Update page", async () => {
    const db = openStore(":memory:");
    const setting = new UpdateBranchSetting({
      db,
      exec: gitIn(checkout, "git"),
      changed: () => Promise.resolve(),
    });
    expect(await setting.save("gone")).toMatch(/origin has no branch named gone/);
    expect(setting.current()).toBe("main");
  });

  it("shows as missing in the version check", async () => {
    const version = new VersionCheck({ exec: gitIn(checkout, "git"), branch: () => "gone" });
    await version.refresh();
    expect(version.state()).toMatchObject({ branch: "gone", missing: true });
  });

  it("is refused by update before anything changes", async () => {
    const head = git(checkout, "rev-parse", "HEAD");
    const log: string[] = [];
    const code = await update({
      root: checkout,
      branch: "gone",
      git: "git",
      npm: ["npm"],
      node: "node",
      cli: "cli",
      hermes: false,
      run: (command, args) => {
        if (command !== "git") throw new Error(`unexpected ${command}`);
        const result = spawnSync(command, ["-C", checkout, ...args], {
          env: ENV,
          encoding: "utf8",
        });
        return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
      restart: () => Promise.reject(new Error("no restart expected")),
      log: (line) => log.push(line),
    });
    expect(code).toBe(1);
    expect(log.join("\n")).toMatch(/origin has no branch named gone/);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  });
});
