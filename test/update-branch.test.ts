import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openStore } from "../src/store.js";
import { setMeta } from "../src/meta.js";
import {
  UPDATE_BRANCH_KEY,
  UpdateBranchSetting,
  branchProblem,
  updateBranchOf,
} from "../src/update-branch.js";
import type { GitExec } from "../src/version-check.js";

/** An origin with the branches in `heads`; records each ls-remote. */
function origin(heads: string[]) {
  const asked: string[][] = [];
  const exec: GitExec = (args) => {
    asked.push(args);
    if (args[0] !== "ls-remote") return Promise.reject(new Error(args.join(" ")));
    const name = (args[3] ?? "").replace("refs/heads/", "");
    return Promise.resolve(heads.includes(name) ? `abc\trefs/heads/${name}\n` : "");
  };
  return { exec, asked };
}

describe("the update branch setting", () => {
  it("is main until the owner saves another, and keeps the saved one across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hephaestus-branch-"));
    try {
      const path = join(dir, "state.db");
      const db = openStore(path);
      let changed = 0;
      const setting = new UpdateBranchSetting({
        db,
        exec: origin(["main", "try-fix"]).exec,
        changed: () => {
          changed += 1;
          return Promise.resolve();
        },
      });
      expect(setting.current()).toBe("main");
      expect(await setting.save("  try-fix \n")).toBeUndefined();
      expect(setting.current()).toBe("try-fix");
      expect(changed).toBe(1);
      db.close();

      const reopened = openStore(path);
      expect(updateBranchOf(reopened)).toBe("try-fix");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a branch origin does not have, and keeps the old one", async () => {
    const db = openStore(":memory:");
    let changed = 0;
    const setting = new UpdateBranchSetting({
      db,
      exec: origin(["main"]).exec,
      changed: () => {
        changed += 1;
        return Promise.resolve();
      },
    });
    expect(await setting.save("gone")).toMatch(/origin has no branch named gone/);
    expect(setting.current()).toBe("main");
    expect(changed).toBe(0);
  });

  it("refuses an empty, unchanged, or unsafe name without asking origin", async () => {
    const db = openStore(":memory:");
    const git = origin(["main"]);
    const setting = new UpdateBranchSetting({
      db,
      exec: git.exec,
      changed: () => Promise.resolve(),
    });
    expect(await setting.save("   ")).toMatch(/Enter a branch name/);
    expect(await setting.save("main")).toMatch(/already uses main/);
    expect(await setting.save("--upload-pack=x")).toMatch(/cannot start with -/);
    expect(await setting.save("a;rm -rf")).toMatch(/only letters/);
    expect(git.asked).toEqual([]);
  });

  it("falls back to main when what is stored is not a usable name", () => {
    const db = openStore(":memory:");
    setMeta(db, UPDATE_BRANCH_KEY, "-x");
    expect(updateBranchOf(db)).toBe("main");
  });

  it("accepts ordinary branch names and rejects ones git would refuse", () => {
    for (const ok of ["main", "fix/login", "release-1.2", "user_x/feat.y"]) {
      expect(branchProblem(ok)).toBeUndefined();
    }
    for (const bad of ["a..b", "a//b", "/a", "a/", "a.", "a.lock", ".a", "a/.b", "HEAD", "a b"]) {
      expect(branchProblem(bad)).toBeDefined();
    }
  });
});
