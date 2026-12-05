import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeSignInMessage,
  cleanupMessage,
  deployMessage,
  limitText,
  parseDeploy,
  parseDeviceCode,
  parseWorktrees,
  usageReadMessage,
  worktreesMessage,
} from "../../src/workers/scripts.js";
import { parseUsageRead } from "../../src/factory/usage.js";
import { parseFacts, type ToolFact } from "../../src/workers/facts.js";

const SHA = "c".repeat(40);

describe("parseDeploy", () => {
  it("reads the DEPLOYED line", () => {
    expect(
      parseDeploy(
        `\`\`\`\nDEPLOYED version=4 head=${SHA} home=/home/w instances=unchanged\n\`\`\``,
      ),
    ).toEqual({
      version: 4,
      head: SHA,
      home: "/home/w",
      instances: "unchanged",
    });
  });

  it("reports the script's failure, or a missing result", () => {
    expect(parseDeploy("DEPLOY-FAILED tag v4 is x, expected y")).toEqual({
      failure: "tag v4 is x, expected y",
    });
    expect(parseDeploy("I could not run that.")).toEqual({
      failure: "the deploy thread did not report a result",
    });
  });
});

describe("parseDeviceCode", () => {
  it("finds the link and code in a command's output, not in the command itself", () => {
    expect(
      parseDeviceCode([
        {
          itemId: "a",
          position: 1,
          type: "command_execution",
          status: "completed",
          text: "$ sed ... | grep -E 'https://|^ +[A-Z0-9]{4}-[A-Z0-9]{4,}'\n   https://auth.openai.com/codex/device\n   2UY4-4HUKL",
        },
      ]),
    ).toEqual({ url: "https://auth.openai.com/codex/device", code: "2UY4-4HUKL" });
  });
});

/** Extracts the fenced script from a thread message, as the agent would save it. */
function scriptOf(message: string): string {
  const match = /```bash\n([\s\S]*?)```/.exec(message);
  if (match?.[1] === undefined) throw new Error("no script");
  return match[1];
}

describe("worker scripts", () => {
  let home: string;
  let remote: string;
  let sha: string;
  /** Holds a getent that names `home` as the account's home folder, as the real one would. */
  let account: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hephaestus-worker-"));
    remote = join(home, "remote");
    mkdirSync(join(remote, "claude/skills/probe"), { recursive: true });
    mkdirSync(join(remote, "codex/skills/probe"), { recursive: true });
    writeFileSync(join(remote, "claude/CLAUDE.md"), "# Factory\n");
    writeFileSync(join(remote, "codex/AGENTS.md"), "# Factory\n");
    writeFileSync(join(remote, "claude/skills/probe/SKILL.md"), "# Probe\n");
    writeFileSync(join(remote, "codex/skills/probe/SKILL.md"), "# Probe\n");
    writeFileSync(join(remote, "VERSION"), "1\n");
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", remote, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "v1");
    git("tag", "p-v1");
    sha = git("rev-parse", "HEAD");
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    writeFileSync(join(home, ".t3/userdata/settings.json"), JSON.stringify({ theme: "dark" }));
    mkdirSync(join(home, ".agents/skills/tdd"), { recursive: true });
    writeFileSync(join(home, ".agents/skills/tdd/SKILL.md"), "# TDD\n");
    account = join(home, "account-bin");
    mkdirSync(account);
    passwdHome(home);
  });

  function passwdHome(path: string): void {
    writeFileSync(
      join(account, "getent"),
      `#!/bin/sh\necho "owner:x:1000:1000::${path}:/bin/bash"\n`,
      { mode: 0o755 },
    );
  }

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function run(script: string, ...args: string[]): string {
    const path = join(home, "script.sh");
    writeFileSync(path, script);
    try {
      return execFileSync("bash", [path, ...args], {
        encoding: "utf8",
        env: { PATH: `${account}:${process.env.PATH ?? ""}`, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      throw new Error(`script failed: ${failed.stdout ?? ""}${failed.stderr ?? ""}`, {
        cause: error,
      });
    }
  }

  it("deploy.sh installs the version and the instances, and a second run changes nothing", () => {
    const script = scriptOf(deployMessage(1, sha, remote, "p-v1"));
    expect(run(script, "1", sha, remote, "p-v1").trim().split("\n").at(-1)).toBe(
      `DEPLOYED version=1 head=${sha} home=${home} instances=wrote`,
    );
    expect(run(script, "1", sha, remote, "p-v1")).toContain("instances=unchanged");

    const settings = JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"), "utf8")) as {
      theme: string;
      providerInstances: Record<string, { config: { homePath: string } }>;
    };
    expect(settings.theme).toBe("dark");
    expect(settings.providerInstances["hephaestus-claude"]?.config.homePath).toBe(
      join(home, ".hephaestus/claude"),
    );
    expect(readFileSync(join(home, ".hephaestus/claude/CLAUDE.md"), "utf8")).toBe("# Factory\n");
    expect(readFileSync(join(home, ".hephaestus/codex/skills/probe/SKILL.md"), "utf8")).toBe(
      "# Probe\n",
    );
    expect(readFileSync(join(home, ".hephaestus/codex/config.toml"), "utf8")).toContain(
      `path = "${join(home, ".agents/skills/tdd/SKILL.md")}"\nenabled = false`,
    );
    expect(readFileSync(join(home, ".hephaestus/claude/settings.json"), "utf8")).toContain(
      join(home, ".claude/CLAUDE.md"),
    );
  });

  it("deploy.sh reports the machine's facts first, a failing tool as absent, and still deploys", () => {
    writeFileSync(join(account, "node"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const output = run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    expect(output.split("\n")[0]).toMatch(/^FACTS /);
    expect(parseDeploy(output)).toMatchObject({ version: 1, head: sha });
    const facts = parseFacts(output, "now");
    expect(facts?.os.name).not.toBeNull();
    expect(facts?.arch).not.toBeNull();
    expect(facts?.tools.node).toEqual({ present: false });
    expect(facts?.tools.xcode).toEqual({ present: false });
    const version = (fact: ToolFact | undefined): string | null =>
      fact?.present === true ? fact.version : null;
    expect(version(facts?.tools.git)).toMatch(/^\d+\.\d+/);
    expect(version(facts?.tools.python)).toMatch(/^3\./);
    expect(facts?.resources?.cpu?.cores).toBeGreaterThan(0);
    expect(facts?.resources?.memory?.totalBytes).toBeGreaterThan(0);
    expect(facts?.resources?.disk?.totalBytes).toBeGreaterThan(0);
    // The probe runs on this machine, so it reads IO pressure only where the kernel offers it.
    if (existsSync("/proc/pressure/io")) {
      expect(facts?.resources?.ioPressure).toBeGreaterThanOrEqual(0);
    } else {
      expect(facts?.resources?.ioPressure).toBeNull();
    }
  });

  it("deploy.sh installs files that .gitattributes marks export-ignore, and disables nested owner skills", () => {
    writeFileSync(join(remote, ".gitattributes"), "claude/skills/probe/SKILL.md export-ignore\n");
    execFileSync("git", ["-C", remote, "add", "-A"]);
    execFileSync("git", [
      "-C",
      remote,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "attrs",
    ]);
    execFileSync("git", ["-C", remote, "tag", "-f", "p-v1"]);
    const head = execFileSync("git", ["-C", remote, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    mkdirSync(join(home, ".agents/skills/group/deep"), { recursive: true });
    writeFileSync(join(home, ".agents/skills/group/deep/SKILL.md"), "# Deep\n");

    run(scriptOf(deployMessage(1, head, remote, "p-v1")), "1", head, remote, "p-v1");

    expect(readFileSync(join(home, ".hephaestus/claude/skills/probe/SKILL.md"), "utf8")).toBe(
      "# Probe\n",
    );
    expect(readFileSync(join(home, ".hephaestus/codex/config.toml"), "utf8")).toContain(
      join(home, ".agents/skills/group/deep/SKILL.md"),
    );
  });

  it("deploy.sh makes each new worktree of a project hold that project's skills and no other's", () => {
    const git = (dir: string, ...args: string[]): string =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home },
      }).trim();
    mkdirSync(join(remote, "projects/octo__app/skills/migrations"), { recursive: true });
    writeFileSync(join(remote, "projects/octo__app/skills/migrations/SKILL.md"), "# Migrations\n");
    git(remote, "add", "-A");
    git(remote, "commit", "-qm", "project skills");
    git(remote, "tag", "-f", "p-v1");
    const head = git(remote, "rev-parse", "HEAD");
    // The factory clones T3 made of two projects; the first keeps GitHub's casing.
    const clones = { app: "Octo__App", lib: "octo__lib" };
    for (const name of Object.values(clones)) {
      const clone = join(home, ".hephaestus/projects", name);
      mkdirSync(join(clone, ".claude/skills/own"), { recursive: true });
      writeFileSync(join(clone, ".claude/skills/own/SKILL.md"), "# Own\n");
      git(clone, "init", "-q", "-b", "main");
      git(clone, "add", "-A");
      git(clone, "commit", "-qm", "init");
    }

    run(scriptOf(deployMessage(1, head, remote, "p-v1")), "1", head, remote, "p-v1");
    const worktree = (name: string): string => {
      const path = join(home, ".t3/worktrees", name, "task-1");
      git(join(home, ".hephaestus/projects", name), "worktree", "add", "-q", "-b", "task-1", path);
      return path;
    };
    const app = worktree(clones.app);
    const lib = worktree(clones.lib);

    for (const dir of [".claude/skills", ".agents/skills"]) {
      expect(readFileSync(join(app, dir, "migrations/SKILL.md"), "utf8")).toBe("# Migrations\n");
      expect(existsSync(join(lib, dir, "migrations"))).toBe(false);
    }
    expect(readFileSync(join(app, ".claude/skills/own/SKILL.md"), "utf8")).toBe("# Own\n");
    // The links stay out of what the thread commits.
    expect(git(app, "status", "--porcelain")).toBe("");
  });

  it("cleanup.sh fails and keeps ~/.hephaestus when the factory Codex logout fails", () => {
    run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    writeFileSync(join(home, ".hephaestus/codex/auth.json"), "{}");
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const path = join(home, "cleanup.sh");
    writeFileSync(path, scriptOf(cleanupMessage()));
    let output = "";
    try {
      execFileSync("bash", [path], {
        encoding: "utf8",
        env: { PATH: `${bin}:${account}:${process.env.PATH ?? ""}`, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      output = (error as { stdout?: string }).stdout ?? "";
    }
    expect(output).toMatch(/^CLEANUP-FAILED codex logout failed/m);
    expect(readFileSync(join(home, ".hephaestus/codex/auth.json"), "utf8")).toBe("{}");
  });

  /** Runs a script as an agent testing it under a scratch HOME would, with T3's own T3CODE_HOME. */
  function runSplit(script: string, ...args: string[]): string {
    const path = join(home, "split.sh");
    writeFileSync(path, script);
    try {
      return execFileSync("bash", [path, ...args], {
        encoding: "utf8",
        env: {
          PATH: `${account}:${process.env.PATH ?? ""}`,
          HOME: home,
          T3CODE_HOME: join(home, ".t3"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      return (error as { stdout?: string }).stdout ?? "";
    }
  }

  const settingsText = (): string => readFileSync(join(home, ".t3/userdata/settings.json"), "utf8");

  it("deploy.sh changes nothing when HOME is not the account's home folder", () => {
    passwdHome(join(tmpdir(), "the-real-home"));
    const output = runSplit(
      scriptOf(deployMessage(1, sha, remote, "p-v1")),
      "1",
      sha,
      remote,
      "p-v1",
    );

    expect(output).toMatch(/^DEPLOY-FAILED HOME is .+, not this account's home folder/m);
    expect(settingsText()).toBe(JSON.stringify({ theme: "dark" }));
    expect(existsSync(join(home, ".hephaestus"))).toBe(false);
  });

  it("deploy.sh and cleanup.sh report an unset HOME", () => {
    for (const [script, marker] of [
      [scriptOf(deployMessage(1, sha, remote, "p-v1")), "DEPLOY-FAILED"],
      [scriptOf(cleanupMessage()), "CLEANUP-FAILED"],
    ] as const) {
      const path = join(home, "no-home.sh");
      writeFileSync(path, script);
      let output = "";
      try {
        execFileSync("bash", [path, "1", sha, remote, "p-v1"], {
          encoding: "utf8",
          env: { PATH: `${account}:${process.env.PATH ?? ""}` },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        output = (error as { stdout?: string }).stdout ?? "";
      }
      expect(output).toMatch(new RegExp(`^${marker} HOME is unset`, "m"));
    }
  });

  it("deploy.sh reports a failed lookup of the account's home folder", () => {
    writeFileSync(join(account, "getent"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    const output = runSplit(
      scriptOf(deployMessage(1, sha, remote, "p-v1")),
      "1",
      sha,
      remote,
      "p-v1",
    );

    expect(output).toMatch(/^DEPLOY-FAILED .*account's home folder/m);
    expect(settingsText()).toBe(JSON.stringify({ theme: "dark" }));
  });

  it("deploy.sh accepts the account's home folder written with a trailing slash", () => {
    passwdHome(`${home}/`);
    expect(
      run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1"),
    ).toContain("DEPLOYED version=1");
  });

  it("cleanup.sh changes nothing when HOME is not the account's home folder", () => {
    run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    const before = settingsText();
    passwdHome(join(tmpdir(), "the-real-home"));
    const output = runSplit(scriptOf(cleanupMessage()));

    expect(output).toMatch(/^CLEANUP-FAILED HOME is .+, not this account's home folder/m);
    expect(settingsText()).toBe(before);
    expect(existsSync(join(home, ".hephaestus"))).toBe(true);
  });

  it("deploy.sh stops when the tag points at another commit", () => {
    const script = scriptOf(deployMessage(1, "d".repeat(40), remote, "p-v1"));
    expect(() => run(script, "1", "d".repeat(40), remote, "p-v1")).toThrow(/DEPLOY-FAILED tag/);
  });

  it("deploy.sh stops when the tagged commit holds another version", () => {
    const script = scriptOf(deployMessage(2, sha, remote, "p-v1"));
    expect(() => run(script, "2", sha, remote, "p-v1")).toThrow(/holds version 1, expected 2/);
  });

  it("deploy.sh refuses to replace a real folder at a skill's path", () => {
    mkdirSync(join(home, ".hephaestus/codex/skills/probe"), { recursive: true });
    const script = scriptOf(deployMessage(1, sha, remote, "p-v1"));
    expect(() => run(script, "1", sha, remote, "p-v1")).toThrow(/is a real folder/);
  });

  it("set-claude-token.sh strips line breaks and keeps the rest of the settings", () => {
    run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    const secret = join(home, "secret");
    writeFileSync(secret, "sk-ant-oat01-abc\n  def\n");
    const script = /```bash\n([\s\S]*?)```/.exec(claudeSignInMessage())?.[1] ?? "";
    expect(run(script, secret).trim()).toBe("TOKEN-SET length=19");
    const settings = JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"), "utf8")) as {
      theme: string;
      providerInstances: Record<string, { environment?: { name: string; value: string }[] }>;
    };
    expect(settings.theme).toBe("dark");
    expect(settings.providerInstances["hephaestus-claude"]?.environment).toEqual([
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-abcdef", sensitive: true },
    ]);
  });

  it("set-claude-token.sh names Claude alone when the instance is not set up", () => {
    const secret = join(home, "secret");
    writeFileSync(secret, "sk-ant-oat01-abc\n");
    const script = /```bash\n([\s\S]*?)```/.exec(claudeSignInMessage())?.[1] ?? "";
    expect(() => run(script, secret)).toThrow(
      "TOKEN-FAILED Claude is not set up on this worker; deploy first",
    );
  });

  it("cleanup.sh fails and keeps ~/.hephaestus when T3's settings cannot be read", () => {
    run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    writeFileSync(join(home, ".t3/userdata/settings.json"), "{ not json");
    expect(() => run(scriptOf(cleanupMessage()))).toThrow();
    expect(readFileSync(join(home, ".hephaestus/claude/CLAUDE.md"), "utf8")).toBe("# Factory\n");
  });

  it("cleanup.sh removes the instances and ~/.hephaestus and keeps the owner's settings", () => {
    run(scriptOf(deployMessage(1, sha, remote, "p-v1")), "1", sha, remote, "p-v1");
    expect(run(scriptOf(cleanupMessage())).trim()).toBe(
      "CLEANED instances=hephaestus-claude,hephaestus-codex hephaestus=removed",
    );
    expect(JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"), "utf8"))).toEqual({
      theme: "dark",
    });
  });
});

describe("the settings writer", () => {
  const worker = fileURLToPath(new URL("../../templates/worker/", import.meta.url));

  it("lives in one template file, and each script that changes T3's settings carries it once", () => {
    const holders = readdirSync(worker).filter((name) =>
      readFileSync(join(worker, name), "utf8").includes("def update_settings("),
    );
    expect(holders).toEqual(["settings.py"]);
    for (const message of [
      deployMessage(1, SHA, "/r", "t"),
      cleanupMessage(),
      claudeSignInMessage(),
    ])
      expect(scriptOf(message).split("def update_settings(").length).toBe(2);
  });
});

describe("claudeSignInMessage", () => {
  it("asks the owner for the token in words that name Claude alone", () => {
    const request = /with label "([^"]*)", reason "([^"]*)"/.exec(claudeSignInMessage());
    expect(request?.[1]).toBe("Claude token");
    expect(request?.[2]).toContain("signs in Claude for the factory on this machine");
    expect(request?.slice(1).join(" ")).not.toMatch(/factory claude/i);
  });
});

describe("limitText", () => {
  it.each([
    "You've hit your usage limit. Try again at 8:02 AM.",
    "You've hit your limit · resets 8pm (Africa/Cairo)",
    "You've hit your session limit · resets 1:50am (Asia/Tokyo)",
    "5-hour limit reached ∙ resets 3pm",
    "429 Too Many Requests",
  ])("reads %j as a limit", (text) => {
    expect(limitText(text)).toBeDefined();
  });

  it.each(["Not logged in", "Invalid API key · Please run /login", "OAuth token has expired"])(
    "does not read %j as a limit",
    (text) => {
      expect(limitText(text)).toBeUndefined();
    },
  );
});

describe("read-usage.sh", () => {
  let home: string;
  let bin: string;
  let server: Server;
  let base: string;
  /** The requests the fake Claude API got, as method and path. */
  let requests: string[];

  const FIVE_HOUR = { utilization: 12, resets_at: "2026-11-25T15:00:00Z" };
  /** What the fake usage endpoint answers, and the headers of the fake one-token reply. */
  let usageBody: unknown;
  let messageHeaders: Record<string, string>;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "hephaestus-usage-"));
    bin = join(home, "bin");
    mkdirSync(bin);
    // A Codex app server that answers the read only with the factory's CODEX_HOME.
    writeFileSync(
      join(bin, "codex"),
      `#!/usr/bin/env python3
import json, os, sys
for line in sys.stdin:
    message = json.loads(line)
    if message.get("id") == 1:
        print(json.dumps({"id": 1, "result": {}}), flush=True)
    elif message.get("id") == 2:
        if os.environ.get("CODEX_HOME") != os.path.join(os.environ["HOME"], ".hephaestus", "codex"):
            print(json.dumps({"id": 2, "error": {"message": "wrong CODEX_HOME"}}), flush=True)
        elif os.path.exists(os.path.join(os.environ["HOME"], "codex-result.json")):
            print(json.dumps({"id": 2, "result": json.load(open(os.path.join(os.environ["HOME"], "codex-result.json")))}), flush=True)
        else:
            print(json.dumps({"id": 2, "result": {"rateLimits": {"primary": {"usedPercent": 30, "windowDurationMins": 300, "resetsAt": 1795618800}}}}), flush=True)
`,
      { mode: 0o755 },
    );
    requests = [];
    usageBody = { five_hour: FIVE_HOUR };
    messageHeaders = {
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1795618800",
      "anthropic-ratelimit-unified-7d-utilization": "0.5",
    };
    server = createServer((request, response) => {
      requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
      const token = request.headers.authorization;
      if (request.url === "/api/oauth/usage") {
        if (token === "Bearer full-token") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(usageBody));
        } else {
          const status: Record<string, number> = {
            "Bearer setup-token": 403,
            "Bearer limited-token": 429,
            "Bearer failing-token": 500,
          };
          response.writeHead(token === undefined ? 401 : (status[token] ?? 401));
          response.end("{}");
        }
        return;
      }
      response.writeHead(200, { "content-type": "application/json", ...messageHeaders });
      response.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(home, { recursive: true, force: true });
  });

  /** T3's file for a provider instance's sensitive variable, as T3 names it in its secret store. */
  function secretPath(instance: string, variable: string): string {
    const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
    return join(
      home,
      ".t3/userdata/secrets",
      `provider-env-${encode(instance)}-${encode(variable)}.bin`,
    );
  }

  function setUp(
    token: string | Record<string, unknown> | undefined,
    codexSignedIn: boolean,
  ): void {
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    const root = join(home, ".hephaestus");
    mkdirSync(join(root, "codex"), { recursive: true });
    if (codexSignedIn) writeFileSync(join(root, "codex/auth.json"), "{}");
    writeFileSync(
      join(home, ".t3/userdata/settings.json"),
      JSON.stringify({
        providerInstances: {
          "hephaestus-claude": {
            config: { homePath: join(root, "claude") },
            environment:
              token === undefined
                ? []
                : typeof token === "string"
                  ? [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: token, sensitive: true }]
                  : [{ name: "CLAUDE_CODE_OAUTH_TOKEN", sensitive: true, ...token }],
          },
          "hephaestus-codex": { config: { homePath: join(root, "codex") } },
        },
      }),
    );
  }

  async function read(): Promise<string> {
    const script =
      /```bash\n([\s\S]*?)```/.exec(usageReadMessage("claude-opus-5-5[1m]"))?.[1] ?? "";
    const path = join(home, "read-usage.sh");
    writeFileSync(path, script);
    const { stdout } = await promisify(execFile)("bash", [path, "claude-opus-5-5"], {
      cwd: home,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: home, ANTHROPIC_BASE_URL: base },
    });
    return stdout;
  }

  it("reads Claude's usage endpoint and the Codex app server with the worker's own sign-ins", async () => {
    // The model's context suffix is T3's, not the API's.
    expect(usageReadMessage("claude-opus-5-5[1m]")).toContain(
      "bash read-usage.sh 'claude-opus-5-5'",
    );
    setUp("full-token", true);
    const output = await read();
    expect(output).not.toContain("full-token");
    expect(parseFacts(output, "now")?.tools.python).toMatchObject({ present: true });
    expect(parseUsageRead(output, "now")).toEqual({
      claude: {
        at: "now",
        windows: [
          {
            kind: "five-hour",
            name: "5-hour",
            usedPercent: 12,
            resetsAt: "2026-11-25T15:00:00.000Z",
          },
        ],
      },
      codex: {
        at: "now",
        windows: [
          {
            kind: "five-hour",
            name: "5-hour",
            usedPercent: 30,
            resetsAt: "2026-11-25T15:00:00.000Z",
          },
        ],
      },
    });
    expect(requests).toEqual(["GET /api/oauth/usage"]);
  });

  it("reads Claude's windows from a one-token request when the setup token cannot read the usage endpoint", async () => {
    setUp("setup-token", true);
    const output = await read();
    expect(parseUsageRead(output, "now").claude).toEqual({
      at: "now",
      windows: [
        {
          kind: "five-hour",
          name: "5-hour",
          usedPercent: 25,
          resetsAt: "2026-11-25T15:00:00.000Z",
        },
        { kind: "weekly", name: "weekly", usedPercent: 50, resetsAt: null },
      ],
    });
    expect(requests).toEqual(["GET /api/oauth/usage", "POST /v1/messages"]);
  });

  it("reads Claude's usage with the token T3 moved into its secret store", async () => {
    // T3 keeps a sensitive variable out of settings.json once it saves its settings itself.
    setUp({ value: "", valueRedacted: true }, true);
    mkdirSync(join(home, ".t3/userdata/secrets"), { recursive: true });
    writeFileSync(secretPath("hephaestus-claude", "CLAUDE_CODE_OAUTH_TOKEN"), "full-token", {
      mode: 0o600,
    });
    const output = await read();
    expect(output).not.toContain("full-token");
    expect(parseUsageRead(output, "now").claude).toEqual({
      at: "now",
      windows: [
        {
          kind: "five-hour",
          name: "5-hour",
          usedPercent: 12,
          resetsAt: "2026-11-25T15:00:00.000Z",
        },
      ],
    });
    expect(requests).toEqual(["GET /api/oauth/usage"]);
  });

  it("reads Claude's windows from a one-token request when the usage endpoint is rate limited or fails", async () => {
    for (const token of ["limited-token", "failing-token"]) {
      requests = [];
      setUp(token, true);
      expect(
        parseUsageRead(await read(), "now").claude.windows?.map((window) => window.name),
      ).toEqual(["5-hour", "weekly"]);
      expect(requests).toEqual(["GET /api/oauth/usage", "POST /v1/messages"]);
    }

    messageHeaders = {};
    setUp("limited-token", true);
    expect(parseUsageRead(await read(), "now").claude).toEqual({
      at: "now",
      error:
        "Claude answered 429 to the usage request, and 200 with no usage in its headers to the one-token request",
    });
  });

  it("keeps a usage reply longer than a reason whole, for both providers", async () => {
    const weekly = (percent: number, model: string): Record<string, unknown> => ({
      kind: "weekly_scoped",
      percent,
      resets_at: "2026-11-28T00:00:00Z",
      scope: { model: { display_name: model } },
    });
    usageBody = {
      five_hour: FIVE_HOUR,
      seven_day: { utilization: 40, resets_at: "2026-11-28T00:00:00Z" },
      limits: [weekly(76, "Opus"), weekly(20, "Sonnet"), weekly(5, "Haiku")],
    };
    const limit = (id: string, used: number): Record<string, unknown> => ({
      limitId: id,
      limitName: `limit ${id}`,
      primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1795618800 },
      secondary: { usedPercent: used + 1, windowDurationMins: 10080, resetsAt: 1795996800 },
    });
    const codexResult = {
      rateLimitsByLimitId: { codex: limit("codex", 10), spark: limit("spark", 20) },
    };
    writeFileSync(join(home, "codex-result.json"), JSON.stringify(codexResult));
    setUp("full-token", true);
    let output = await read();
    for (const line of output.trim().split("\n")) expect(line.length).toBeGreaterThan(300);
    let reads = parseUsageRead(output, "now");
    expect(reads.claude.windows?.map((window) => window.name)).toEqual([
      "5-hour",
      "weekly",
      "weekly Opus",
      "weekly Sonnet",
      "weekly Haiku",
    ]);
    expect(
      reads.codex.windows?.map((window) => `${window.name} ${String(window.usedPercent)}`),
    ).toEqual(["5-hour 10", "weekly 11", "5-hour limit spark 20", "weekly limit spark 21"]);

    // The one-token reply's headers, with the 5-hour, weekly, and per-model windows.
    messageHeaders = {
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1795618800",
      "anthropic-ratelimit-unified-5h-status": "allowed",
      "anthropic-ratelimit-unified-7d-utilization": "0.5",
      "anthropic-ratelimit-unified-7d-reset": "1795996800",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d_opus-utilization": "0.8",
      "anthropic-ratelimit-unified-7d_opus-reset": "1795996800",
      "anthropic-ratelimit-unified-7d_sonnet-utilization": "0.1",
      "anthropic-ratelimit-unified-7d_sonnet-reset": "1795996800",
    };
    setUp("setup-token", true);
    output = await read();
    const claudeLine = output.split("\n").find((line) => line.startsWith("USAGE claude-headers"));
    expect(claudeLine?.length).toBeGreaterThan(300);
    reads = parseUsageRead(output, "now");
    expect(
      reads.claude.windows?.map((window) => `${window.name} ${String(window.usedPercent)}`),
    ).toEqual(["5-hour 25", "weekly 50", "weekly Opus 80", "weekly Sonnet 10"]);
  });

  it("names what each provider's read is missing: a token, its stored value, a valid token, or the setup", async () => {
    setUp(undefined, false);
    expect(parseUsageRead(await read(), "now")).toEqual({
      claude: {
        at: "now",
        error:
          "T3's settings on this worker give the Factory Claude instance no CLAUDE_CODE_OAUTH_TOKEN; sign in Claude on the Machines page to store one",
      },
      codex: { at: "now", error: "Codex is not signed in on this worker" },
    });

    setUp({ value: "", valueRedacted: true }, true);
    expect(parseUsageRead(await read(), "now").claude).toEqual({
      at: "now",
      error:
        "T3's secret store on this worker has no value for the Factory Claude instance's CLAUDE_CODE_OAUTH_TOKEN",
    });

    setUp({ value: "", secret: { provider: "vault", reference: "claude" } }, true);
    expect(parseUsageRead(await read(), "now").claude).toEqual({
      at: "now",
      error:
        "the Factory Claude instance takes its CLAUDE_CODE_OAUTH_TOKEN from a secret provider, which this read cannot use",
    });

    setUp("", true);
    expect(parseUsageRead(await read(), "now").claude).toEqual({
      at: "now",
      error:
        "the Factory Claude instance's CLAUDE_CODE_OAUTH_TOKEN is empty in T3's settings on this worker",
    });

    requests = [];
    setUp("expired-token", true);
    expect(parseUsageRead(await read(), "now").claude).toEqual({
      at: "now",
      error: "Claude answered 401: it does not accept the Factory Claude instance's token",
    });
    expect(requests).toEqual(["GET /api/oauth/usage"]);
    expect(requests.join()).not.toContain("expired-token");

    rmSync(join(home, ".t3/userdata/settings.json"));
    expect(parseUsageRead(await read(), "now")).toEqual({
      claude: { at: "now", error: "Claude is not set up on this worker; deploy first" },
      codex: { at: "now", error: "Codex is not set up on this worker; deploy first" },
    });
  });
});

describe("remove-worktrees.sh", () => {
  let root: string;
  let clone: string;
  let head: string;
  const script = (): string =>
    scriptOf(worktreesMessage([{ clone: "/unused", ref: "x-task-1", head: null }]));

  function git(dir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  function remove(...args: string[]): string {
    const path = join(root, "remove-worktrees.sh");
    writeFileSync(path, script());
    return execFileSync("bash", [path, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  /** A worktree on a new branch from `base`, as T3 makes one for a thread. */
  function worktree(branch: string, base = "origin/main"): string {
    const path = join(root, "worktrees", branch.replace("/", "-"));
    git(clone, "worktree", "add", "-q", "-b", branch, path, base);
    return path;
  }

  function commitAndPush(path: string, branch: string): string {
    writeFileSync(join(path, `${branch.replace("/", "-")}.txt`), "work\n");
    git(path, "add", "-A");
    git(path, "commit", "-qm", "work");
    git(path, "push", "-q", "origin", branch);
    return git(path, "rev-parse", "HEAD");
  }

  const worktrees = (): string => git(clone, "worktree", "list");
  const branches = (): string[] =>
    git(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hephaestus-worktrees-"));
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "README"), "app\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "init");
    git(seed, "push", "-q", origin, "main");
    clone = join(root, ".hephaestus/projects/octo__app");
    execFileSync("git", ["clone", "-q", origin, clone]);
    const implement = worktree("factory/x-task-1");
    head = commitAndPush(implement, "factory/x-task-1");
    worktree("review/x-task-1-1", "origin/factory/x-task-1");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("removes every worktree and local branch of the task, and nothing of another task", () => {
    const other = worktree("factory/x-task-10");
    worktree("review/x-task-10-1", "origin/main");

    const output = remove(clone, "x-task-1", head);

    expect(parseWorktrees(output)).toEqual({
      done: true,
      removed: ["x-task-1"],
      kept: {},
      retry: {},
    });
    expect(existsSync(join(root, "worktrees/factory-x-task-1"))).toBe(false);
    expect(existsSync(join(root, "worktrees/review-x-task-1-1"))).toBe(false);
    expect(worktrees()).not.toContain("[factory/x-task-1]");
    expect(worktrees()).not.toContain("[review/x-task-1-1]");
    expect(worktrees()).toContain(other);
    expect(branches().sort()).toEqual(["factory/x-task-10", "main", "review/x-task-10-1"]);
    // The branch on the remote stays.
    expect(git(clone, "ls-remote", "origin", "factory/x-task-1")).toContain(head);
  });

  it("removes a review worktree that the review detached from its branch, and not another task's", () => {
    const review = join(root, "worktrees/review-x-task-1-1");
    git(review, "checkout", "-q", "--detach", head);
    git(review, "checkout", "-q", "--detach", "origin/main");
    const other = worktree("review/x-task-10-1");
    git(other, "checkout", "-q", "--detach", "origin/main");

    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
    expect(existsSync(review)).toBe(false);
    expect(worktrees()).not.toContain(review);
    expect(existsSync(other)).toBe(true);
    expect(worktrees()).toContain(other);
  });

  it("removes a worktree that has a submodule checked out", () => {
    const sub = join(root, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    writeFileSync(join(sub, "lib.txt"), "lib\n");
    git(sub, "add", "-A");
    git(sub, "commit", "-qm", "lib");
    const implement = join(root, "worktrees/factory-x-task-1");
    git(implement, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib");
    git(implement, "commit", "-qm", "add lib");
    git(implement, "push", "-q", "origin", "factory/x-task-1");
    expect(git(implement, "status", "--porcelain")).toBe("");

    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
    expect(existsSync(implement)).toBe(false);
  });

  it("removes a review worktree left on a commit the implement branch force-pushed over", () => {
    const implement = join(root, "worktrees/factory-x-task-1");
    git(implement, "commit", "-q", "--amend", "-m", "work, rebased");
    git(implement, "push", "-q", "--force-with-lease", "origin", "factory/x-task-1");
    const rebased = git(implement, "rev-parse", "HEAD");

    const output = remove(clone, "x-task-1", rebased);

    expect(output).not.toContain("WORKTREE-KEPT");
    expect(parseWorktrees(output).removed).toEqual(["x-task-1"]);
    expect(existsSync(join(root, "worktrees/review-x-task-1-1"))).toBe(false);
    expect(branches()).toEqual(["main"]);
  });

  it("counts commits in the PR's head as pushed after GitHub deleted the merged branch", () => {
    git(clone, "update-ref", "-d", "refs/remotes/origin/factory/x-task-1");

    expect(parseWorktrees(remove(clone, "x-task-1", "-")).kept["x-task-1"]).toMatch(
      /unpushed commits on factory\/x-task-1/,
    );
    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
  });

  it("keeps the task's worktrees and branches, and says why, when work in them is not pushed", () => {
    const implement = join(root, "worktrees/factory-x-task-1");
    writeFileSync(join(implement, "draft.txt"), "not committed\n");

    expect(parseWorktrees(remove(clone, "x-task-1", head)).kept["x-task-1"]).toBe(
      `uncommitted changes in ${implement}`,
    );

    git(implement, "add", "-A");
    git(implement, "commit", "-qm", "local only");
    expect(parseWorktrees(remove(clone, "x-task-1", head)).kept["x-task-1"]).toBe(
      "unpushed commits on factory/x-task-1",
    );
    expect(existsSync(implement)).toBe(true);
    expect(branches()).toContain("factory/x-task-1");
    expect(branches()).toContain("review/x-task-1-1");
  });

  it("reports a git failure as one to retry, not as work to keep, and finishes on the rerun", () => {
    const review = join(root, "worktrees/review-x-task-1-1");
    git(clone, "worktree", "lock", review);

    const first = parseWorktrees(remove(clone, "x-task-1", head));
    expect(first.kept).toEqual({});
    expect(first.removed).toEqual([]);
    expect(first.retry["x-task-1"]).toMatch(/^git could not remove .*review-x-task-1-1/);
    expect(existsSync(review)).toBe(true);

    git(clone, "worktree", "unlock", review);
    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
    expect(existsSync(review)).toBe(false);
    expect(branches()).toEqual(["main"]);
  });

  it("finishes the removal when a worktree folder or the clone is already gone, and again on a rerun", () => {
    rmSync(join(root, "worktrees/factory-x-task-1"), { recursive: true });

    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
    expect(worktrees()).not.toContain("x-task-1");
    expect(branches()).toEqual(["main"]);
    expect(parseWorktrees(remove(clone, "x-task-1", head)).removed).toEqual(["x-task-1"]);
    expect(parseWorktrees(remove(join(root, "missing"), "x-task-1", head)).removed).toEqual([
      "x-task-1",
    ]);
  });
});
