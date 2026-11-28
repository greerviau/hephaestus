import { describe, expect, it } from "vitest";
import { PRESET_NAMES, PRESETS, resolvePolicy } from "../../src/config/policy.js";

describe("policy presets", () => {
  it("yolo auto-merges on green checks and a review, with no escalation paths", () => {
    expect(resolvePolicy({ preset: "yolo", overrides: {} })).toEqual({
      autoMerge: true,
      requireReview: true,
      ownerApprovesEveryMerge: false,
      escalationPaths: [],
      escalateDeployRequirements: false,
      maxReviewRounds: 2,
      openIssueCap: 5,
      autoRevert: true,
      allowNoChecks: false,
      requiredChecks: [],
    });
  });

  it("standard needs a cross-provider review and honours escalation paths", () => {
    expect(resolvePolicy({ preset: "standard", overrides: {} })).toEqual({
      autoMerge: true,
      requireReview: true,
      ownerApprovesEveryMerge: false,
      escalationPaths: [".github/workflows/**"],
      escalateDeployRequirements: true,
      maxReviewRounds: 2,
      openIssueCap: 5,
      autoRevert: true,
      allowNoChecks: false,
      requiredChecks: [],
    });
  });

  it("strict makes every merge wait for the owner", () => {
    const strict = resolvePolicy({ preset: "strict", overrides: {} });

    expect(strict.ownerApprovesEveryMerge).toBe(true);
    expect(strict.autoMerge).toBe(false);
    expect(strict.autoRevert).toBe(true);
    expect(strict.escalateDeployRequirements).toBe(false);
  });

  it.each(PRESET_NAMES)("%s requires a review by default", (preset) => {
    expect(resolvePolicy({ preset, overrides: {} }).requireReview).toBe(true);
  });

  it.each(PRESET_NAMES)("%s lets a project turn review off", (preset) => {
    expect(resolvePolicy({ preset, overrides: { requireReview: false } }).requireReview).toBe(
      false,
    );
  });

  it("applies a project override to its own setting only", () => {
    const resolved = resolvePolicy({ preset: "standard", overrides: { maxReviewRounds: 4 } });

    expect(resolved).toEqual({ ...PRESETS.standard, maxReviewRounds: 4 });
  });
});

describe("PRESET_NAMES", () => {
  it("lists the presets from most to least strict", () => {
    expect(PRESET_NAMES).toEqual(["strict", "standard", "yolo"]);
  });
});
