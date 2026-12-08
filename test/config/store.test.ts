import { beforeEach, describe, expect, it } from "vitest";
import { ConfigValidationError, MAX_CONFIG_BYTES } from "../../src/config/document.js";
import { ConfigStore, MAX_TITLE_LENGTH, NothingToRevertError } from "../../src/config/store.js";
import { type Database, openStore } from "../../src/store.js";
import { sampleConfig } from "./fixtures.js";

let db: Database;
let store: ConfigStore;

beforeEach(() => {
  db = openStore(":memory:");
  store = new ConfigStore(db, () => new Date("2026-11-25T03:00:00Z"));
});

function deployed(document = sampleConfig()) {
  const first = store.createVersion({ document, author: "install", message: "First version" });
  store.approve(first.id);
  store.markDeployed(first.id);
  return store.get(first.id);
}

describe("versions", () => {
  it("records each change as a new draft with a diff against its parent", () => {
    const first = deployed();
    const document = sampleConfig();
    document.roles.lead.persona = "Lead carefully.";
    document.projects["octo/app"] = {
      policy: { preset: "standard", overrides: { maxReviewRounds: 3 } },
    };

    const second = store.createVersion({
      document,
      author: "owner",
      message: "Tune the lead",
      parentId: first.id,
    });

    expect(second).toMatchObject({ id: 2, parentId: 1, state: "draft", author: "owner" });
    // The policy is a setting, which the settings store holds, so the diff leaves it out.
    expect(store.diff(second.id)).toEqual([
      { path: ["roles", "lead", "persona"], before: "Lead the work.", after: "Lead carefully." },
    ]);
    expect(store.list().map((version) => version.id)).toEqual([2, 1]);
  });

  it("diffs the first version against an empty config", () => {
    const first = store.createVersion({ document: sampleConfig(), author: "install", message: "" });

    expect(store.diff(first.id).map((change) => change.path[0])).toContain("roles");
  });

  it("rejects an invalid document", () => {
    const document = sampleConfig() as unknown as Record<string, unknown>;
    document.roles = { communicator: { persona: 3 } };

    expect(() =>
      store.createVersion({ document: document as never, author: "owner", message: "" }),
    ).toThrow(ConfigValidationError);
  });

  it("rejects a project override that is not a policy setting", () => {
    const document = sampleConfig();
    document.projects["octo/app"] = {
      policy: { preset: "standard", overrides: { merge: "yes" } as Record<string, unknown> },
    };

    expect(() => store.createVersion({ document, author: "owner", message: "" })).toThrow(
      /overrides\.merge/,
    );
  });

  it("requires a parent once a version exists", () => {
    deployed();

    expect(() =>
      store.createVersion({ document: sampleConfig(), author: "owner", message: "" }),
    ).toThrow(/parent/);
  });
});

describe("states", () => {
  it("moves a draft through approved and deployed, and supersedes the previous deployed version", () => {
    const first = deployed();
    const second = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });

    store.approve(second.id);
    store.markDeployed(second.id);

    expect(store.get(first.id).state).toBe("superseded");
    expect(store.get(second.id).state).toBe("deployed");
    expect(store.current()?.id).toBe(second.id);
  });

  it("rejects a draft and refuses transitions from the wrong state", () => {
    const first = store.createVersion({ document: sampleConfig(), author: "owner", message: "" });

    expect(() => {
      store.markDeployed(first.id);
    }).toThrow(/approved/);
    store.reject(first.id);
    expect(store.get(first.id).state).toBe("rejected");
    expect(() => {
      store.approve(first.id);
    }).toThrow(/draft/);
  });
});

describe("single-version reads", () => {
  it("reads nothing before the first version", () => {
    expect(store.deployed()).toBeUndefined();
    expect(store.latest()).toBeUndefined();
    expect(store.draftProposals()).toEqual([]);
  });

  it("reads no deployed version while none is deployed, though current falls back", () => {
    const first = store.createVersion({ document: sampleConfig(), author: "owner", message: "" });
    store.approve(first.id);

    expect(store.deployed()).toBeUndefined();
    expect(store.current()?.id).toBe(first.id);
    expect(store.latest()?.id).toBe(first.id);
  });

  it("reads the deployed version, the newest version, and the draft proposals newest first", () => {
    const first = deployed();
    const draft = (author: string) =>
      store.createVersion({ document: sampleConfig(), author, message: "", parentId: first.id });
    const improver = draft("improver");
    const rejected = draft("improver");
    store.reject(rejected.id);
    draft("owner");
    const approved = draft("hephaestus");
    store.approve(approved.id);
    const starter = draft("hephaestus");

    expect(store.deployed()?.id).toBe(first.id);
    expect(store.latest()?.id).toBe(starter.id);
    expect(store.draftProposals().map((version) => version.id)).toEqual([starter.id, improver.id]);
  });
});

describe("revert", () => {
  it("restores what a deployed version changed and keeps later unrelated changes", () => {
    const first = deployed();

    const tuned = sampleConfig();
    tuned.roles.lead.persona = "Lead carefully.";
    const second = store.createVersion({
      document: tuned,
      author: "improver",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);

    const later = structuredClone(tuned);
    later.instructions.factory = "# Newer instructions\n";
    const third = store.createVersion({
      document: later,
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(third.id);
    store.markDeployed(third.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts).toEqual([]);
    expect(version).toMatchObject({ parentId: third.id, state: "draft", author: "owner" });
    expect(version.message).toBe("Revert version 2");
    expect(version.document.roles.lead.persona).toBe("Lead the work.");
    expect(version.document.instructions.factory).toBe("# Newer instructions\n");
  });

  it("leaves a value that a later version changed again and reports it as a conflict", () => {
    const first = deployed();
    const tuned = sampleConfig();
    tuned.roles.lead.persona = "Lead carefully.";
    tuned.instructions.factory = "# Tuned instructions\n";
    const second = store.createVersion({
      document: tuned,
      author: "improver",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);
    const again = structuredClone(tuned);
    again.roles.lead.persona = "Lead very carefully.";
    const third = store.createVersion({
      document: again,
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(third.id);
    store.markDeployed(third.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts.map((change) => change.path)).toEqual([["roles", "lead", "persona"]]);
    expect(version.document.roles.lead.persona).toBe("Lead very carefully.");
    expect(version.document.instructions.factory).toBe("# Factory instructions\n");
  });

  it("removes a value the reverted version added", () => {
    const first = deployed();
    const added = sampleConfig();
    added.projects["octo/other"] = {
      policy: { preset: "yolo", overrides: {} },
      skills: ["triage"],
    };
    const second = store.createVersion({
      document: added,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);

    const { version } = store.revert(second.id, "owner");

    // A version keeps only the projects that load skills, and octo/app loads none.
    expect(Object.keys(store.get(second.id).document.projects)).toEqual(["octo/other"]);
    expect(Object.keys(version.document.projects)).toEqual([]);
  });

  it("refuses to revert a version whose changes a later version already undid, and saves nothing", () => {
    const first = deployed();
    const tuned = sampleConfig();
    tuned.roles.lead.persona = "Lead carefully.";
    const second = store.createVersion({
      document: tuned,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);
    expect(store.canRevert(second.id)).toBe(true);
    const undone = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(undone.id);
    store.markDeployed(undone.id);

    expect(store.canRevert(second.id)).toBe(false);
    expect(() => store.revert(second.id, "owner")).toThrow(NothingToRevertError);
    expect(store.count()).toBe(3);
  });

  it("refuses to revert a version that changed nothing", () => {
    const first = deployed();
    const same = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(same.id);
    store.markDeployed(same.id);

    expect(store.canRevert(same.id)).toBe(false);
    expect(() => store.revert(same.id, "owner")).toThrow(/would change nothing/);
  });

  it("tells a config with the same values in another key order from one that changed", () => {
    const first = deployed();
    const reordered = Object.fromEntries(Object.entries(sampleConfig()).reverse());
    const changed = sampleConfig();
    changed.roles.lead.persona = "Lead carefully.";
    const settingOnly = sampleConfig();
    settingOnly.factory.limits.threads = 9;

    expect(store.isSameAs(first.id, reordered)).toBe(true);
    expect(store.isSameAs(first.id, changed)).toBe(false);
    expect(store.isSameAs(first.id, settingOnly)).toBe(true);
  });

  it("refuses to revert a version that was never deployed", () => {
    const first = deployed();
    const draft = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });

    expect(() => store.revert(draft.id, "owner")).toThrow(/deployed/);
  });
});

describe("review fixes", () => {
  it("bases new edits on the latest approved version before anything is deployed", () => {
    const first = store.createVersion({ document: sampleConfig(), author: "install", message: "" });
    store.approve(first.id);
    const rejected = sampleConfig();
    rejected.roles.lead.persona = "Rejected idea.";
    const draft = store.createVersion({
      document: rejected,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.reject(draft.id);

    expect(store.current()?.id).toBe(first.id);
  });

  it("refuses to deploy a version built from something other than the deployed version", () => {
    const first = deployed();
    const a = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });
    const b = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(a.id);
    store.approve(b.id);
    store.markDeployed(a.id);

    expect(() => {
      store.markDeployed(b.id);
    }).toThrow(/built from version 1.*version 2 is deployed/);
  });

  it("refuses to revert the first version", () => {
    const first = deployed();

    expect(() => store.revert(first.id, "owner")).toThrow(/first version/);
  });

  it("reports a conflict instead of recreating a project a later version deleted", () => {
    const first = deployed();
    const tuned = sampleConfig();
    tuned.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    // A change the revert can undo, so the draft is not the current version again.
    tuned.instructions.factory = "# Tuned instructions\n";
    const second = store.createVersion({
      document: tuned,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);
    const removed = structuredClone(tuned);
    removed.projects = {};
    const third = store.createVersion({
      document: removed,
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(third.id);
    store.markDeployed(third.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts.map((change) => change.path.join("."))).toEqual(["projects.octo/app"]);
    expect(version.document.projects).toEqual({});
    expect(version.document.instructions.factory).toBe("# Factory instructions\n");
  });

  it("treats a value a later version changed and changed back as a later decision", () => {
    const first = deployed();
    const deploy = (
      mutate: (config: ReturnType<typeof sampleConfig>) => void,
      parentId: number,
    ) => {
      const document = structuredClone(store.get(parentId).document);
      mutate(document);
      const version = store.createVersion({ document, author: "owner", message: "", parentId });
      store.approve(version.id);
      store.markDeployed(version.id);
      return version;
    };
    const second = deploy((c) => {
      c.roles.lead.persona = "B";
      c.instructions.factory = "# Tuned instructions\n";
    }, first.id);
    const third = deploy((c) => (c.roles.lead.persona = "C"), second.id);
    deploy((c) => (c.roles.lead.persona = "B"), third.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts.map((change) => change.path.join("."))).toEqual(["roles.lead.persona"]);
    expect(version.document.roles.lead.persona).toBe("B");
    expect(version.document.instructions.factory).toBe("# Factory instructions\n");
  });

  it("applies the changes it can and reports the one that would break the config", () => {
    const first = deployed();
    const added = sampleConfig();
    added.skills.review = { "SKILL.md": "# Review\n" };
    added.instructions.extra = "More.\n";
    const second = store.createVersion({
      document: added,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);
    const uses = structuredClone(added);
    uses.roles.lead.skills = ["review"];
    const third = store.createVersion({
      document: uses,
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(third.id);
    store.markDeployed(third.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts.map((change) => change.path.join("."))).toEqual(["skills.review"]);
    expect(version.document.instructions.extra).toBeUndefined();
    expect(version.document.skills.review).toBeDefined();
  });

  it("diffs and reverts a key named like an Object.prototype member", () => {
    const first = deployed();
    const odd = sampleConfig();
    odd.instructions = JSON.parse(
      '{"factory": "# Factory instructions\\n", "constructor": "Odd but valid.\\n"}',
    ) as Record<string, string>;
    const second = store.createVersion({
      document: odd,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);

    expect(store.diff(second.id)).toEqual([
      { path: ["instructions", "constructor"], before: undefined, after: "Odd but valid.\n" },
    ]);
    expect(
      Object.hasOwn(store.revert(second.id, "owner").version.document.instructions, "constructor"),
    ).toBe(false);
  });

  it("fills in the standard preset for a project a stored version holds without a policy", () => {
    const first = deployed();
    const document = sampleConfig() as unknown as { projects: Record<string, unknown> };
    document.projects["octo/new"] = {};
    db.prepare("UPDATE config_versions SET document = ? WHERE id = ?").run(
      JSON.stringify(document),
      first.id,
    );

    expect(store.get(first.id).document.projects["octo/new"]).toEqual({
      policy: { preset: "standard", overrides: {} },
    });
  });

  it.each([
    ["a skill without SKILL.md", { readme: { "README.md": "x" } }, /SKILL\.md/],
    ["a backslash in a skill path", { s: { "SKILL.md": "x", "..\\evil": "x" } }, /relative path/],
    ["a dot-dot segment", { s: { "SKILL.md": "x", "a/../../evil": "x" } }, /relative path/],
    ["a control character", { s: { "SKILL.md": "x", "a\n/../evil": "x" } }, /relative path/],
  ])("rejects %s", (_label, skills, message) => {
    const document = sampleConfig();
    document.roles.communicator.skills = [];
    document.skills = skills;

    expect(() => store.createVersion({ document, author: "owner", message: "" })).toThrow(message);
  });

  it("rejects a config larger than the editor can save", () => {
    const document = sampleConfig();
    document.instructions.huge = "x".repeat(MAX_CONFIG_BYTES);

    expect(() => store.createVersion({ document, author: "owner", message: "" })).toThrow(
      /too large/,
    );
  });
});

describe("second review fixes", () => {
  it("restores a skill and its role assignment together", () => {
    const withSkill = sampleConfig();
    withSkill.skills.review = { "SKILL.md": "# Review\n" };
    withSkill.roles.lead.skills = ["review"];
    const first = store.createVersion({ document: withSkill, author: "install", message: "" });
    store.approve(first.id);
    store.markDeployed(first.id);
    const removed = structuredClone(withSkill);
    removed.roles.lead.skills = [];
    Reflect.deleteProperty(removed.skills, "review");
    const second = store.createVersion({
      document: removed,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);

    const { version, conflicts } = store.revert(second.id, "owner");

    expect(conflicts).toEqual([]);
    expect(version.document.roles.lead.skills).toEqual(["review"]);
    expect(version.document.skills.review).toBeDefined();
  });

  it("restores a deleted skill file named __proto__", () => {
    const first = deployed();
    const odd = JSON.parse(JSON.stringify(sampleConfig())) as ReturnType<typeof sampleConfig>;
    odd.skills = JSON.parse(
      '{"triage": {"SKILL.md": "# Triage\\n", "__proto__": "odd"}}',
    ) as typeof odd.skills;
    const second = store.createVersion({
      document: odd,
      author: "owner",
      message: "",
      parentId: first.id,
    });
    store.approve(second.id);
    store.markDeployed(second.id);
    const third = store.createVersion({
      document: sampleConfig(),
      author: "owner",
      message: "",
      parentId: second.id,
    });
    store.approve(third.id);
    store.markDeployed(third.id);

    const { version } = store.revert(third.id, "owner");

    expect(Object.hasOwn(version.document.skills.triage ?? {}, "__proto__")).toBe(true);
  });

  it("fills in a limit added since a stored version or a backup was saved, and keeps an explicit 0", () => {
    const first = deployed();
    // A version saved before the settings store held its limits.
    const stored = sampleConfig() as unknown as { factory: { limits: Record<string, number> } };
    delete stored.factory.limits.tasksPerWorker;
    db.prepare("UPDATE config_versions SET document = ? WHERE id = ?").run(
      JSON.stringify(stored),
      first.id,
    );

    expect(store.get(first.id).document.factory.limits.tasksPerWorker).toBe(2);

    const old = store.get(first.id);
    const zero = structuredClone(old);
    zero.document.factory.limits.tasksPerWorker = 0;
    const backup = structuredClone(old);
    delete (backup.document.factory.limits as Partial<typeof backup.document.factory.limits>)
      .tasksPerWorker;
    for (const [version, expected] of [
      [backup, 2],
      [zero, 0],
    ] as const) {
      const restored = new ConfigStore(openStore(":memory:"));
      restored.importVersions([version]);
      expect(restored.get(version.id).document.factory.limits.tasksPerWorker).toBe(expected);
    }
  });

  it("refuses a backup whose limits are not an object, instead of filling in defaults", () => {
    const version = deployed();
    const broken = structuredClone(version) as unknown as {
      id: number;
      document: { factory: { limits: unknown } };
    };
    broken.document.factory.limits = null;

    const restored = new ConfigStore(openStore(":memory:"));
    expect(() => {
      restored.importVersions([broken as unknown as typeof version]);
    }).toThrow(/factory\.limits must be an object/);
  });
});

describe("titles", () => {
  const LONG =
    "Add a rule to the lead persona that every brief names the exact files to touch, because three implement threads this week edited the wrong module and needed extra review rounds";

  it("keeps a short title apart from the message that describes the change", () => {
    const first = deployed();
    const version = store.createVersion({
      document: sampleConfig(),
      author: "improver",
      title: "Name the files in each brief",
      message: LONG,
      parentId: first.id,
    });

    expect(store.get(version.id)).toMatchObject({
      title: "Name the files in each brief",
      message: LONG,
    });
  });

  it("gives a version saved without a title a short one from the start of its message", () => {
    const first = deployed();
    const version = store.createVersion({
      document: sampleConfig(),
      author: "improver",
      message: LONG,
      parentId: first.id,
    });

    const { title, message } = store.get(version.id);
    expect(message).toBe(LONG);
    expect(title.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
    expect(title).toMatch(/^Add a rule to the lead persona that every brief .*\.\.\.$/);
    expect(LONG.startsWith(title.slice(0, -3))).toBe(true);
  });

  it("uses the first sentence or line of a message as the title when it is short", () => {
    const first = deployed();
    const sentence = store.createVersion({
      document: sampleConfig(),
      author: "improver",
      message: "Tighten the review skill. It missed two failing tests this week.",
      parentId: first.id,
    });
    const line = store.createVersion({
      document: sampleConfig(),
      author: "improver",
      message: "Shorter lead briefs\nThe briefs ran long.",
      parentId: first.id,
    });

    expect(store.get(sentence.id).title).toBe("Tighten the review skill");
    expect(store.get(line.id).title).toBe("Shorter lead briefs");
  });

  it("refuses a title longer than the limit", () => {
    const first = deployed();

    expect(() =>
      store.createVersion({
        document: sampleConfig(),
        author: "improver",
        title: "x".repeat(MAX_TITLE_LENGTH + 1),
        message: "m",
        parentId: first.id,
      }),
    ).toThrow(`A title is at most ${String(MAX_TITLE_LENGTH)} characters`);
  });
});
