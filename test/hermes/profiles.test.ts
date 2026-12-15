import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rolePrompt } from "../../src/config/shipped.js";
import { FactoryPause } from "../../src/factory/pause.js";
import {
  FactoryProfiles,
  pauseMarker,
  shippedInstructionsChanged,
} from "../../src/hermes/profiles.js";
import { type Database, openStore } from "../../src/store.js";
import { sampleConfig } from "../config/fixtures.js";
import { FakeHermes } from "./fake-hermes.js";

let root: string;
let db: Database;
let hermes: FakeHermes;
let profiles: FactoryProfiles;
let installed: { dir: string; manifest: string; skills: string[]; mode: number }[];

const mcp = {
  url: "http://127.0.0.1:7701/mcp",
  tokenEnv: "HEPHAESTUS_MCP_TOKEN",
  token: "secret-token",
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hephaestus-hermes-"));
  db = openStore(":memory:");
  hermes = new FakeHermes();
  installed = [];
  hermes.answer(
    (args) => args[0] === "profile" && args[1] === "create",
    (args) => {
      mkdirSync(join(root, "profiles", args[2] ?? ""), { recursive: true });
      return "";
    },
  );
  hermes.answer(
    (args) => args[0] === "profile" && args[1] === "install",
    (args) => {
      const dir = args[2] ?? "";
      installed.push({
        dir,
        manifest: readFileSync(join(dir, "distribution.yaml"), "utf8"),
        skills: existsSync(join(dir, "skills")) ? [...new Set(readSkills(dir))] : [],
        mode: statSync(dir).mode & 0o777,
      });
      return "";
    },
  );
  let next = 0;
  hermes.answer(
    (args) => args.includes("cron") && args.includes("create"),
    () => {
      next += 1;
      return `\u001b[32mCreated job: job-${String(next)}\u001b[0m\n`;
    },
  );
  profiles = new FactoryProfiles({ root, run: hermes.run }, db);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  db.close();
});

function readSkills(dir: string): string[] {
  return readFileSync(join(dir, "distribution.yaml"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("  - skills/"))
    .map((line) => line.slice("  - skills/".length).replace(/\/$/, ""));
}

describe("FactoryProfiles.sync", () => {
  it("installs each role's persona and skills as a distribution, without profile create", async () => {
    await profiles.sync(sampleConfig(), 3, mcp);

    expect(hermes.lines().some((line) => line.startsWith("profile create"))).toBe(false);
    const communicator = installed.find((entry) => entry.manifest.includes("name: communicator"));
    expect(communicator?.manifest).toContain("name: communicator");
    expect(communicator?.manifest).toContain("version: 0.0.3");
    expect(communicator?.dir.startsWith(root)).toBe(true);
    expect(communicator?.mode).toBe(0o755);
    expect(hermes.lines()).toContain(
      `profile install ${communicator?.dir ?? ""} --name communicator --force -y`,
    );
    for (const entry of installed) expect(existsSync(entry.dir)).toBe(false);
  });

  it("puts each skill a role loads in its SOUL.md instead of installing it as a Hermes skill", async () => {
    await profiles.sync(sampleConfig(), 1, mcp);

    const soul = (role: string) => readFileSync(join(root, "profiles", role, "SOUL.md"), "utf8");
    const communicator = soul("communicator");
    expect(communicator.startsWith(rolePrompt("communicator", "Plan the work."))).toBe(true);
    expect(communicator).toContain("## Skills");
    expect(communicator).toContain("### triage\n\n# Triage\n");
    expect(soul("lead")).toBe(rolePrompt("lead", "Lead the work."));
    for (const entry of installed) {
      expect(entry.skills).toEqual([]);
      expect(existsSync(join(entry.dir, "skills"))).toBe(false);
    }
  });

  it("records the shipped instructions it applied, so a build that ships new ones syncs again", async () => {
    expect(shippedInstructionsChanged(db)).toBe(true);
    await profiles.sync(sampleConfig(), 3, mcp);
    expect(shippedInstructionsChanged(db)).toBe(false);
  });

  it("allows each role only its toolsets on every platform it runs on, and adds the MCP entry", async () => {
    await profiles.sync(sampleConfig(), 1, mcp);

    const allowed = {
      communicator: "[hephaestus]",
      lead: "[hephaestus, kanban]",
      improver: "[hephaestus]",
      screener: "[hephaestus]",
    };
    for (const [role, toolsets] of Object.entries(allowed)) {
      const lines = hermes.lines().filter((line) => line.startsWith(`-p ${role} `));
      for (const platform of ["cli", "cron", "discord", "slack", "telegram"]) {
        expect(lines).toContain(`-p ${role} config set platform_toolsets.${platform} ${toolsets}`);
      }
      expect(lines).toEqual(
        expect.arrayContaining([
          `-p ${role} config set agent.disabled_toolsets [terminal, code_execution, cronjob]`,
          `-p ${role} config set mcp_servers.hephaestus.url http://127.0.0.1:7701/mcp`,
          `-p ${role} config set mcp_servers.hephaestus.headers.Authorization Bearer \${HEPHAESTUS_MCP_TOKEN}`,
        ]),
      );
      expect(lines.some((line) => / tools (enable|disable) /.test(line))).toBe(false);
    }
  });

  it("turns memory off for the screener and the auditor only, so no run's text reaches another", async () => {
    await profiles.sync(sampleConfig(), 1, mcp);

    const memory = (role: string): string[] =>
      hermes.lines().filter((line) => line.startsWith(`-p ${role} config set memory.`));
    for (const role of ["screener", "auditor"]) {
      expect(memory(role)).toEqual([
        `-p ${role} config set memory.memory_enabled false`,
        `-p ${role} config set memory.user_profile_enabled false`,
      ]);
    }
    for (const role of ["communicator", "lead", "improver"]) expect(memory(role)).toEqual([]);
  });

  it("keeps tool names out of every role's chat replies", async () => {
    await profiles.sync(sampleConfig(), 1, mcp);

    for (const role of ["communicator", "lead", "improver"]) {
      expect(hermes.lines()).toEqual(
        expect.arrayContaining([
          `-p ${role} config set --force display.tool_progress off`,
          `-p ${role} config set --force display.busy_ack_detail false`,
          `-p ${role} config set --force display.long_running_notifications generic`,
        ]),
      );
    }
  });

  it("writes the MCP token to the profile's .env without passing it as an argument", async () => {
    mkdirSync(join(root, "profiles", "lead"), { recursive: true });
    writeFileSync(join(root, "profiles", "lead", ".env"), "OTHER=1\nHEPHAESTUS_MCP_TOKEN=old\n");

    await profiles.sync(sampleConfig(), 1, mcp);

    expect(hermes.calls.some((call) => call.args.some((arg) => arg.includes("secret-token")))).toBe(
      false,
    );
    const env = join(root, "profiles", "lead", ".env");
    expect(readFileSync(env, "utf8")).toBe("OTHER=1\nHEPHAESTUS_MCP_TOKEN=secret-token\n");
    expect(statSync(env).mode & 0o777).toBe(0o600);
  });

  it("passes config text after -- and option values with =, so a leading dash stays text", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [
      { name: "nightly", schedule: "30 2 * * *", prompt: "--check everything" },
    ];

    await profiles.sync(config, 1, mcp);

    expect(
      hermes.calls.map((call) => call.args).filter((args) => args.includes("cron")),
    ).toContainEqual([
      "-p",
      "improver",
      "cron",
      "create",
      "--name=hephaestus-nightly",
      "--script=hephaestus-pause-gate.py",
      "--",
      "30 2 * * *",
      "--check everything",
    ]);
  });

  it("creates, edits and removes cron jobs by the ids it recorded", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "30 2 * * *", prompt: "Improve." }];
    await profiles.sync(config, 1, mcp);
    config.roles.improver.cron = [
      { name: "nightly", schedule: "0 3 * * *", prompt: "Improve more." },
    ];
    await profiles.sync(config, 2, mcp);
    config.roles.improver.cron = [];
    await profiles.sync(config, 3, mcp);

    expect(
      hermes.lines().filter((line) => line.includes(" cron ") && !line.endsWith("cron list")),
    ).toEqual([
      "-p improver cron create --name=hephaestus-nightly --script=hephaestus-pause-gate.py -- 30 2 * * * Improve.",
      "-p improver cron edit --schedule=0 3 * * * --prompt=Improve more. --name=hephaestus-nightly --script=hephaestus-pause-gate.py -- job-1",
      "-p improver cron remove -- job-1",
    ]);
  });

  it("removes a job turned off from Hermes, and creates none for it", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "30 2 * * *", prompt: "Improve." }];
    await profiles.sync(config, 1, mcp);
    config.roles.improver.cron = [
      { name: "nightly", schedule: "30 2 * * *", prompt: "Improve.", enabled: false },
    ];
    await profiles.sync(config, 2, mcp);
    await profiles.sync(config, 3, mcp);

    expect(
      hermes.lines().filter((line) => line.includes(" cron ") && !line.endsWith("cron list")),
    ).toEqual([
      "-p improver cron create --name=hephaestus-nightly --script=hephaestus-pause-gate.py -- 30 2 * * * Improve.",
      "-p improver cron remove -- job-1",
    ]);
  });

  it("adopts a job Hermes already has under the managed name instead of creating another", async () => {
    hermes.answer(
      (args) => args.includes("cron") && args.includes("list"),
      "  lost123 [active]\n    Name:      hephaestus-nightly\n    Schedule:  30 2 * * *\n",
    );
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "30 2 * * *", prompt: "Improve." }];

    await profiles.sync(config, 1, mcp);

    const cron = hermes
      .lines()
      .filter((line) => line.includes("improver cron ") && !line.endsWith("cron list"));
    expect(cron).toEqual([
      "-p improver cron edit --schedule=30 2 * * * --prompt=Improve. --name=hephaestus-nightly --script=hephaestus-pause-gate.py -- lost123",
    ]);
  });

  describe("the pause gate", () => {
    const pause = (): FactoryPause =>
      new FactoryPause({ db, projects: () => sampleConfig().projects, marker: pauseMarker(root) });
    /** What Hermes reads from the gate as a job falls due: whether the agent runs. */
    const wakes = (role = "improver"): boolean => {
      const gate = join(root, "profiles", role, "scripts", "hephaestus-pause-gate.py");
      const lines = execFileSync("python3", [gate], { encoding: "utf8" }).trim().split("\n");
      return (JSON.parse(lines.at(-1) ?? "") as { wakeAgent: boolean }).wakeAgent;
    };

    async function nightly(): Promise<void> {
      const config = sampleConfig();
      config.roles.improver.cron = [
        { name: "nightly", schedule: "30 2 * * *", prompt: "Improve." },
      ];
      await profiles.sync(config, 1, mcp);
    }

    it("skips a job that falls due right after Pause, and runs it again right after Resume", async () => {
      await nightly();
      expect(wakes()).toBe(true);

      // No pass of any loop runs between the pause and the job falling due.
      pause().setPaused(true);
      expect(wakes()).toBe(false);
      pause().setPaused(false);
      expect(wakes()).toBe(true);
    });

    it("holds a job a deploy creates while the factory is paused, with no Hermes call for the pause", async () => {
      pause().setPaused(true);
      await nightly();
      expect(wakes()).toBe(false);
      expect(hermes.lines().filter((line) => / cron (pause|resume)/.test(line))).toEqual([]);

      pause().setPaused(false);
      expect(wakes()).toBe(true);
    });

    it("keeps running while only a project is paused, since the jobs serve the whole factory", async () => {
      await nightly();
      pause().setProjectPaused("octo/app", true);
      expect(wakes()).toBe(true);
    });

    it("writes no gate for a role with no cron job", async () => {
      await nightly();
      expect(
        existsSync(join(root, "profiles", "lead", "scripts", "hephaestus-pause-gate.py")),
      ).toBe(false);
    });
  });

  it("treats removing a job Hermes no longer has as done", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "30 2 * * *", prompt: "Improve." }];
    await profiles.sync(config, 1, mcp);
    hermes.answer(
      (args) => args.includes("remove"),
      () => {
        throw new Error("hermes -p improver cron failed: Job not found: job-1");
      },
    );
    config.roles.improver.cron = [];

    await expect(profiles.sync(config, 2, mcp)).resolves.toBeUndefined();
    await expect(profiles.sync(config, 3, mcp)).resolves.toBeUndefined();
  });

  it("writes SOUL.md into the profile itself, never as a file the distribution owns", async () => {
    await profiles.sync(sampleConfig(), 1, mcp);

    for (const entry of installed) {
      expect(entry.manifest).not.toContain("SOUL.md");
      expect(existsSync(join(entry.dir, "SOUL.md"))).toBe(false);
    }
    const path = join(root, "profiles", "lead", "SOUL.md");
    expect(readFileSync(path, "utf8")).toBe(rolePrompt("lead", "Lead the work."));
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it("raises each profile's context-file cap to its SOUL.md, so Hermes loads it whole", async () => {
    const config = sampleConfig();
    config.skills.triage = { "SKILL.md": `# Triage\n${"x".repeat(40_000)}\n` };
    await profiles.sync(config, 1, mcp);

    for (const role of ["communicator", "lead", "improver"] as const) {
      const soul = readFileSync(join(root, "profiles", role, "SOUL.md"), "utf8");
      const cap = hermes
        .lines()
        .find((line) => line.startsWith(`-p ${role} config set context_file_max_chars `));
      const value = Number(cap?.split(" ").at(-1));
      expect(value).toBeGreaterThanOrEqual(Math.max(soul.length, 20_000));
    }
  });

  it("refuses to write a profile through a symlink that leaves the factory root", async () => {
    mkdirSync(join(root, "profiles"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "hephaestus-outside-"));
    try {
      rmSync(join(root, "profiles", "communicator"), { recursive: true, force: true });
      symlinkSync(outside, join(root, "profiles", "communicator"));

      await expect(profiles.sync(sampleConfig(), 2, mcp)).rejects.toThrow(
        /outside the factory root|symlink/,
      );
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("runs every command against the factory root only", () => {
    expect(profiles.root).toBe(root);
  });

  it("gives a profile without a model the root's model and provider, and leaves a chosen one", async () => {
    writeFileSync(
      join(root, "config.yaml"),
      "model:\n  default: claude-sonnet-5\n  provider: anthropic\n",
    );
    mkdirSync(join(root, "profiles", "lead"), { recursive: true });
    writeFileSync(
      join(root, "profiles", "lead", "config.yaml"),
      "model:\n  default: gpt-6.2-sol\n",
    );
    await profiles.sync(sampleConfig(), 1, mcp);
    const sets = hermes.calls
      .map((call) => call.args.join(" "))
      .filter((args) => args.includes("config set model."));
    expect(sets).toEqual([
      "-p communicator config set model.default claude-sonnet-5",
      "-p communicator config set model.provider anthropic",
      "-p improver config set model.default claude-sonnet-5",
      "-p improver config set model.provider anthropic",
      "-p screener config set model.default claude-sonnet-5",
      "-p screener config set model.provider anthropic",
      "-p auditor config set model.default claude-sonnet-5",
      "-p auditor config set model.provider anthropic",
    ]);
  });

  it("copies a keyless custom endpoint's whole model block, and leaves keys and named providers to the owner", async () => {
    writeFileSync(
      join(root, "config.yaml"),
      "model:\n  default: local-model\n  provider: custom\n  base_url: http://localhost:8080/v1\n  api_mode: chat_completions\n",
    );
    await profiles.sync(sampleConfig(), 1, mcp);
    const lead = hermes.calls
      .map((call) => call.args.join(" "))
      .filter((args) => args.startsWith("-p lead config set model."));
    expect(lead).toEqual([
      "-p lead config set model.default local-model",
      "-p lead config set model.provider custom",
      "-p lead config set model.base_url http://localhost:8080/v1",
      "-p lead config set model.api_mode chat_completions",
    ]);

    for (const text of [
      "model:\n  default: m\n  provider: custom:my-box\n",
      "model:\n  default: m\n  provider: custom\n  base_url: https://llm.example/v1\n  api_key: ${LLM_KEY}\n",
    ]) {
      hermes.calls.length = 0;
      writeFileSync(join(root, "config.yaml"), text);
      await profiles.sync(sampleConfig(), 2, mcp);
      expect(hermes.calls.some((call) => call.args.join(" ").includes("config set model."))).toBe(
        false,
      );
    }
  });
});
