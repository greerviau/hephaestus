import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultConfig, importSkill } from "../../src/config/defaults.js";
import { validateConfig } from "../../src/config/document.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-skill-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("defaultConfig", () => {
  it("ships a valid config with no owner role instructions and the factory instructions", () => {
    const config = defaultConfig([]);

    expect(validateConfig(config)).toBe(config);
    // The roles' own instructions ship with Hephaestus; the config holds only the owner's additions.
    expect(config.roles.communicator.persona).toBe("");
    expect(config.roles.lead.persona).toBe("");
    expect(config.roles.improver.persona).toBe("");
    // The coding threads' own rules ship in the messages that start them.
    expect(config.instructions.factory).toBe("");
    expect(config.projects).toEqual({});
  });

  it("ships the factory's starter skills, each loaded by the job that uses it", () => {
    const config = defaultConfig([]);

    expect(Object.keys(config.skills).sort()).toEqual([
      "find-root-cause",
      "resolve-conflicts",
      "review-pr",
      "test-first",
      "update-docs",
      "write-brief",
      "write-issue",
    ]);
    expect(config.skills["test-first"]?.["SKILL.md"]).toMatch(/^---\nname: test-first\n/);
    expect(config.factory.threadSkills).toEqual([
      "test-first",
      "find-root-cause",
      "resolve-conflicts",
      "review-pr",
      "update-docs",
    ]);
    expect(config.skills["update-docs"]?.["SKILL.md"]).toMatch(/^---\nname: update-docs\n/);
    expect(config.roles.communicator.skills).toEqual(["write-issue"]);
    expect(config.roles.lead.skills).toEqual(["write-brief"]);
    expect(config.roles.improver.skills).toEqual([]);
  });

  it("refuses two imported skills with the same name", () => {
    const skill = { name: "review", files: { "SKILL.md": "# Review\n" } };

    expect(() => defaultConfig([skill, skill])).toThrow(/two skills named review/);
  });

  it("includes imported skills", () => {
    const config = defaultConfig([{ name: "review", files: { "SKILL.md": "# Review\n" } }]);

    expect(config.skills.review).toEqual({ "SKILL.md": "# Review\n" });
  });
});

describe("importSkill", () => {
  it("reads a skill folder's text files, named after the folder", () => {
    const skill = join(dir, "review");
    mkdirSync(join(skill, "references"), { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "# Review\n");
    writeFileSync(join(skill, "references/checklist.md"), "- one\n");

    expect(importSkill(skill)).toEqual({
      name: "review",
      files: { "SKILL.md": "# Review\n", "references/checklist.md": "- one\n" },
    });
  });

  it("refuses a folder without SKILL.md", () => {
    expect(() => importSkill(dir)).toThrow(/SKILL\.md/);
  });

  it("keeps a backslash in a file name as part of the name", () => {
    const skill = join(dir, "odd");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# Odd\n");
    writeFileSync(join(skill, "a\\b.md"), "x\n");

    expect(() => importSkill(skill)).toThrow(/relative path|a\\b\.md/);
  });

  it("refuses a binary file", () => {
    const skill = join(dir, "pictures");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# Pictures\n");
    writeFileSync(join(skill, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));

    expect(() => importSkill(skill)).toThrow(/logo\.png/);
  });
});

describe("importSkill names", () => {
  it("keeps a file named __proto__ as a file", () => {
    const skill = join(dir, "odd");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# Odd\n");
    writeFileSync(join(skill, "__proto__"), "x\n");

    expect(Object.hasOwn(importSkill(skill).files, "__proto__")).toBe(true);
  });
});
