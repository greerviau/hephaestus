import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import type { Database } from "../store.js";
import { ROLE_NAMES, type CronJob, type FactoryConfig, type RoleName } from "../config/document.js";
import { rolePrompt, shippedDigest } from "../config/shipped.js";
import type { FactoryPause } from "../factory/pause.js";
import { getMeta, setMeta } from "../meta.js";
import { stripAnsi, type FactoryHermes } from "./cli.js";
import { hermesModel, hermesModelBlock } from "./model.js";

interface McpEntry {
  url: string;
  /** The `.env` variable that holds the credential; the header refers to it, so config.yaml holds no secret. */
  tokenEnv: string;
  token: string;
}

const MCP_SERVER_NAME = "hephaestus";

/**
 * The platforms a factory role runs on: `cli` for board workers, `cron` for scheduled jobs, and
 * the chat platforms. A platform without a saved list gets every built-in toolset.
 */
const ROLE_PLATFORMS = ["cli", "cron", "discord", "slack", "telegram"];

/**
 * Toolsets no factory profile gets on any platform, including one outside {@link ROLE_PLATFORMS}.
 * `cronjob` can schedule scripts, which would bring the shell back.
 */
const DISABLED_TOOLSETS = ["terminal", "code_execution", "cronjob"];

/** Hermes's own context-file cap when nothing sets one; a lower cap would cut other context files. */
const CONTEXT_FILE_FLOOR = 20_000;

/** The only toolsets a role's profile gets: the Hephaestus MCP server, and the board tools for the lead. */
function roleToolsets(role: RoleName): string[] {
  return role === "lead" ? [MCP_SERVER_NAME, "kanban"] : [MCP_SERVER_NAME];
}

/**
 * A role's SOUL.md: its instructions, then the text of every skill it loads. Hermes shows a skill
 * only to a session with its skill tools, which would also let the role write skills.
 */
export function roleSoul(config: FactoryConfig, role: RoleName): string {
  const prompt = rolePrompt(role, config.roles[role].persona);
  const skills = config.roles[role].skills;
  if (skills.length === 0) return prompt;
  const sections = skills.map((skill) => {
    const files = Object.entries(config.skills[skill] ?? {}).sort(([a], [b]) =>
      a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b),
    );
    const parts = files.map(([path, text]) =>
      path === "SKILL.md" ? text.trimEnd() : `#### ${skill}/${path}\n\n${text.trimEnd()}`,
    );
    return [`### ${skill}`, ...parts].join("\n\n");
  });
  return (
    [
      prompt.trimEnd(),
      "## Skills",
      "These skills are part of your instructions. Follow each one when its description says it applies.",
      ...sections,
    ].join("\n\n") + "\n"
  );
}

/**
 * Display settings that keep the factory's MCP tool names out of the chat:
 * no line per tool call, no running tool in the reply to a message sent
 * mid-turn, and a long turn's heartbeat that says only that it is working.
 * A per-platform override in a profile's config.yaml would still win.
 */
const CHAT_DISPLAY = [
  ["tool_progress", "off"],
  ["busy_ack_detail", "false"],
  ["long_running_notifications", "generic"],
] as const;
const CRON_PREFIX = "hephaestus-";
/** Whether the roles' cron jobs were last paused in Hermes, "1", or resumed, "0" or absent. */
const CRON_PAUSED_KEY = "hermes_cron_paused";
/** The shipped role instructions the last sync applied, as {@link shippedDigest} names them. */
const SHIPPED_KEY = "hermes_shipped_instructions";

/** Whether this build ships role instructions that the factory Hermes root has not been given yet. */
export function shippedInstructionsChanged(db: Database): boolean {
  return getMeta(db, SHIPPED_KEY) !== shippedDigest();
}

/** Records that the factory Hermes root has this build's shipped role instructions. */
export function recordShippedInstructions(db: Database): void {
  setMeta(db, SHIPPED_KEY, shippedDigest());
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** Parses `hermes cron list` into job names and ids. */
function listedJobs(output: string): Map<string, string> {
  const jobs = new Map<string, string>();
  let id: string | undefined;
  for (const line of stripAnsi(output).split("\n")) {
    const header = /^\s{2}(\S+)\s+\[/.exec(line);
    if (header !== null) {
      id = header[1];
      continue;
    }
    const name = /^\s+Name:\s+(\S+)/.exec(line)?.[1];
    if (name !== undefined && id !== undefined) jobs.set(name, id);
  }
  return jobs;
}

/**
 * Keeps the role profiles (communicator, lead, improver, screener, and auditor) in the factory Hermes root
 * in line with a config version. A profile distribution creates a missing
 * profile and owns only its manifest. Each role's instructions, the shipped
 * ones followed by the owner's persona, and its skills are written straight to
 * the profile's SOUL.md, so Hermes treats the file as the profile's own. The
 * MCP token is written straight to the profile's `.env`, so it never appears in
 * a command line. Toolsets, the MCP entry, and cron jobs go through the CLI,
 * because `config.yaml` also holds the model settings the owner chose.
 */
export class FactoryProfiles {
  constructor(
    private readonly hermes: FactoryHermes,
    private readonly db: Database,
    /** The factory's pause, which pauses the roles' cron jobs in Hermes until resume. */
    private readonly pause?: Pick<FactoryPause, "paused">,
  ) {}

  /**
   * Pauses the roles' cron jobs in Hermes while the factory is paused, and resumes them after,
   * calling Hermes only when the pause changed since the jobs were last set.
   */
  async applyPause(): Promise<void> {
    const paused = this.pause?.paused() === true;
    const want = paused ? "1" : "0";
    if ((getMeta(this.db, CRON_PAUSED_KEY) ?? "0") === want) return;
    const jobs = this.db
      .prepare("SELECT role, job_id FROM hermes_cron_jobs ORDER BY role, name")
      .all() as { role: string; job_id: string }[];
    for (const { role, job_id: id } of jobs) {
      await this.setJobPaused(role, id, paused);
    }
    setMeta(this.db, CRON_PAUSED_KEY, want);
  }

  private async setJobPaused(role: string, id: string, paused: boolean): Promise<void> {
    try {
      await this.hermes.run(["-p", role, "cron", paused ? "pause" : "resume", "--", id]);
    } catch (error) {
      // A job removed from Hermes by hand has nothing left to pause; the next sync creates it again.
      if (!/not found/i.test(String(error))) throw error;
    }
  }

  get root(): string {
    return this.hermes.root;
  }

  /**
   * A profile has its own config.yaml, and a role without a model cannot run.
   * A profile that names no model gets the root's model and provider, for a
   * root the owner set with `hermes model` on the host; one already configured,
   * for example from the planning model page, is left alone.
   */
  private async inheritModel(role: RoleName, profileDir: string): Promise<void> {
    const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
    if (hermesModel(read(join(profileDir, "config.yaml"))) !== undefined) return;
    const root = hermesModelBlock(read(join(this.hermes.root, "config.yaml")));
    if ((root.default ?? root.model) === undefined) return;
    // A named custom provider also needs its custom_providers entry, and a key lives in the root's
    // .env, which a profile does not read; copying either would mean copying a secret. The Model
    // page sets such a model on every profile itself.
    if (root.provider?.startsWith("custom:") === true || root.api_key !== undefined) return;
    // Every key, so a custom endpoint's base_url, api_key, and api_mode come along.
    for (const [key, value] of Object.entries(root)) {
      await this.hermes.run(["-p", role, "config", "set", `model.${key}`, value]);
    }
  }

  /** `mcp` gives each role its own entry, so the MCP server knows which profile calls it. */
  async sync(
    config: FactoryConfig,
    version: number,
    mcp: McpEntry | ((role: RoleName) => McpEntry),
  ): Promise<void> {
    for (const role of ROLE_NAMES) {
      await this.syncRole(config, role, version, typeof mcp === "function" ? mcp(role) : mcp);
    }
    recordShippedInstructions(this.db);
  }

  private async syncRole(
    config: FactoryConfig,
    role: RoleName,
    version: number,
    mcp: McpEntry,
  ): Promise<void> {
    const { run } = this.hermes;
    // `profile install` creates the profile when it is missing. `profile create`
    // would first add Hermes's default persona and skills.
    const profileDir = join(this.hermes.root, "profiles", role);
    const distribution = this.writeDistribution(role, version);
    try {
      await run(["profile", "install", distribution, "--name", role, "--force", "-y"]);
    } finally {
      rmSync(distribution, { recursive: true, force: true });
    }
    const soul = roleSoul(config, role);
    this.writeSoul(profileDir, soul);

    // Hermes cuts a SOUL.md longer than this cap, and a role has no tool to read the rest.
    const cap = Math.max(soul.length, CONTEXT_FILE_FLOOR);
    await run(["-p", role, "config", "set", "context_file_max_chars", String(cap)]);
    const allowed = `[${roleToolsets(role).join(", ")}]`;
    for (const platform of ROLE_PLATFORMS) {
      await run(["-p", role, "config", "set", `platform_toolsets.${platform}`, allowed]);
    }
    if (role === "screener" || role === "auditor") {
      // Both read text the factory did not write, so nothing one run reads may carry into the next.
      for (const key of ["memory.memory_enabled", "memory.user_profile_enabled"]) {
        await run(["-p", role, "config", "set", key, "false"]);
      }
    }
    await run([
      "-p",
      role,
      "config",
      "set",
      "agent.disabled_toolsets",
      `[${DISABLED_TOOLSETS.join(", ")}]`,
    ]);
    for (const [key, value] of CHAT_DISPLAY) {
      // The gateway reads these keys, but `config set` does not list them, so --force skips that notice.
      await run(["-p", role, "config", "set", "--force", `display.${key}`, value]);
    }
    await run(["-p", role, "config", "set", `mcp_servers.${MCP_SERVER_NAME}.url`, mcp.url]);
    await run([
      "-p",
      role,
      "config",
      "set",
      `mcp_servers.${MCP_SERVER_NAME}.headers.Authorization`,
      `Bearer \${${mcp.tokenEnv}}`,
    ]);
    this.writeEnv(profileDir, mcp.tokenEnv, mcp.token);
    await this.inheritModel(role, profileDir);
    await this.syncCron(role, config.roles[role].cron ?? []);
  }

  private writeDistribution(role: RoleName, version: number): string {
    const dir = mkdtempSync(join(this.hermes.root, `.hephaestus-${role}-`));
    chmodSync(dir, 0o755);
    writeFileSync(
      join(dir, "distribution.yaml"),
      [
        `name: ${role}`,
        `version: 0.0.${String(version)}`,
        `description: ${yamlString(`Hephaestus ${role}, config version ${String(version)}`)}`,
        // Hermes blocks a whole distribution-owned SOUL.md when a skill quotes an injection
        // phrase, so the distribution owns only itself and SOUL.md is the profile's own file.
        "distribution_owned:",
        "  - distribution.yaml",
        "",
      ].join("\n"),
      { mode: 0o644 },
    );
    return dir;
  }

  private writeSoul(profileDir: string, soul: string): void {
    const path = join(profileDir, "SOUL.md");
    this.assertInsideRoot(path);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const temporary = `${path}.hephaestus-tmp`;
    writeFileSync(temporary, soul, { mode: 0o644 });
    renameSync(temporary, path);
  }

  /** Sets one variable in the profile's `.env`, keeping the other lines, with mode 600. */
  private writeEnv(profileDir: string, key: string, value: string): void {
    const path = join(profileDir, ".env");
    this.assertInsideRoot(path);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const lines = existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter((line) => line !== "" && !line.startsWith(`${key}=`))
      : [];
    lines.push(`${key}=${value}`);
    const temporary = `${path}.hephaestus-tmp`;
    writeFileSync(temporary, `${lines.join("\n")}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  }

  /**
   * Refuses a path that a symlink could carry out of the factory root: every
   * existing component below the root must be a real directory or file.
   */
  private assertInsideRoot(path: string): void {
    const root = realpathSync(this.hermes.root);
    const rel = relative(this.hermes.root, path);
    if (rel.startsWith("..") || rel === "") {
      throw new Error(`${path} is outside the factory root.`);
    }
    let current = this.hermes.root;
    for (const part of rel.split(sep)) {
      current = join(current, part);
      if (!existsSync(current)) return;
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`${current} is a symlink; Hephaestus will not write or delete through it.`);
      }
      if (!realpathSync(current).startsWith(root + sep)) {
        throw new Error(`${current} is outside the factory root.`);
      }
    }
  }

  /**
   * Creates, edits, and removes the role's cron jobs. Jobs are matched by the
   * id Hephaestus recorded, else by their managed name in `cron list`, so a
   * job whose creation reply was lost is adopted instead of duplicated.
   */
  private async syncCron(role: RoleName, jobs: CronJob[]): Promise<void> {
    const { run } = this.hermes;
    const recorded = new Map(
      (
        this.db.prepare("SELECT name, job_id FROM hermes_cron_jobs WHERE role = ?").all(role) as {
          name: string;
          job_id: string;
        }[]
      ).map((row) => [row.name, row.job_id]),
    );
    const listed = listedJobs(await run(["-p", role, "cron", "list"]));
    const record = this.db.prepare(
      `INSERT INTO hermes_cron_jobs (role, name, job_id) VALUES (?, ?, ?)
       ON CONFLICT (role, name) DO UPDATE SET job_id = excluded.job_id`,
    );
    // A job turned off is left out, so the removal below takes it out of Hermes.
    for (const job of jobs.filter((entry) => entry.enabled !== false)) {
      const label = `${CRON_PREFIX}${job.name}`;
      const id = recorded.get(job.name) ?? listed.get(label);
      if (id === undefined) {
        const output = await run([
          "-p",
          role,
          "cron",
          "create",
          `--name=${label}`,
          "--",
          job.schedule,
          job.prompt,
        ]);
        const created = /Created job:\s*(\S+)/.exec(stripAnsi(output))?.[1];
        if (created === undefined) throw new Error(`hermes cron create gave no job id: ${output}`);
        record.run(role, job.name, created);
        // Hermes creates a job running; one created while the factory is paused waits for resume.
        if (this.pause?.paused() === true) await this.setJobPaused(role, created, true);
      } else {
        await run([
          "-p",
          role,
          "cron",
          "edit",
          `--schedule=${job.schedule}`,
          `--prompt=${job.prompt}`,
          `--name=${label}`,
          "--",
          id,
        ]);
        record.run(role, job.name, id);
      }
      recorded.delete(job.name);
      listed.delete(label);
    }
    // Jobs Hephaestus recorded, or that carry its name prefix, and that the config no longer lists.
    const stale = new Map(recorded);
    for (const [label, id] of listed) {
      if (label.startsWith(CRON_PREFIX)) stale.set(label.slice(CRON_PREFIX.length), id);
    }
    for (const [name, id] of stale) {
      try {
        await run(["-p", role, "cron", "remove", "--", id]);
      } catch (error) {
        if (!/not found/i.test(String(error))) throw error;
      }
      this.db.prepare("DELETE FROM hermes_cron_jobs WHERE role = ? AND name = ?").run(role, name);
    }
  }
}
