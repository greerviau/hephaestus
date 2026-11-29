/** The presets from most to least strict, the order every list of them uses. */
export const PRESET_NAMES = ["strict", "standard", "yolo"] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

export interface PolicySettings {
  /** Hephaestus merges a PR itself once the gates pass. */
  autoMerge: boolean;
  /** An approving review by the Review job on the head commit is required. */
  requireReview: boolean;
  /** Every merge waits for the owner. */
  ownerApprovesEveryMerge: boolean;
  /** A PR touching a matching path needs the owner before it merges. */
  escalationPaths: string[];
  /** A PR whose Deploy requirements section lists an item, or is missing or unreadable, needs the owner. */
  escalateDeployRequirements: boolean;
  maxReviewRounds: number;
  /** Hephaestus reverts a factory merge whose checks fail on the default branch. */
  autoRevert: boolean;
  /** A PR may merge with no checks at all, for a repo without CI. */
  allowNoChecks: boolean;
  /** Checks that must have passed on a PR's head, by name, besides every check that ran. */
  requiredChecks: string[];
}

export const POLICY_SETTING_NAMES = [
  "autoMerge",
  "requireReview",
  "ownerApprovesEveryMerge",
  "escalationPaths",
  "escalateDeployRequirements",
  "maxReviewRounds",
  "autoRevert",
  "allowNoChecks",
  "requiredChecks",
] as const satisfies readonly (keyof PolicySettings)[];

export interface Policy {
  preset: PresetName;
  overrides: Partial<PolicySettings>;
}

const COMMON = {
  maxReviewRounds: 2,
  autoRevert: true,
  allowNoChecks: false,
  requiredChecks: [] as string[],
};

export const PRESETS: Record<PresetName, PolicySettings> = {
  strict: {
    ...COMMON,
    autoMerge: false,
    requireReview: true,
    ownerApprovesEveryMerge: true,
    escalationPaths: [".github/workflows/**"],
    // Every merge already waits for the owner.
    escalateDeployRequirements: false,
  },
  standard: {
    ...COMMON,
    autoMerge: true,
    requireReview: true,
    ownerApprovesEveryMerge: false,
    escalationPaths: [".github/workflows/**"],
    escalateDeployRequirements: true,
  },
  yolo: {
    ...COMMON,
    autoMerge: true,
    requireReview: true,
    ownerApprovesEveryMerge: false,
    escalationPaths: [],
    escalateDeployRequirements: false,
  },
};

/** Policy settings earlier versions had, which a config may still set and which are ignored. */
export const RETIRED_POLICY_SETTINGS: readonly string[] = ["openIssueCap"];

/** The preset's settings with the project's overrides applied on top. */
export function resolvePolicy(policy: Policy): PolicySettings {
  return { ...structuredClone(PRESETS[policy.preset]), ...structuredClone(policy.overrides) };
}
