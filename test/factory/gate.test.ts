import { describe, expect, it } from "vitest";
import { PRESETS, type PresetName } from "../../src/config/policy.js";
import {
  decideMerge,
  matchesGlob,
  parseDeployRequirements,
  parseFoundNotFixed,
  parseImplementResult,
  parseReviewResult,
  type GateInput,
} from "../../src/factory/gate.js";

const SHA = "f".repeat(40);

describe("result blocks", () => {
  it("reads the last implement result block", () => {
    const text = `Done.\n\n\`\`\`hephaestus-result\n{"status": "done", "pr": 7, "headSha": "${SHA}"}\n\`\`\``;
    expect(parseImplementResult(text)).toEqual({ status: "done", pr: 7, headSha: SHA });
  });

  it("counts a malformed block as no result", () => {
    expect(parseImplementResult("no block")).toBeUndefined();
    expect(parseImplementResult("```hephaestus-result\n{not json}\n```")).toBeUndefined();
    expect(
      parseImplementResult(
        '```hephaestus-result\n{"status": "done", "pr": 7, "headSha": "abc"}\n```',
      ),
    ).toBeUndefined();
    expect(
      parseReviewResult(
        `\`\`\`hephaestus-result\n{"verdict": "maybe", "headSha": "${SHA}"}\n\`\`\``,
      ),
    ).toBeUndefined();
  });

  it("reads a blocked result and a review verdict", () => {
    expect(
      parseImplementResult(
        '```hephaestus-result\n{"status": "blocked", "reason": "no access"}\n```',
      ),
    ).toEqual({ status: "blocked", reason: "no access" });
    expect(
      parseReviewResult(
        `\`\`\`hephaestus-result\n{"verdict": "changes", "headSha": "${SHA}", "findings": "1. fix"}\n\`\`\``,
      ),
    ).toEqual({ verdict: "changes", headSha: SHA, findings: "1. fix", advisory: "" });
  });

  it("reads the advisory findings a review gives with either verdict", () => {
    const block = (fields: Record<string, unknown>): string =>
      `\`\`\`hephaestus-result\n${JSON.stringify({ headSha: SHA, ...fields })}\n\`\`\``;
    expect(
      parseReviewResult(
        block({ verdict: "approve", findings: "", advisory: "1. src/a.ts:3 restates the code" }),
      ),
    ).toEqual({
      verdict: "approve",
      headSha: SHA,
      findings: "",
      advisory: "1. src/a.ts:3 restates the code",
    });
    expect(
      parseReviewResult(block({ verdict: "changes", findings: "1. bug", advisory: "1. nit" })),
    ).toMatchObject({ findings: "1. bug", advisory: "1. nit" });
    expect(parseReviewResult(block({ verdict: "approve", advisory: 3 }))?.advisory).toBe("");
  });
});

describe("parseFoundNotFixed", () => {
  it("reads the items of a heading, a label, and a paragraph", () => {
    expect(
      parseFoundNotFixed(
        "## Summary\nFixes it.\n\n## Found, not fixed\n- src/a.ts:3 leaks a handle\n  when closed twice\n- src/b.ts:9 dead branch\n\n## Deploy requirements\nnone",
      ),
    ).toEqual(["src/a.ts:3 leaks a handle when closed twice", "src/b.ts:9 dead branch"]);
    expect(parseFoundNotFixed("**Found, not fixed:** src/c.ts:1 typo")).toEqual([
      "src/c.ts:1 typo",
    ]);
    expect(
      parseFoundNotFixed("### Found, not fixed\nThe docs page is stale.\nSo is the README."),
    ).toEqual(["The docs page is stale. So is the README."]);
    expect(parseFoundNotFixed(`## Found, not fixed\n- src/a.ts:3 typo\n\n${FOOTER}`)).toEqual([
      "src/a.ts:3 typo",
    ]);
  });

  it("reads nothing when the body has no such section or it says none", () => {
    expect(parseFoundNotFixed("## Summary\nI found, not fixed, nothing.")).toEqual([]);
    expect(parseFoundNotFixed("## Found, not fixed\nNone.")).toEqual([]);
    expect(parseFoundNotFixed("## Found, not fixed\n\n## Deploy requirements\nnone")).toEqual([]);
    expect(parseFoundNotFixed("```\n## Found, not fixed\n- x\n```")).toEqual([]);
  });
});

describe("matchesGlob", () => {
  it.each([
    [".github/workflows/**", ".github/workflows/ci.yml", true],
    [".github/workflows/**", ".github/dependabot.yml", false],
    ["**/*.lock", "a/b/c.lock", true],
    ["**/*.lock", "c.lock", true],
    ["*.md", "docs/readme.md", true],
    ["src/*.ts", "src/a/b.ts", false],
    ["infra/?.tf", "infra/a.tf", true],
  ])("%s against %s is %s", (pattern, path, expected) => {
    expect(matchesGlob(pattern, path)).toBe(expected);
  });
});

function input(preset: PresetName, overrides: Partial<GateInput> = {}): GateInput {
  return {
    policy: PRESETS[preset],
    checks: "success",
    failedChecks: [],
    files: ["src/app.ts"],
    approvedAtHead: true,
    ownerApprovedAtHead: false,
    ...overrides,
  };
}

describe("decideMerge under each preset", () => {
  it.each<[PresetName, Partial<GateInput>, string]>([
    ["yolo", {}, "merge"],
    ["yolo", { approvedAtHead: false }, "escalate:lead"],
    ["yolo", { approvedAtHead: false, policy: { ...PRESETS.yolo, requireReview: false } }, "merge"],
    ["yolo", { files: [".github/workflows/ci.yml"] }, "merge"],
    ["yolo", { checks: "pending" }, "wait"],
    ["yolo", { checks: "failure", failedChecks: ["test"] }, "escalate:lead"],
    ["standard", {}, "merge"],
    ["standard", { checks: "none" }, "wait"],
    ["standard", { checks: "none", policy: { ...PRESETS.standard, allowNoChecks: true } }, "merge"],
    ["standard", { approvedAtHead: false }, "escalate:lead"],
    ["standard", { files: [".github/workflows/ci.yml"] }, "escalate:owner"],
    ["standard", { files: [".github/workflows/ci.yml"], ownerApprovedAtHead: true }, "merge"],
    ["standard", { checks: "failure", failedChecks: ["test"] }, "escalate:lead"],
    ["strict", {}, "escalate:owner"],
    ["strict", { ownerApprovedAtHead: true }, "merge"],
    ["strict", { approvedAtHead: false, ownerApprovedAtHead: true }, "escalate:lead"],
  ])("%s with %j: %s", (preset, overrides, expected) => {
    const decision = decideMerge(input(preset, overrides));
    expect(decision.action === "escalate" ? `escalate:${decision.to}` : decision.action).toBe(
      expected,
    );
  });

  it("does not let a commit status stand in for a required check run", () => {
    const policy = { ...PRESETS.standard, requiredChecks: ["ci"] };
    expect(decideMerge(input("standard", { policy, checkIds: ["status:ci"] })).action).toBe("wait");
    expect(decideMerge(input("standard", { policy, checkIds: ["check:ci"] })).action).toBe("merge");
    const statusPolicy = { ...PRESETS.standard, requiredChecks: ["status:deploy"] };
    expect(
      decideMerge(input("standard", { policy: statusPolicy, checkIds: ["status:deploy"] })).action,
    ).toBe("merge");
  });

  it("names the escalation path a PR touches", () => {
    const decision = decideMerge(
      input("standard", { files: ["a.ts", ".github/workflows/ci.yml"] }),
    );
    expect(decision).toEqual({
      action: "escalate",
      to: "owner",
      reason: "the PR touches an escalation path: .github/workflows/ci.yml",
    });
  });

  it("escalates to the owner when auto-merge is off", () => {
    const decision = decideMerge(
      input("standard", { policy: { ...PRESETS.standard, autoMerge: false } }),
    );
    expect(decision).toMatchObject({ action: "escalate", to: "owner" });
  });
});

describe("decideMerge for a task held for the owner", () => {
  const HELD = "the task is held for the owner's merge approval, whatever the project's policy";

  it.each<PresetName>(["strict", "standard", "yolo"])(
    "%s: a held task waits for the owner though its checks pass and its head is approved",
    (preset) => {
      expect(decideMerge(input(preset, { holdMerge: true }))).toEqual({
        action: "escalate",
        to: "owner",
        reason: HELD,
      });
    },
  );

  it.each<[PresetName, string]>([
    ["strict", "escalate:owner"],
    ["standard", "merge"],
    ["yolo", "merge"],
  ])("%s: a task that is not held follows the policy", (preset, expected) => {
    const decision = decideMerge(input(preset, { holdMerge: false }));
    expect(decision.action === "escalate" ? `escalate:${decision.to}` : decision.action).toBe(
      expected,
    );
    expect(decideMerge(input(preset, { holdMerge: false }))).toEqual(decideMerge(input(preset)));
  });

  it("merges a held task once the owner approves its head", () => {
    expect(decideMerge(input("yolo", { holdMerge: true, ownerApprovedAtHead: true }))).toEqual({
      action: "merge",
    });
  });

  it("still waits on checks and the review before it asks the owner", () => {
    expect(decideMerge(input("yolo", { holdMerge: true, checks: "pending" })).action).toBe("wait");
    expect(decideMerge(input("yolo", { holdMerge: true, approvedAtHead: false }))).toMatchObject({
      action: "escalate",
      to: "lead",
    });
  });
});

const NONE_BODY = "Closes #5.\n\n## Deploy requirements\n\nnone\n";
const FOOTER = "\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)";
const FOOTER_BODY = `## Summary\n\nFixes it.\n\n## Deploy requirements\nnone\n\n${FOOTER}\n`;

describe("parseDeployRequirements", () => {
  it.each([
    ["## Deploy requirements\n\nnone", "none"],
    ["## Deploy requirements\nNone.", "none"],
    ["### Deploy Requirements\n\n`none`\n\n## Tests\n\n- npm test passes", "none"],
    ["**Deploy requirements:** none", "none"],
    ["Deploy requirements: None", "none"],
    ["## Deploy requirements\n\n- none", "none"],
    ["Summary.\n\n## Tests\n\n- ok\n\n## Deploy requirements\n\nnone\n", "none"],
  ])("reads %j as none", (body, expected) => {
    expect(parseDeployRequirements(body).kind).toBe(expected);
  });

  it("reads none when a footer follows it, with or without a rule between", () => {
    expect(parseDeployRequirements(FOOTER_BODY)).toEqual({ kind: "none" });
    expect(parseDeployRequirements(`## Deploy requirements\nnone\n\n---\n\n${FOOTER}`)).toEqual({
      kind: "none",
    });
    expect(parseDeployRequirements(`## Deploy requirements\nnone\n---\n${FOOTER}`)).toEqual({
      kind: "none",
    });
    for (const rule of ["- - -", "* * *"]) {
      expect(
        parseDeployRequirements(`## Deploy requirements\nnone\n\n${rule}\n\n${FOOTER}`),
      ).toEqual({ kind: "none" });
    }
  });

  it("ends a list at a paragraph that is not indented under it", () => {
    const list = "## Deploy requirements\n\n- Run migration 0042\n- Set `CACHE_URL`\n";
    const items = { kind: "items", items: ["Run migration 0042", "Set `CACHE_URL`"] };
    expect(parseDeployRequirements(`${list}\n${FOOTER}`)).toEqual(items);
    expect(parseDeployRequirements(`${list}\n---\n\n${FOOTER}`)).toEqual(items);
    expect(parseDeployRequirements(`${list}---\n${FOOTER}`)).toEqual(items);
    expect(parseDeployRequirements(`${list}\n- - -\n\n${FOOTER}`)).toEqual(items);
    expect(parseDeployRequirements(`${list}* * *\n${FOOTER}`)).toEqual(items);
    expect(
      parseDeployRequirements("## Deploy requirements\n- Run migration 0042\n\n  before deploy"),
    ).toEqual({ kind: "items", items: ["Run migration 0042 before deploy"] });
    expect(
      parseDeployRequirements("## Deploy requirements\n- Run migration 0042\nbefore deploy"),
    ).toEqual({ kind: "items", items: ["Run migration 0042 before deploy"] });
  });

  it("lists each declared item, wherever the section sits in the body", () => {
    const body = [
      "## Summary",
      "",
      "Adds a cache.",
      "",
      "## Deploy requirements",
      "",
      "- New env var `CACHE_URL`, set before deploy",
      "* Run migration 0042",
      "  before the new code starts",
      "1. A Redis service the app connects to",
      "",
      "## Tests",
      "",
      "- unit tests",
    ].join("\n");
    expect(parseDeployRequirements(body)).toEqual({
      kind: "items",
      items: [
        "New env var `CACHE_URL`, set before deploy",
        "Run migration 0042 before the new code starts",
        "A Redis service the app connects to",
      ],
    });
  });

  it("tells a missing section from one it cannot read", () => {
    expect(parseDeployRequirements("Closes #5.\n\n## Tests\n\n- ok").kind).toBe("missing");
    expect(parseDeployRequirements("")).toEqual({ kind: "missing" });
    // A heading inside a code block is not the section.
    expect(parseDeployRequirements("```\n## Deploy requirements\nnone\n```").kind).toBe("missing");
    expect(parseDeployRequirements("## Deploy requirements\n\n## Tests\n- ok")).toEqual({
      kind: "unparseable",
      why: "it is empty",
    });
    expect(parseDeployRequirements("## Deploy requirements\n\nprobably nothing")).toEqual({
      kind: "unparseable",
      why: "it is neither none nor a list",
    });
    expect(
      parseDeployRequirements("## Deploy requirements\nnone\n\n## Deploy requirements\n- a"),
    ).toEqual({ kind: "unparseable", why: "the body has more than one" });
    expect(
      parseDeployRequirements(
        `## Deploy requirements\nnone\n\n## Deploy requirements\n- a\n\n${FOOTER}`,
      ),
    ).toEqual({ kind: "unparseable", why: "the body has more than one" });
    expect(
      parseDeployRequirements(`## Deploy requirements\nprobably nothing\n\n${FOOTER}`),
    ).toEqual({
      kind: "unparseable",
      why: "it is neither none nor a list",
    });
    expect(parseDeployRequirements(`## Deploy requirements\n\n- - -\n\n${FOOTER}`)).toEqual({
      kind: "unparseable",
      why: "it is neither none nor a list",
    });
    expect(parseDeployRequirements(`## Deploy requirements\n\n---\n\n${FOOTER}`)).toEqual({
      kind: "unparseable",
      why: "it is neither none nor a list",
    });
    expect(parseDeployRequirements("## Deploy requirements\nnone\nuntil the next release")).toEqual(
      {
        kind: "unparseable",
        why: "it is neither none nor a list",
      },
    );
    // A none that a list follows does not say which it means.
    expect(parseDeployRequirements("## Deploy requirements\nnone\n\n- Run migration 0042")).toEqual(
      {
        kind: "unparseable",
        why: "it is neither none nor a list",
      },
    );
    expect(parseDeployRequirements(`Closes #5.\n\n${FOOTER}`)).toEqual({ kind: "missing" });
  });
});

describe("decideMerge with deploy requirements", () => {
  it("merges a PR that declares none under standard when nothing else holds it back", () => {
    expect(decideMerge(input("standard", { body: NONE_BODY }))).toEqual({ action: "merge" });
  });

  it("sends a PR with declared requirements to the owner under standard, naming each", () => {
    const body = "## Deploy requirements\n\n- Set the `CACHE_URL` secret\n- Run migration 0042\n";
    expect(decideMerge(input("standard", { body }))).toEqual({
      action: "escalate",
      to: "owner",
      reason: "the PR declares deploy requirements: Set the `CACHE_URL` secret; Run migration 0042",
    });
    // The owner approving that head lets it merge.
    expect(decideMerge(input("standard", { body, ownerApprovedAtHead: true }))).toEqual({
      action: "merge",
    });
  });

  it("sends a PR without a readable section to the owner, saying why", () => {
    expect(decideMerge(input("standard", { body: "Closes #5." }))).toEqual({
      action: "escalate",
      to: "owner",
      reason: "the PR body has no Deploy requirements section",
    });
    expect(decideMerge(input("standard", { body: "## Deploy requirements\nmaybe" }))).toEqual({
      action: "escalate",
      to: "owner",
      reason: "the PR's Deploy requirements section cannot be read: it is neither none nor a list",
    });
  });

  it("merges a PR that declares none above a footer", () => {
    expect(decideMerge(input("standard", { body: FOOTER_BODY }))).toEqual({ action: "merge" });
  });

  it("keeps escalating on paths when the PR declares none", () => {
    expect(
      decideMerge(input("standard", { body: NONE_BODY, files: [".github/workflows/ci.yml"] })),
    ).toEqual({
      action: "escalate",
      to: "owner",
      reason: "the PR touches an escalation path: .github/workflows/ci.yml",
    });
  });

  it("leaves yolo and strict as they were", () => {
    const body = "## Deploy requirements\n\n- Run migration 0042";
    expect(decideMerge(input("yolo", { body }))).toEqual({ action: "merge" });
    expect(decideMerge(input("yolo", { body: "no section" }))).toEqual({ action: "merge" });
    expect(decideMerge(input("strict", { body }))).toEqual(decideMerge(input("strict")));
  });
});
