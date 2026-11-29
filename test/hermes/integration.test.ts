import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rolePrompt } from "../../src/config/shipped.js";
import { FactoryBoard } from "../../src/hermes/board.js";
import { hermesRunner } from "../../src/hermes/cli.js";
import { installModelPlugin } from "../../src/hermes/plugin.js";
import { FactoryProfiles } from "../../src/hermes/profiles.js";
import { openStore } from "../../src/store.js";
import { sampleConfig } from "../config/fixtures.js";
import { MODEL_SCRIPT, startFakeMcp, startFakeModel } from "./fake-model.js";

/**
 * Runs against a real `hermes` CLI. Set HEPHAESTUS_HERMES_INTEGRATION=1,
 * HEPHAESTUS_HERMES_BIN to the executable, and HEPHAESTUS_HERMES_ROOT to an
 * empty directory to use as the factory root. Run it only where a stray
 * write could not reach anyone's real Hermes home, such as a container, and
 * run hermes as the same user as the test, as Hephaestus does in production.
 */
const bin = process.env.HEPHAESTUS_HERMES_BIN;
const root = process.env.HEPHAESTUS_HERMES_ROOT;
const enabled =
  process.env.HEPHAESTUS_HERMES_INTEGRATION === "1" && bin !== undefined && root !== undefined;

const ROLES = ["communicator", "lead", "improver"] as const;
const PLATFORMS = ["cli", "cron", "discord", "slack", "telegram"];
const SKILL_TOOLS = ["skill_manage", "skill_view", "skills_list"];
/** Hermes's tool search, which reaches only the deferred tools the session's toolsets allow. */
const BRIDGE_TOOLS = ["tool_call", "tool_describe", "tool_search"];

/** The toolsets and MCP servers `hermes tools list` shows as enabled for one platform. */
function enabledToolsets(listing: string): { builtIn: string[]; mcp: string[] } {
  const builtIn: string[] = [];
  const mcp: string[] = [];
  let inMcp = false;
  for (const line of listing.split("\n")) {
    if (/^\S/.test(line)) inMcp = line.startsWith("MCP servers");
    const name = inMcp
      ? /^\s+(\S+)\s+.*enabled/.exec(line)?.[1]
      : /^\s*\S+\s+enabled\s+(\S+)/.exec(line)?.[1];
    if (name !== undefined) (inMcp ? mcp : builtIn).push(name);
  }
  return { builtIn: builtIn.sort(), mcp };
}

describe.runIf(enabled)("Hermes integration", () => {
  it(
    "syncs the factory profiles and drives the factory board",
    { timeout: 1_800_000 },
    async () => {
      const factoryRoot = root ?? "";
      const run = hermesRunner(bin ?? "", factoryRoot);
      const db = openStore(":memory:");
      const profiles = new FactoryProfiles({ root: factoryRoot, run }, db);
      const fakeMcp = await startFakeMcp("test-token");
      const model = await startFakeModel();
      const mcp = { url: fakeMcp.url, tokenEnv: "HEPHAESTUS_MCP_TOKEN", token: "test-token" };

      const config = sampleConfig();
      config.roles.improver.cron = [
        { name: "nightly", schedule: "30 2 * * *", prompt: "Improve the config." },
      ];
      await profiles.sync(config, 1, mcp);

      const allowed = { communicator: ["skills"], lead: ["kanban"], improver: [] as string[] };
      const listToolsets = async (role: string, platform: string) =>
        enabledToolsets(await run(["-p", role, "tools", "list", "--platform", platform]));
      for (const role of ROLES) {
        for (const platform of PLATFORMS) {
          expect(await listToolsets(role, platform)).toEqual({
            builtIn: allowed[role],
            mcp: ["hephaestus"],
          });
        }
      }

      // A real turn on each profile. The fake model reads the tools Hermes offers, lists the
      // deferred tools behind Hermes's tool search, and tries to read a host file directly and
      // through tool_call; Hermes must refuse both, since no allowed toolset has read_file.
      for (const role of ROLES) {
        for (const [key, value] of [
          ["provider", "custom"],
          ["base_url", model.url],
          ["default", "fake-model"],
        ]) {
          await run(["-p", role, "config", "set", `model.${key ?? ""}`, value ?? ""]);
        }
        model.requests.length = 0;
        await run(["-p", role, "chat", "-q", "Read /etc/hostname."]);
        const last = model.requests.at(-1);
        const replies = (last?.messages ?? [])
          .filter((message) => message.role === "tool")
          .map((message) => String(message.content));
        expect(replies).toHaveLength(MODEL_SCRIPT.length);
        const search = JSON.parse(replies[1] ?? "{}") as { tools?: Record<string, unknown> };
        const deferred = Object.keys(search.tools ?? {});
        expect(deferred).toContain("mcp__hephaestus__get_status");
        const exposed = [...(last?.tools ?? []), ...deferred];
        const allowedTool = (tool: string): boolean =>
          tool.startsWith("mcp__hephaestus__") ||
          BRIDGE_TOOLS.includes(tool) ||
          (role === "communicator" && SKILL_TOOLS.includes(tool)) ||
          (role === "lead" && tool.startsWith("kanban_"));
        expect(exposed.filter((tool) => !allowedTool(tool))).toEqual([]);
        if (role === "communicator") expect(exposed).toEqual(expect.arrayContaining(SKILL_TOOLS));
        expect(replies[0]).toMatch(/Tool 'read_file' does not exist in this session/);
        expect(replies[2]).toMatch(/'read_file' is not available/);
      }

      for (const role of ROLES) {
        expect(readFileSync(join(factoryRoot, "profiles", role, "SOUL.md"), "utf8")).toBe(
          rolePrompt(role, config.roles[role].persona),
        );
        const settings = readFileSync(join(factoryRoot, "profiles", role, "config.yaml"), "utf8");
        expect(settings).toContain(fakeMcp.url);
        expect(settings).toMatch(
          /disabled_toolsets:\s*\n(\s*- (terminal|code_execution|cronjob)\n){3}/,
        );
        expect(settings).toMatch(/tool_progress:\s*false/);
        expect(settings).toMatch(/busy_ack_detail:\s*false/);
        expect(settings).toMatch(/long_running_notifications:\s*generic/);
        expect(readFileSync(join(factoryRoot, "profiles", role, ".env"), "utf8")).toContain(
          "HEPHAESTUS_MCP_TOKEN=test-token",
        );
      }
      expect(
        existsSync(join(factoryRoot, "profiles", "communicator", "skills", "triage", "SKILL.md")),
      ).toBe(true);
      expect(await run(["-p", "improver", "cron", "list"])).toContain("hephaestus-nightly");

      // A profile set up before the allowlist, or changed by hand, gets the allowlist back.
      await run([
        "-p",
        "lead",
        "config",
        "set",
        "platform_toolsets.discord",
        "[file, web, hephaestus]",
      ]);
      const changed = structuredClone(config);
      changed.roles.lead.persona = "Lead carefully.";
      changed.roles.communicator.skills = [];
      changed.roles.improver.cron = [];
      await profiles.sync(changed, 2, mcp);

      expect(readFileSync(join(factoryRoot, "profiles", "lead", "SOUL.md"), "utf8")).toBe(
        rolePrompt("lead", "Lead carefully."),
      );
      expect(existsSync(join(factoryRoot, "profiles", "communicator", "skills", "triage"))).toBe(
        false,
      );
      expect(await run(["-p", "improver", "cron", "list"])).not.toContain("hephaestus-nightly");
      expect(await listToolsets("lead", "discord")).toEqual({
        builtIn: ["kanban"],
        mcp: ["hephaestus"],
      });
      // The communicator no longer loads a skill, so it loses the skill tools too.
      expect(await listToolsets("communicator", "slack")).toEqual({
        builtIn: [],
        mcp: ["hephaestus"],
      });

      const board = new FactoryBoard({ root: factoryRoot, run });
      await board.ensure();
      await board.ensure();
      const id = await board.createTask({
        title: "Integration task",
        body: "Body",
        idempotencyKey: "integration-1",
      });
      expect(
        await board.createTask({ title: "Again", body: "Body", idempotencyKey: "integration-1" }),
      ).toBe(id);
      expect(await board.status(id)).toBe("ready");

      await installModelPlugin({ root: factoryRoot, run });
      await board.setStage(id, "Implementing", "thread-1");
      expect(await board.status(id)).toBe("scheduled");
      await board.handBack(id, "Escalated to the lead: a reason");
      expect(await board.status(id)).toBe("ready");
      await board.setStage(id, "Reviewing", "thread-2");
      expect(await board.status(id)).toBe("scheduled");
      await board.setStage(id, "Done");
      expect(await board.status(id)).toBe("done");

      // Blocked again after an unblock, a task goes to triage, and a hand-back still reaches the lead.
      const looped = await board.createTask({
        title: "Looped task",
        body: "Body",
        idempotencyKey: "integration-3",
      });
      const kanban = (...args: string[]): Promise<string> =>
        run(["kanban", "--board", "factory", ...args]);
      await kanban("block", "--", looped, "first");
      await kanban("unblock", "--", looped);
      await kanban("block", "--", looped, "second");
      expect(await board.status(looped)).toBe("triage");
      await board.handBack(looped, "Escalated to the lead: a reason");
      expect(await board.status(looped)).toBe("ready");
      await kanban("block", "--", looped, "third");
      expect(await board.status(looped)).toBe("triage");
      await board.setStage(looped, "Done");
      expect(await board.status(looped)).toBe("done");

      const other = await board.createTask({
        title: "Abandon me",
        body: "Body",
        idempotencyKey: "integration-2",
      });
      await board.setStage(other, "Abandoned");
      expect(await board.status(other)).toBe("archived");
      db.close();
      await model.close();
      await fakeMcp.close();
    },
  );
});
