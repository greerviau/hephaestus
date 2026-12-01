import { describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  normalizeConfig,
  validateConfig,
} from "../../src/config/document.js";
import {
  DEFAULT_RESEARCH,
  allowlistEntryFor,
  researchSettings,
} from "../../src/config/research.js";
import { sampleConfig } from "./fixtures.js";

function problems(value: unknown): string[] {
  try {
    validateConfig(normalizeConfig(value));
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.problems;
    throw error;
  }
  return [];
}

describe("research settings", () => {
  it("validates a config without research unchanged, and reads it as off", () => {
    const config = sampleConfig();
    const before = structuredClone(config);

    expect(problems(config)).toEqual([]);
    const normalized = validateConfig(normalizeConfig(config));
    expect(normalized).toEqual(before);
    expect(normalized.factory.research).toBeUndefined();
    expect(researchSettings(normalized.factory.research)).toEqual(DEFAULT_RESEARCH);
    expect(DEFAULT_RESEARCH.access).toBe("off");
    expect(DEFAULT_RESEARCH.sendPrivateContent).toBe(false);
  });

  it("accepts each level, an allowlist of domains, and caps", () => {
    for (const access of ["off", "allowlist", "read-only", "open"] as const) {
      const config = sampleConfig();
      config.factory.research = {
        access,
        allowlist: ["github.com", "docs.python.org"],
        fetchesPerConversation: 5,
        fetchesPerDay: 0,
        sendPrivateContent: true,
      };
      expect(problems(config), access).toEqual([]);
    }
  });

  it("fills in what a research config leaves out", () => {
    expect(researchSettings({ access: "open" })).toEqual({ ...DEFAULT_RESEARCH, access: "open" });
  });

  it("refuses an unknown level, a bad domain, bad caps, and unknown keys", () => {
    const config = sampleConfig() as unknown as { factory: Record<string, unknown> };
    config.factory.research = {
      access: "everything",
      allowlist: ["GitHub.com", "https://example.com", "localhost", 3],
      fetchesPerConversation: -1,
      fetchesPerDay: 1.5,
      sendPrivateContent: "yes",
      engine: "x",
    };
    expect(problems(config)).toEqual([
      "factory.research.engine is not a research setting",
      "factory.research.access must be one of off, allowlist, read-only, open",
      'factory.research.allowlist holds "GitHub.com", which is not a lower-case domain such as github.com',
      'factory.research.allowlist holds "https://example.com", which is not a lower-case domain such as github.com',
      'factory.research.allowlist holds "localhost", which is not a lower-case domain such as github.com',
      "factory.research.allowlist holds 3, which is not a lower-case domain such as github.com",
      "factory.research.fetchesPerConversation must be a whole number of 0 or more",
      "factory.research.fetchesPerDay must be a whole number of 0 or more",
      "factory.research.sendPrivateContent must be true or false",
    ]);
  });
});

describe("allowlistEntryFor", () => {
  it("matches the domain and its subdomains, and nothing that only ends alike", () => {
    const list = ["github.com"];
    expect(allowlistEntryFor("github.com", list)).toBe("github.com");
    expect(allowlistEntryFor("api.github.com", list)).toBe("github.com");
    expect(allowlistEntryFor("API.GitHub.com.", list)).toBe("github.com");
    expect(allowlistEntryFor("notgithub.com", list)).toBeUndefined();
    expect(allowlistEntryFor("githubusercontent.com", list)).toBeUndefined();
    expect(allowlistEntryFor("github.com.evil.example", list)).toBeUndefined();
  });

  it("does not let a subdomain entry cover its parent", () => {
    expect(allowlistEntryFor("python.org", ["docs.python.org"])).toBeUndefined();
  });
});
