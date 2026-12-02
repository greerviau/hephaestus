import { describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  DEFAULT_FACTORY,
  normalizeConfig,
  t3ProjectTitle,
  validateConfig,
} from "../../src/config/document.js";
import {
  jobBackup,
  jobChoice,
  jobProvider,
  modelFor,
  namedProviders,
  providersInUse,
} from "../../src/config/jobs.js";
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

describe("roles", () => {
  it("refuses a role key that names no role, and keeps the roles it names as they are", () => {
    const config = sampleConfig() as unknown as { roles: Record<string, unknown> };
    config.roles.planner = { persona: "old", skills: [] };
    expect(problems(config)).toEqual(["roles.planner is not a role"]);
    const { communicator, ...others } = config.roles;
    expect(problems({ ...config, roles: { ...others, planner: communicator } })).toContain(
      "roles.planner is not a role",
    );
  });

  it("gives a role the config leaves out no instructions or skills of the owner's", () => {
    const config = sampleConfig() as unknown as { roles: Record<string, unknown> };
    delete config.roles.screener;

    const normalized = validateConfig(normalizeConfig(config));

    expect(normalized.roles.screener).toEqual({ persona: "", skills: [] });
    expect(normalized.roles.lead).toEqual({ persona: "Lead the work.", skills: [] });
  });
});

describe("skill files", () => {
  it("refuses a file whose path needs another file to be a folder", () => {
    const config = sampleConfig();
    config.skills.triage = { "SKILL.md": "x", "SKILL.md/notes.md": "y", "a/b/c.md": "z", a: "w" };

    expect(problems(config)).toEqual([
      'skills.triage."SKILL.md/notes.md" is inside "SKILL.md", which is a file, not a folder',
      'skills.triage."a/b/c.md" is inside "a", which is a file, not a folder',
    ]);
  });

  it("accepts files side by side in a folder, and names that only start alike", () => {
    const config = sampleConfig();
    config.skills.triage = {
      "SKILL.md": "x",
      "examples/good.md": "y",
      "examples/bad.md": "z",
      "examples-old/a.md": "w",
      example: "v",
    };

    expect(problems(config)).toEqual([]);
  });
});

describe("factory settings", () => {
  it("fills in the defaults for a config without them", () => {
    const rest: Partial<ReturnType<typeof sampleConfig>> = sampleConfig();
    delete rest.factory;
    expect((normalizeConfig(rest) as { factory: unknown }).factory).toEqual(DEFAULT_FACTORY);
  });

  it("keeps given limits and fills in the missing ones", () => {
    const config = { ...sampleConfig(), factory: { limits: { threads: 9 } } };
    expect(
      (normalizeConfig(config) as typeof DEFAULT_FACTORY & { factory: typeof DEFAULT_FACTORY })
        .factory.limits,
    ).toEqual({
      ...DEFAULT_FACTORY.limits,
      threads: 9,
    });
  });

  it("accepts a project that still sets openIssueCap, and drops the setting", () => {
    const config = sampleConfig() as unknown as {
      projects: Record<string, { policy: { preset: string; overrides: Record<string, unknown> } }>;
    };
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: { openIssueCap: 3, maxReviewRounds: 4 } },
    };
    expect(problems(config)).toEqual([]);
    const normalized = validateConfig(normalizeConfig(config));
    expect(normalized.projects["octo/app"]?.policy.overrides).toEqual({ maxReviewRounds: 4 });
  });

  it("rejects unknown thread skills, bad limits, and models without a name", () => {
    const config = sampleConfig();
    config.factory.threadSkills = ["missing"];
    config.factory.limits.threads = -1;
    config.factory.models.codex.model = "";
    expect(problems(config)).toEqual([
      "factory.models.codex.model must be a non-empty string",
      "factory.limits.threads must be a whole number of 0 or more",
      "factory.threadSkills names unknown skill missing",
    ]);
  });

  it("keeps the usage reserves from 0 to 100 percent and each shared account well formed", () => {
    expect(DEFAULT_FACTORY.limits).toMatchObject({
      reserveFiveHourPercent: 40,
      reserveWeeklyPercent: 25,
    });
    const config = sampleConfig();
    config.factory.limits.reserveFiveHourPercent = 101;
    config.factory.limits.reserveWeeklyPercent = 2.5;
    config.factory.accounts = {
      work: { provider: "claude", home: "/accounts/work", workers: ["w1"] },
      other: { provider: "gemini", home: "accounts", workers: [""] } as never,
    };
    expect(problems(config)).toEqual([
      "factory.limits.reserveFiveHourPercent must be a whole number from 0 to 100",
      "factory.limits.reserveWeeklyPercent must be a whole number from 0 to 100",
      'factory.accounts.other.provider must be "claude" or "codex"',
      "factory.accounts.other.home must be an absolute path on the Hephaestus host",
      "factory.accounts.other.workers must be a list of worker labels or environment ids",
    ]);
  });

  it("takes optional reserves of 0 to 100 percent on each shared account and worker", () => {
    expect(DEFAULT_FACTORY.workers).toEqual({});
    const config = sampleConfig();
    config.factory.accounts = {
      work: {
        provider: "claude",
        home: "/accounts/work",
        workers: ["w1"],
        reserveFiveHourPercent: 0,
        reserveWeeklyPercent: 100,
      },
      big: { provider: "codex", home: "/accounts/big", workers: [] },
    };
    config.factory.workers = { w1: { reserveWeeklyPercent: 10 }, "env-2": {} };
    expect(problems(config)).toEqual([]);

    config.factory.accounts.big = {
      provider: "codex",
      home: "/accounts/big",
      workers: [],
      reserveFiveHourPercent: -1,
      reserveWeeklyPercent: 101,
    };
    config.factory.workers = {
      w1: { reserveFiveHourPercent: 12.5, reserveWeeklyPercent: "10" as never },
      w2: { threads: 3 } as never,
      w3: 5 as never,
    };
    expect(problems(config)).toEqual([
      "factory.accounts.big.reserveFiveHourPercent must be a whole number from 0 to 100",
      "factory.accounts.big.reserveWeeklyPercent must be a whole number from 0 to 100",
      "factory.workers.w1.reserveFiveHourPercent must be a whole number from 0 to 100",
      "factory.workers.w1.reserveWeeklyPercent must be a whole number from 0 to 100",
      "factory.workers.w2.threads is not a setting",
      "factory.workers.w3 must be an object",
    ]);
  });

  it("takes optional reserves of 0 to 100 percent for each provider, by default and on a worker", () => {
    expect(DEFAULT_FACTORY.providerReserves).toEqual({});
    const config = sampleConfig();
    config.factory.providerReserves = {
      claude: { reserveFiveHourPercent: 0, reserveWeeklyPercent: 100 },
      codex: {},
    };
    config.factory.workers = {
      w1: { reserveWeeklyPercent: 10, claude: { reserveFiveHourPercent: 0 }, codex: {} },
    };
    expect(problems(config)).toEqual([]);

    config.factory.providerReserves = {
      claude: { reserveFiveHourPercent: 101, reserveWeeklyPercent: 2.5 },
      codex: { threads: 2 } as never,
      gemini: { reserveFiveHourPercent: 10 },
    } as never;
    config.factory.workers = {
      w1: { claude: { reserveFiveHourPercent: -1, reserveWeeklyPercent: "5" as never } },
      w2: { codex: 7 as never, gemini: { reserveWeeklyPercent: 10 } } as never,
    };
    expect(problems(config)).toEqual([
      "factory.providerReserves.claude.reserveFiveHourPercent must be a whole number from 0 to 100",
      "factory.providerReserves.claude.reserveWeeklyPercent must be a whole number from 0 to 100",
      "factory.providerReserves.codex.threads is not a setting",
      'factory.providerReserves.gemini is not a provider; use "claude" or "codex"',
      "factory.workers.w1.claude.reserveFiveHourPercent must be a whole number from 0 to 100",
      "factory.workers.w1.claude.reserveWeeklyPercent must be a whole number from 0 to 100",
      "factory.workers.w2.codex must be an object",
      "factory.workers.w2.gemini is not a setting",
    ]);

    config.factory.providerReserves = [] as never;
    config.factory.workers = {};
    expect(problems(config)).toEqual(["factory.providerReserves must be an object"]);
  });

  it("accepts a thread skill that exists", () => {
    const config = sampleConfig();
    config.factory.threadSkills = ["triage"];
    expect(problems(config)).toEqual([]);
  });
});

describe("coding model effort", () => {
  it("accepts a config with no effort, as configs from before effort have", () => {
    const config = sampleConfig();
    config.factory.models.codex = { model: "gpt-6.2-sol", options: { effort: "high" } };
    expect(problems(config)).toEqual([]);
    expect(validateConfig(normalizeConfig(config)).factory.models.claude.effort).toBeUndefined();
  });

  it("accepts each provider's own levels", () => {
    const config = sampleConfig();
    config.factory.models.claude.effort = "ultrathink";
    config.factory.models.codex.effort = "ultra";
    config.factory.setup = { instanceId: "codex", model: "gpt-6.2-sol", effort: "xhigh" };
    expect(problems(config)).toEqual([]);
  });

  it("refuses a level the role's provider does not offer, naming the ones it does", () => {
    const config = sampleConfig();
    config.factory.models.claude.effort = "ultra";
    config.factory.models.codex.effort = "ultrathink";
    config.factory.setup.effort = "extreme";
    expect(problems(config)).toEqual([
      'factory.models.claude.effort must be one of low, medium, high, xhigh, max, ultrathink for Claude, not "ultra"',
      'factory.models.codex.effort must be one of low, medium, high, xhigh, max, ultra for Codex, not "ultrathink"',
      'factory.setup.effort must be one of low, medium, high, xhigh, max, ultrathink for Claude, not "extreme"',
    ]);
  });

  it("refuses effort for a housekeeping instance whose provider is not known", () => {
    const config = sampleConfig();
    config.factory.setup = { instanceId: "myCursor", model: "m", effort: "high" };
    expect(problems(config)).toEqual([
      "factory.setup.effort can only be set for a Claude or Codex provider instance",
    ]);
    delete config.factory.setup.effort;
    expect(problems(config)).toEqual([]);
  });

  it("refuses effort set both as effort and as the provider's effort option", () => {
    const config = sampleConfig();
    config.factory.models.codex = {
      model: "gpt-6.2-sol",
      effort: "high",
      options: { reasoningEffort: "low" },
    };
    expect(problems(config)).toEqual([
      "factory.models.codex sets effort twice: remove options.reasoningEffort or effort",
    ]);
  });
});

describe("coding job providers", () => {
  it("reads a config without providers as Implement on Claude and Review on Codex", () => {
    const config = validateConfig(normalizeConfig(sampleConfig()));
    expect(jobProvider(config.factory, "implement")).toBe("claude");
    expect(jobProvider(config.factory, "review")).toBe("codex");
    expect(providersInUse(config.factory)).toEqual(["claude", "codex"]);
  });

  it.each([
    ["Claude", "claude", "claude-sonnet-5-5"],
    ["Codex", "codex", "gpt-6.2-sol"],
  ] as const)(
    "runs both jobs left on their defaults on %s when only it is signed in, with the model chosen for it",
    (_name, provider, model) => {
      const config = validateConfig(normalizeConfig(sampleConfig()));
      for (const job of ["implement", "review"] as const) {
        expect(jobProvider(config.factory, job, [provider])).toBe(provider);
        expect(modelFor(config.factory, job, provider)).toEqual({ model });
      }
      // With both or neither signed in, the jobs keep their own providers.
      for (const signedIn of [["claude", "codex"] as const, [] as const]) {
        expect(jobProvider(config.factory, "implement", signedIn)).toBe("claude");
        expect(jobProvider(config.factory, "review", signedIn)).toBe("codex");
      }
    },
  );

  it("keeps a job on the provider it names whatever is signed in", () => {
    const config = sampleConfig();
    config.factory.models.codex = { ...config.factory.models.codex, provider: "codex" };
    expect(jobProvider(config.factory, "review", ["claude"])).toBe("codex");
    expect(jobProvider(config.factory, "implement", ["claude"])).toBe("claude");
    expect(namedProviders(config.factory)).toEqual(["codex"]);
  });

  it.each(["claude", "codex"] as const)("accepts both jobs on %s alone", (provider) => {
    const config = sampleConfig();
    const effort = provider === "claude" ? "ultrathink" : "ultra";
    config.factory.models.claude = { model: "m1", provider, effort };
    config.factory.models.codex = { model: "m2", provider, effort };
    expect(problems(config)).toEqual([]);
    expect(providersInUse(config.factory)).toEqual([provider]);
    expect(jobChoice(config.factory, "review")).toEqual({ model: "m2", effort });
  });

  it("checks a job's effort against the provider it names, and refuses an unknown provider", () => {
    const config = sampleConfig();
    config.factory.models.codex = { model: "m", provider: "claude", effort: "ultra" };
    expect(problems(config)).toEqual([
      'factory.models.codex.effort must be one of low, medium, high, xhigh, max, ultrathink for Claude, not "ultra"',
    ]);
    config.factory.models.codex = { model: "m", provider: "gemini" as "claude" };
    expect(problems(config)).toEqual(['factory.models.codex.provider must be "claude" or "codex"']);
  });

  it("accepts a backup model on either provider, and leaves it out of the job's own choice", () => {
    const config = sampleConfig();
    config.factory.models.claude = {
      model: "claude-opus-5-5",
      effort: "high",
      backup: { provider: "codex", model: "gpt-6.2-sol", effort: "ultra" },
    };
    config.factory.models.codex = {
      model: "gpt-6.2-sol",
      backup: { provider: "codex", model: "gpt-6.2-mini" },
    };
    expect(problems(config)).toEqual([]);
    expect(jobChoice(config.factory, "implement")).toEqual({
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(jobBackup(config.factory, "implement")).toEqual({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "ultra",
    });
    expect(jobBackup(config.factory, "review")).toEqual({
      provider: "codex",
      model: "gpt-6.2-mini",
    });
    expect(jobBackup(sampleConfig().factory, "implement")).toBeUndefined();
  });

  it("refuses a backup without a known provider or a model, with the wrong effort, or the same as the job's own", () => {
    const config = sampleConfig();
    config.factory.models.claude = {
      model: "claude-opus-5-5",
      backup: { provider: "gemini" as "codex", model: "" },
    };
    config.factory.models.codex = {
      model: "gpt-6.2-sol",
      backup: { provider: "claude", model: "claude-sonnet-5-5", effort: "ultra" },
    };
    expect(problems(config)).toEqual([
      "factory.models.claude.backup.model must be a non-empty string",
      'factory.models.claude.backup.provider must be "claude" or "codex"',
      'factory.models.codex.backup.effort must be one of low, medium, high, xhigh, max, ultrathink for Claude, not "ultra"',
    ]);
    config.factory.models.claude = {
      model: "claude-opus-5-5",
      backup: { provider: "claude", model: "claude-opus-5-5", effort: "low" },
    };
    config.factory.models.codex = { model: "gpt-6.2-sol" };
    expect(problems(config)).toEqual([
      "factory.models.claude.backup must name another provider or model than the job's own",
    ]);
  });

  it("gives a provider no job uses its default model, and a moved job's provider the other job's", () => {
    const config = sampleConfig();
    config.factory.models.claude = { model: "claude-opus-5-5", provider: "claude" };
    config.factory.models.codex = { model: "claude-haiku-5-5", provider: "claude" };
    expect(modelFor(config.factory, "review", "claude")).toEqual({ model: "claude-haiku-5-5" });
    // A review that began on Codex before the job moved keeps a Codex model.
    expect(modelFor(config.factory, "review", "codex")).toEqual({
      model: DEFAULT_FACTORY.models.codex.model,
    });
  });
});

describe("project skills", () => {
  it("loads a config whose projects name no skills, and accepts skills that exist", () => {
    const config = sampleConfig();
    expect(problems(config)).toEqual([]);
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage"],
    };
    expect(problems(config)).toEqual([]);
  });

  it("refuses a project skill that is not in skills, and a list that is not names", () => {
    const config = sampleConfig();
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      skills: ["triage", "missing"],
    };
    config.projects["octo/lib"] = {
      policy: { preset: "standard", overrides: {} },
      skills: "triage" as never,
    };
    expect(problems(config)).toEqual([
      "projects.octo/lib.skills must be a list of skill names",
      "projects.octo/app.skills names unknown skill missing",
    ]);
  });
});

describe("project T3 titles", () => {
  it("gives same-named repos of different owners different default titles", () => {
    expect(t3ProjectTitle("octo/app", undefined)).toBe("factory/octo/app");
    expect(t3ProjectTitle("other/app", undefined)).toBe("factory/other/app");
  });

  it("accepts a title of text up to the limit and refuses a longer one or one that is not text", () => {
    const config = sampleConfig();
    config.projects["octo/app"] = {
      policy: { preset: "standard", overrides: {} },
      t3Title: "a".repeat(200),
    };
    config.projects["octo/site"] = {
      policy: { preset: "standard", overrides: {} },
      t3Title: "a".repeat(201),
    };
    config.projects["octo/lib"] = {
      policy: { preset: "standard", overrides: {} },
      t3Title: 7 as never,
    };
    expect(problems(config)).toEqual([
      "projects.octo/site.t3Title must be text of at most 200 characters",
      "projects.octo/lib.t3Title must be text of at most 200 characters",
    ]);
  });
});

describe("cron jobs", () => {
  it("accepts a job turned off, and refuses an on switch that is not true or false", () => {
    const config = sampleConfig();
    config.roles.improver.cron = [
      { name: "nightly", schedule: "30 2 * * *", prompt: "Improve.", enabled: false },
    ];
    expect(problems(config)).toEqual([]);

    (config.roles.improver.cron[0] as unknown as Record<string, unknown>).enabled = "no";
    expect(problems(config)).toEqual(["roles.improver.cron[0].enabled must be true or false"]);
  });
});
