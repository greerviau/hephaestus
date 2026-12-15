import { PROVIDERS, effortProblem, providerOfInstance, type EffortProvider } from "./effort.js";
import { POLICY_SETTING_NAMES, PRESET_NAMES, type Policy } from "./policy.js";
import { metricsProblems, type MetricsConfig } from "./metrics.js";
import { researchProblems, type ResearchConfig } from "./research.js";
import { resourceAlertsProblems, type ResourceAlertsConfig } from "./resource-alerts.js";
import { auditsProblems, type AuditConfig } from "./audit.js";

export const ROLE_NAMES = ["communicator", "lead", "improver", "screener", "auditor"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** What each role is for, as the config pages describe it; the tools each role has are `ROLE_TOOLS`. */
export const ROLES: Record<
  RoleName,
  { title: string; job: string; does: string; startedBy: string }
> = {
  communicator: {
    title: "Communicator",
    job: "chat",
    does: "Answers the owner in chat, turns requests into GitHub issues on factory projects, and makes the changes the owner agrees to.",
    startedBy: "a chat message",
  },
  lead: {
    title: "Lead",
    job: "task planning",
    does: "Queues, defers, and briefs admitted tasks, and handles escalations.",
    startedBy: "an admitted or returned task, or an escalation",
  },
  improver: {
    title: "Improver",
    job: "self-improvement",
    does: "Reads the day's factory threads and proposes config changes.",
    startedBy: "the nightly job",
  },
  screener: {
    title: "Screener",
    job: "issue screening",
    does: "Reads each outside issue and audit finding with its project's docs and code, and suggests admitting it, rejecting it, or asking its author for detail. It only reads; the owner decides.",
    startedBy: "Hephaestus, for one outside issue or audit finding at a time",
  },
  auditor: {
    title: "Auditor",
    job: "audits",
    does: "Runs one audit of a project at a time: checks the project's default branch against the audit's goal, and files each finding that meets its evidence bar as an issue that waits for the owner on Triage or, by its audit's admission, becomes a task. It only reads the code.",
    startedBy: "Hephaestus, on the schedule of each audit the owner turns on",
  },
};

export interface RoleConfig {
  /** The owner's instructions for the role, which its Hermes profile gets after the shipped ones. */
  persona: string;
  /** Names of skills in `FactoryConfig.skills` that the role loads. */
  skills: string[];
  /** Scheduled jobs for the role's Hermes profile. */
  cron?: CronJob[];
}

export interface CronJob {
  /** Unique within the role; Hephaestus names the Hermes job `hephaestus-<name>`. */
  name: string;
  /** A Hermes schedule: a cron expression, or forms such as `every 2h`. */
  schedule: string;
  prompt: string;
  /** False keeps the job in the config but out of Hermes. Absent means on. */
  enabled?: boolean;
}

export interface ProjectConfig {
  policy: Policy;
  /**
   * Names of skills in `FactoryConfig.skills` that factory threads for this project load, besides
   * `FactorySettings.threadSkills`. Absent means none.
   */
  skills?: string[];
  /**
   * The title a worker's T3 lists the project's factory clone under, set when the clone is
   * registered. Absent or blank means `t3ProjectTitle`'s default.
   */
  t3Title?: string;
  /** The project's audits, each run on its own schedule. Absent means none. */
  audits?: AuditConfig[];
}

export interface ModelChoice {
  model: string;
  /** Provider options such as `effort`, by T3 option id. */
  options?: Record<string, string | boolean>;
  /** The effort level the provider runs at, from `EFFORT` in effort.ts. Absent leaves the model's default. */
  effort?: string;
}

/**
 * A coding job's model choice. `provider` names the factory instance the job runs on; absent
 * means the provider its slot in `FactorySettings.models` is named after, as configs saved
 * before a job could choose its provider expect.
 */
export interface JobModelChoice extends ModelChoice {
  provider?: EffortProvider;
  /**
   * The model a thread of the job moves to when its own model stops on a usage limit, and a new
   * thread starts on while the job's own account is below its usage reserve.
   */
  backup?: BackupModelChoice;
}

/** A coding job's backup: a model on the factory instance of `provider`. */
export interface BackupModelChoice extends ModelChoice {
  provider: EffortProvider;
}

/** How Hephaestus runs factory threads and the setup threads on each worker. */
export interface FactorySettings {
  /** Names of skills in `FactoryConfig.skills` that factory threads load. */
  threadSkills: string[];
  /**
   * The model each coding job runs: `claude` is the Implement job and `codex` the Review job.
   * The slots keep the names of the providers the jobs were tied to before either could choose
   * its own, so saved configs read the same. Both jobs may use the same provider.
   */
  models: { claude: JobModelChoice; codex: JobModelChoice };
  /** The owner is told about an admitted task the lead has neither queued nor deferred after this many minutes; 0 never tells. */
  triageAlertMinutes: number;
  /** Whether the screener suggests a verdict for each outside issue and audit finding on the Triage page. */
  suggestions: boolean;
  /**
   * The model setup threads run on a worker's factory instance of its provider. The instance runs
   * only a worker's first deploy and first sign-in, before any factory instance can run them.
   */
  setup: ModelChoice & { instanceId: string };
  limits: {
    /**
     * Tasks in progress per worker, from Implementing through Validating, or with the lead.
     * A task waiting on the owner does not count.
     */
    tasksPerWorker: number;
    /** Running factory threads per worker. */
    threadsPerWorker: number;
    /** Running factory threads across all workers. */
    threads: number;
    /** Factory threads started per UTC day. */
    startsPerDay: number;
    /** No new thread starts on an account with less than this percent of its 5-hour window left. */
    reserveFiveHourPercent: number;
    /** No new thread starts on an account with less than this percent of a weekly window left. */
    reserveWeeklyPercent: number;
  };
  /** The chat agent's internet research. Absent means research is off. */
  research?: ResearchConfig;
  /** Disk, memory, and load average thresholds that alert the owner. Absent means the defaults. */
  resourceAlerts?: ResourceAlertsConfig;
  /** How often the host's and workers' resource use is sampled and how long samples are kept. Absent means the defaults. */
  metrics?: MetricsConfig;
  /**
   * The Claude and Codex accounts factory threads share with the owner, by name. Hephaestus reads
   * each one's usage on the Hephaestus host and holds new threads on the workers mapped to it.
   */
  accounts: Record<string, UsageAccount>;
  /** Default usage reserves of every account and worker of one provider, which come before `limits`. */
  providerReserves: Partial<Record<UsageProvider, UsageReserves>>;
  /**
   * Usage reserves of single workers, keyed by worker label or environment id. A worker's value
   * for one provider comes first, then its value for both, then its shared account's, then the
   * provider's default in `providerReserves`, then `limits`.
   */
  workers: Record<string, WorkerReserves>;
}

export type UsageProvider = "claude" | "codex";

export const USAGE_PROVIDERS = ["claude", "codex"] as const satisfies readonly UsageProvider[];

/** Reserves that take the place of `limits` for one account or worker; an unset one falls through. */
export interface UsageReserves {
  reserveFiveHourPercent?: number;
  reserveWeeklyPercent?: number;
}

/** A worker's reserves for both providers, and for each provider on its own. */
export interface WorkerReserves extends UsageReserves {
  claude?: UsageReserves;
  codex?: UsageReserves;
}

export interface UsageAccount extends UsageReserves {
  provider: UsageProvider;
  /**
   * The folder on the Hephaestus host that holds the account's sign-in: a Claude config folder with
   * `.credentials.json`, or a CODEX_HOME.
   */
  home: string;
  /** The workers, by label or environment id, whose factory instance of `provider` uses the account. */
  workers: string[];
}

const RESERVE_NAMES = ["reserveFiveHourPercent", "reserveWeeklyPercent"] as const;

export const DEFAULT_FACTORY: FactorySettings = {
  threadSkills: [],
  triageAlertMinutes: 30,
  suggestions: true,
  models: { claude: { model: "claude-sonnet-5-5" }, codex: { model: "gpt-6.2-sol" } },
  setup: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
  limits: {
    tasksPerWorker: 2,
    threadsPerWorker: 2,
    threads: 4,
    startsPerDay: 40,
    reserveFiveHourPercent: 40,
    reserveWeeklyPercent: 25,
  },
  accounts: {},
  providerReserves: {},
  workers: {},
};

/** The whole factory config. A config version is one snapshot of it. */
export interface FactoryConfig {
  factory: FactorySettings;
  /** Keyed by GitHub `owner/repo`. */
  projects: Record<string, ProjectConfig>;
  roles: Record<RoleName, RoleConfig>;
  /** Instruction files for factory threads, keyed by name. */
  instructions: Record<string, string>;
  /** Skills keyed by name, each a map from relative file path to text content. */
  skills: Record<string, Record<string, string>>;
}

/** A repo's name as the factory compares it: GitHub ignores the case of a repo's name. */
export function repoKey(repo: string): string {
  return repo.toLowerCase();
}

/** Whether two spellings name the same repo. */
export function sameRepo(a: string, b: string): boolean {
  return repoKey(a) === repoKey(b);
}

/**
 * A project's config by repo. GitHub repo names are not case-sensitive, so a
 * task or issue recorded under another casing still finds its project.
 */
export function projectFor(
  projects: Record<string, ProjectConfig> | undefined,
  repo: string,
): ProjectConfig | undefined {
  const key = projectKey(projects, repo);
  return key === undefined ? undefined : projects?.[key];
}

/** The config's own spelling of a project's repo, found without regard to case. */
export function projectKey(
  projects: Record<string, ProjectConfig> | undefined,
  repo: string,
): string | undefined {
  if (projects === undefined) return undefined;
  if (projects[repo] !== undefined) return repo;
  return Object.keys(projects).find((name) => sameRepo(name, repo));
}

/** The longest `ProjectConfig.t3Title`, in characters. */
export const MAX_T3_TITLE = 200;

/**
 * The title a new factory clone of `repo` is registered under in T3. The default keeps the
 * owner, so it differs from the owner's own project of the repo and from a same-named repo.
 */
export function t3ProjectTitle(repo: string, project: ProjectConfig | undefined): string {
  const title = project?.t3Title?.trim() ?? "";
  return title === "" ? `factory/${repo}` : title;
}

/**
 * The folder a worker keeps a project's factory clone and skills under: the repo as
 * `owner__repo`, in lower case, since GitHub repo names are not case-sensitive.
 */
export function projectFolder(repo: string): string {
  return repoKey(repo).replace("/", "__");
}

export class ConfigValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid config: ${problems.join("; ")}`);
  }
}

/** How a project is named in the config: owner/repo. */
export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** The largest config, in UTF-8 bytes of JSON, that a version may hold; the JSON editor on Config can save any config up to this size. */
export const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const UNSAFE_SEGMENT = /[\\\u0000-\u001f\u007f]/;

/** A path inside a skill folder: `/`-separated, with no empty, `.`, or `..` segments, backslashes, or control characters. */
export function isSafeRelativePath(path: string): boolean {
  return path
    .split("/")
    .every(
      (segment) =>
        segment !== "" && segment !== "." && segment !== ".." && !UNSAFE_SEGMENT.test(segment),
    );
}

/**
 * Each path in `paths` that lies inside another path of the list, with that
 * other path. A skill is written to disk as a folder, where one name cannot
 * be both a file and a folder.
 */
export function pathsInsideFiles(paths: readonly string[]): [path: string, file: string][] {
  const all = new Set(paths);
  const found: [string, string][] = [];
  for (const path of paths) {
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      const above = segments.slice(0, depth).join("/");
      if (all.has(above)) found.push([path, above]);
    }
  }
  return found;
}

/** What the config says about a skill file that lies inside another file. */
export function insideFileProblem(skill: string, path: string, file: string): string {
  return `skills.${skill}.${JSON.stringify(path)} is inside ${JSON.stringify(file)}, which is a file, not a folder`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fills in what a config may leave out: the factory settings' defaults, an
 * empty entry for each role, and for each project the `standard` preset and an empty overrides map. It also
 * drops policy settings Hephaestus no longer has, so an older config still loads.
 */
export function normalizeConfig(value: unknown): unknown {
  if (!isRecord(value)) return value;
  // Only what is missing gets its default; a value of the wrong type stays for validation to refuse.
  if (value.factory !== undefined && !isRecord(value.factory)) return value;
  const factory = value.factory ?? {};
  if (factory.limits !== undefined && !isRecord(factory.limits)) return value;
  const limits = factory.limits ?? {};
  value = {
    ...value,
    factory: {
      ...structuredClone(DEFAULT_FACTORY),
      ...factory,
      limits: { ...DEFAULT_FACTORY.limits, ...limits },
    },
  };
  // A role a config leaves out, such as one added after the config was saved, starts with no
  // instructions or skills of the owner's.
  if (isRecord(value) && isRecord(value.roles)) {
    value = {
      ...value,
      roles: {
        ...Object.fromEntries(ROLE_NAMES.map((name) => [name, { persona: "", skills: [] }])),
        ...value.roles,
      },
    };
  }
  if (!isRecord(value) || !isRecord(value.projects)) return value;
  const projects: Record<string, unknown> = {};
  for (const [repo, project] of Object.entries(value.projects)) {
    if (!isRecord(project)) {
      projects[repo] = project;
      continue;
    }
    const policy = isRecord(project.policy) ? project.policy : {};
    projects[repo] = {
      ...project,
      policy: { preset: "standard", ...policy, overrides: policy.overrides ?? {} },
    };
  }
  return { ...value, projects };
}

/** Checks that a value is a FactoryConfig and returns it typed. */
export function validateConfig(value: unknown): FactoryConfig {
  const problems: string[] = [];
  const object = (path: string, v: unknown): Record<string, unknown> | undefined => {
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
    problems.push(`${path} must be an object`);
    return undefined;
  };
  const string = (path: string, v: unknown): void => {
    if (typeof v !== "string") problems.push(`${path} must be a string`);
  };

  const root = object("config", value);
  if (root === undefined) throw new ConfigValidationError(problems);
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_CONFIG_BYTES) {
    throw new ConfigValidationError([
      `the config is too large: at most ${String(MAX_CONFIG_BYTES / 1024 / 1024)} MB as JSON`,
    ]);
  }
  for (const key of Object.keys(root)) {
    if (!["factory", "projects", "roles", "instructions", "skills"].includes(key)) {
      problems.push(`config.${key} is not a config section`);
    }
  }

  const factory = object("factory", root.factory);
  if (factory !== undefined) {
    const model = (
      path: string,
      v: unknown,
      provider: (choice: Record<string, unknown>) => EffortProvider | undefined,
    ): Record<string, unknown> | undefined => {
      const choice = object(path, v);
      if (choice === undefined) return undefined;
      const effort = effortProblem(path, choice.effort, provider(choice), choice.options);
      if (effort !== undefined) problems.push(effort);
      if (typeof choice.model !== "string" || choice.model === "") {
        problems.push(`${path}.model must be a non-empty string`);
      }
      if (choice.options !== undefined) {
        const options = object(`${path}.options`, choice.options) ?? {};
        for (const [id, option] of Object.entries(options)) {
          if (typeof option !== "string" && typeof option !== "boolean") {
            problems.push(`${path}.options.${id} must be a string or true or false`);
          }
        }
      }
      return choice;
    };
    const models = object("factory.models", factory.models);
    if (models !== undefined) {
      for (const slot of ["claude", "codex"] as const) {
        const path = `factory.models.${slot}`;
        const choice = model(path, models[slot], (choice) =>
          choice.provider === undefined ? slot : asEffortProvider(choice.provider),
        );
        if (choice?.provider !== undefined && asEffortProvider(choice.provider) === undefined) {
          problems.push(`${path}.provider must be "claude" or "codex"`);
        }
        const backup =
          choice?.backup === undefined
            ? undefined
            : model(`${path}.backup`, choice.backup, (backup) => asEffortProvider(backup.provider));
        if (backup !== undefined) {
          if (asEffortProvider(backup.provider) === undefined) {
            problems.push(`${path}.backup.provider must be "claude" or "codex"`);
          } else if (
            backup.provider === (choice?.provider ?? slot) &&
            backup.model === choice?.model
          ) {
            problems.push(`${path}.backup must name another provider or model than the job's own`);
          }
        }
      }
    }
    const setup = model("factory.setup", factory.setup, (choice) =>
      typeof choice.instanceId === "string" ? providerOfInstance(choice.instanceId) : undefined,
    );
    if (setup !== undefined && (typeof setup.instanceId !== "string" || setup.instanceId === "")) {
      problems.push("factory.setup.instanceId must be a non-empty string");
    }
    if (
      !Number.isInteger(factory.triageAlertMinutes) ||
      (factory.triageAlertMinutes as number) < 0
    ) {
      problems.push("factory.triageAlertMinutes must be a whole number of 0 or more");
    }
    if (typeof factory.suggestions !== "boolean") {
      problems.push("factory.suggestions must be true or false");
    }
    const limits = object("factory.limits", factory.limits) ?? {};
    for (const name of ["tasksPerWorker", "threadsPerWorker", "threads", "startsPerDay"]) {
      if (!Number.isInteger(limits[name]) || (limits[name] as number) < 0) {
        problems.push(`factory.limits.${name} must be a whole number of 0 or more`);
      }
    }
    const reserves = (path: string, entry: Record<string, unknown>, required: boolean): void => {
      for (const name of RESERVE_NAMES) {
        const value = entry[name];
        if (!required && value === undefined) continue;
        if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 100) {
          problems.push(`${path}.${name} must be a whole number from 0 to 100`);
        }
      }
    };
    reserves("factory.limits", limits, true);
    for (const [name, value] of Object.entries(
      object("factory.accounts", factory.accounts) ?? {},
    )) {
      const path = `factory.accounts.${name}`;
      const account = object(path, value);
      if (account === undefined) continue;
      if (account.provider !== "claude" && account.provider !== "codex") {
        problems.push(`${path}.provider must be "claude" or "codex"`);
      }
      if (typeof account.home !== "string" || !account.home.startsWith("/")) {
        problems.push(`${path}.home must be an absolute path on the host`);
      }
      if (
        !Array.isArray(account.workers) ||
        account.workers.some((worker) => typeof worker !== "string" || worker === "")
      ) {
        problems.push(`${path}.workers must be a list of worker labels or environment ids`);
      }
      reserves(path, account, false);
    }
    const onlyReserves = (path: string, value: unknown): void => {
      const entry = object(path, value);
      if (entry === undefined) return;
      reserves(path, entry, false);
      for (const key of Object.keys(entry)) {
        if (!RESERVE_NAMES.includes(key as never)) problems.push(`${path}.${key} is not a setting`);
      }
    };
    for (const [name, value] of Object.entries(
      object("factory.providerReserves", factory.providerReserves) ?? {},
    )) {
      const path = `factory.providerReserves.${name}`;
      if (USAGE_PROVIDERS.includes(name as never)) onlyReserves(path, value);
      else problems.push(`${path} is not a provider; use "claude" or "codex"`);
    }
    for (const [name, value] of Object.entries(object("factory.workers", factory.workers) ?? {})) {
      const path = `factory.workers.${name}`;
      const worker = object(path, value);
      if (worker === undefined) continue;
      reserves(path, worker, false);
      for (const [key, inner] of Object.entries(worker)) {
        if (USAGE_PROVIDERS.includes(key as never)) onlyReserves(`${path}.${key}`, inner);
        else if (!RESERVE_NAMES.includes(key as never)) {
          problems.push(`${path}.${key} is not a setting`);
        }
      }
    }
    if (
      !Array.isArray(factory.threadSkills) ||
      factory.threadSkills.some((skill) => typeof skill !== "string")
    ) {
      problems.push("factory.threadSkills must be a list of skill names");
    }
    problems.push(...researchProblems(factory.research));
    problems.push(...resourceAlertsProblems(factory.resourceAlerts));
    problems.push(...metricsProblems(factory.metrics));
  }

  const projects = object("projects", root.projects) ?? {};
  for (const [repo, project] of Object.entries(projects)) {
    if (!REPO.test(repo)) problems.push(`projects.${repo} must be named owner/repo`);
    const entry = object(`projects.${repo}`, project);
    if (
      entry?.skills !== undefined &&
      (!Array.isArray(entry.skills) || entry.skills.some((skill) => typeof skill !== "string"))
    ) {
      problems.push(`projects.${repo}.skills must be a list of skill names`);
    }
    if (
      entry?.t3Title !== undefined &&
      (typeof entry.t3Title !== "string" || entry.t3Title.length > MAX_T3_TITLE)
    ) {
      problems.push(
        `projects.${repo}.t3Title must be text of at most ${String(MAX_T3_TITLE)} characters`,
      );
    }
    problems.push(...auditsProblems(`projects.${repo}.audits`, entry?.audits));
    const policy = object(`projects.${repo}.policy`, entry?.policy);
    if (policy === undefined) continue;
    if (!PRESET_NAMES.includes(policy.preset as never)) {
      problems.push(`projects.${repo}.policy.preset must be one of ${PRESET_NAMES.join(", ")}`);
    }
    const overrides = object(`projects.${repo}.policy.overrides`, policy.overrides) ?? {};
    for (const [name, setting] of Object.entries(overrides)) {
      const path = `projects.${repo}.policy.overrides.${name}`;
      if (!POLICY_SETTING_NAMES.includes(name as never)) {
        problems.push(`${path} is not a policy setting`);
      } else if (name === "escalationPaths" || name === "requiredChecks") {
        if (!Array.isArray(setting) || setting.some((p) => typeof p !== "string")) {
          problems.push(`${path} must be a list of strings`);
        }
      } else if (name === "maxReviewRounds") {
        if (!Number.isInteger(setting) || (setting as number) < 0) {
          problems.push(`${path} must be a whole number of 0 or more`);
        }
      } else if (typeof setting !== "boolean") {
        problems.push(`${path} must be true or false`);
      }
    }
  }

  const roles = object("roles", root.roles) ?? {};
  for (const name of ROLE_NAMES) {
    const role = object(`roles.${name}`, roles[name]);
    if (role === undefined) continue;
    string(`roles.${name}.persona`, role.persona);
    if (!Array.isArray(role.skills) || role.skills.some((skill) => typeof skill !== "string")) {
      problems.push(`roles.${name}.skills must be a list of skill names`);
    }
    if (role.cron !== undefined) {
      const jobs: unknown[] = Array.isArray(role.cron) ? role.cron : [];
      if (!Array.isArray(role.cron)) problems.push(`roles.${name}.cron must be a list`);
      const seen = new Set<string>();
      for (const [index, job] of jobs.entries()) {
        const path = `roles.${name}.cron[${String(index)}]`;
        const entry = object(path, job);
        if (entry === undefined) continue;
        if (typeof entry.name !== "string" || !NAME.test(entry.name)) {
          problems.push(`${path}.name must be a simple name`);
        } else if (seen.has(entry.name)) {
          problems.push(`${path}.name repeats ${entry.name}`);
        } else {
          seen.add(entry.name);
        }
        for (const field of ["schedule", "prompt"] as const) {
          if (typeof entry[field] !== "string" || entry[field] === "") {
            problems.push(`${path}.${field} must be a non-empty string`);
          }
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
          problems.push(`${path}.enabled must be true or false`);
        }
      }
    }
  }
  for (const name of Object.keys(roles)) {
    if (!ROLE_NAMES.includes(name as never)) problems.push(`roles.${name} is not a role`);
  }

  for (const [name, text] of Object.entries(object("instructions", root.instructions) ?? {})) {
    if (!NAME.test(name)) problems.push(`instructions.${name} has an invalid name`);
    string(`instructions.${name}`, text);
  }

  const skills = object("skills", root.skills) ?? {};
  for (const [name, files] of Object.entries(skills)) {
    if (!NAME.test(name)) problems.push(`skills.${name} has an invalid name`);
    const contents = object(`skills.${name}`, files) ?? {};
    if (!Object.hasOwn(contents, "SKILL.md")) problems.push(`skills.${name} has no SKILL.md`);
    for (const [path, text] of Object.entries(contents)) {
      if (!isSafeRelativePath(path)) {
        problems.push(`skills.${name}.${JSON.stringify(path)} must be a relative path`);
      }
      string(`skills.${name}.${path}`, text);
    }
    for (const [path, file] of pathsInsideFiles(Object.keys(contents))) {
      problems.push(insideFileProblem(name, path, file));
    }
  }
  const threadSkills = (factory as { threadSkills?: unknown } | undefined)?.threadSkills;
  for (const skill of Array.isArray(threadSkills) ? (threadSkills as unknown[]) : []) {
    if (typeof skill === "string" && !Object.hasOwn(skills, skill)) {
      problems.push(`factory.threadSkills names unknown skill ${skill}`);
    }
  }
  for (const [repo, project] of Object.entries(projects)) {
    const loaded = isRecord(project) ? project.skills : undefined;
    for (const skill of Array.isArray(loaded) ? (loaded as unknown[]) : []) {
      if (typeof skill === "string" && !Object.hasOwn(skills, skill)) {
        problems.push(`projects.${repo}.skills names unknown skill ${skill}`);
      }
    }
  }
  for (const name of ROLE_NAMES) {
    const role = roles[name] as RoleConfig | undefined;
    for (const skill of Array.isArray(role?.skills) ? role.skills : []) {
      if (!Object.hasOwn(skills, skill)) {
        problems.push(`roles.${name}.skills names unknown skill ${skill}`);
      }
    }
  }

  if (problems.length > 0) throw new ConfigValidationError(problems);
  return value as FactoryConfig;
}

export function emptyConfig(): Record<string, never> {
  return {};
}

function asEffortProvider(value: unknown): EffortProvider | undefined {
  return PROVIDERS.find((provider) => provider === value);
}
