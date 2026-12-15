import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import type { Database } from "../store.js";
import type { SecretsFile } from "../config/secrets.js";
import type { ConfigStore } from "../config/store.js";
import type { Paths } from "../paths.js";
import type { ServiceManager } from "../service.js";
import { FactoryBoard } from "./board.js";
import type { HermesRun } from "./cli.js";
import { gatewayUnitFile } from "./gateway.js";
import { installModelPlugin, pluginDigest } from "./plugin.js";
import { FactoryProfiles, shippedInstructionsChanged } from "./profiles.js";
import type { FactoryPause } from "../factory/pause.js";

import { ROLE_NAMES, type RoleName } from "../config/document.js";
import { LEAD_RUNS } from "../factory/lead-runs.js";
import { roleToolsDigest } from "../factory/mcp.js";
import { getMeta, setMeta } from "../meta.js";
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Each factory profile's bearer token for Hephaestus's MCP server. */
export function mcpTokenSecret(role: RoleName): string {
  return `hermes-mcp-token-${role}`;
}
const MCP_TOKEN_ENV = "HEPHAESTUS_MCP_TOKEN";
/** The factory MCP tools and Hermes plugin the gateway was last started or restarted with. */
const GATEWAY_TOOLS_KEY = "hermes_gateway_tools";
/** The chat profile, whose turns run the plugin's channel metadata hook. */
const CHAT_ROLE: RoleName = "communicator";

/**
 * What the gateway loads only when it starts: the roles' MCP tools, the plugin's hooks, and the
 * board dispatcher's settings.
 */
function gatewayLoads(): string {
  return createHash("sha256")
    .update(`${roleToolsDigest()}\0${pluginDigest()}\0kanban.max_spawn=${String(LEAD_RUNS)}`)
    .digest("hex");
}

/** Whether this build offers the roles MCP tools, a plugin, or dispatcher settings the running factory gateway has not loaded. */
function gatewayToolsChanged(db: Database): boolean {
  return getMeta(db, GATEWAY_TOOLS_KEY) !== gatewayLoads();
}

/** Records that the factory gateway has loaded this build's MCP tools, plugin, and dispatcher settings. */
export function recordGatewayTools(db: Database): void {
  setMeta(db, GATEWAY_TOOLS_KEY, gatewayLoads());
}

interface SyncOptions {
  paths: Paths;
  store: ConfigStore;
  db: Database;
  secrets: SecretsFile;
  hermesPath: string;
  /** Runs `hermes` against the factory root. */
  run: HermesRun;
  /** The factory gateway's unit, and the path its file lives at. */
  service: ServiceManager & { active(): boolean; start(): void; restart(): void };
  gatewayUnitPath: string;
  /** Where the factory profiles reach Hephaestus's MCP server. */
  mcpUrl: string;
  /** The factory's pause, whose marker the roles' cron jobs read once the root exists. */
  pause?: Pick<FactoryPause, "syncMarker">;
}

/**
 * Brings the factory Hermes root in line with the current config version:
 * root settings, the factory board, the role profiles, and the
 * factory gateway's unit. Safe to run again; each step checks first.
 */
export async function syncFactoryHermes(options: SyncOptions): Promise<void> {
  const { paths, run } = options;
  mkdirSync(paths.hermes, { recursive: true, mode: 0o700 });
  options.pause?.syncMarker();
  const hermes = { root: paths.hermes, run };

  // Tasks move only through Hephaestus: no model-driven triage, and no Hermes
  // reviewer spawned for tasks sitting in `review`.
  await run(["config", "set", "kanban.auto_decompose", "false"]);
  await run(["config", "set", "kanban.review_dispatch", "false"]);
  await run(["config", "set", "kanban.max_spawn", String(LEAD_RUNS)]);
  await new FactoryBoard(hermes).ensure();
  await installModelPlugin(hermes);

  const version = options.store.current();
  if (version === undefined) throw new Error("There is no config version to apply.");
  const tokenFor = (role: RoleName): string => {
    let token = options.secrets.get(mcpTokenSecret(role));
    if (token === undefined) {
      token = randomBytes(32).toString("base64url");
      options.secrets.set(mcpTokenSecret(role), token);
    }
    return token;
  };
  await new FactoryProfiles(hermes, options.db).sync(version.document, version.id, (role) => ({
    url: options.mcpUrl,
    tokenEnv: MCP_TOKEN_ENV,
    token: tokenFor(role),
  }));
  // After the profile sync, which can replace the profile's files.
  await installModelPlugin(hermes, CHAT_ROLE);
  // Kanban workers load plugins from the lead's home; the plugin names each call's board task.
  await installModelPlugin(hermes, "lead");

  if (!existsSync(options.gatewayUnitPath)) {
    options.service.install(gatewayUnitFile(options.hermesPath, paths.hermes));
  } else if (gatewayToolsChanged(options.db) && options.service.active()) {
    // Hermes lists the MCP tools and reads the dispatcher's settings only when the gateway starts,
    // so a gateway from before an update that changed them never uses the new ones.
    options.service.restart();
  } else {
    // A start that failed after the unit was written is retried here.
    options.service.start();
  }
  recordGatewayTools(options.db);
}

/**
 * Applies the current config version to the factory Hermes root again when this build ships
 * role instructions the root has not been given, or MCP tools the factory gateway has not
 * loaded, as after an update. A root without any role profile is not set up yet, and its first
 * deploy brings them. A sync that fails leaves the
 * instructions unrecorded, so the next call tries again. Returns whether it synced; `sync`
 * returns why it failed, if it did.
 */
export async function applyShippedInstructions(options: {
  db: Database;
  store: ConfigStore;
  hermesRoot: string;
  sync: () => Promise<string | undefined>;
}): Promise<boolean> {
  // Any role's profile means a deploy set the root up; a role a later build added has none yet,
  // and this sync creates it.
  const ready = ROLE_NAMES.some((role) => existsSync(join(options.hermesRoot, "profiles", role)));
  // The sync applies the current version, which is an approved one when none is deployed.
  const deployed = options.store.current()?.state === "deployed";
  const changed = shippedInstructionsChanged(options.db) || gatewayToolsChanged(options.db);
  if (!ready || !deployed || !changed) return false;
  const error = await options.sync();
  if (error !== undefined) console.error(`Applying the shipped role instructions failed: ${error}`);
  return true;
}
