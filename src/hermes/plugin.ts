import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FactoryHermes } from "./cli.js";

/** `templates/hermes/plugin/hephaestus` in the repo; the same relative path works from `src/` and `dist/`. */
const SOURCE = fileURLToPath(new URL("../../templates/hermes/plugin/hephaestus/", import.meta.url));
export const PLUGIN_NAME = "hephaestus";

function pluginFiles(): string[] {
  return readdirSync(SOURCE)
    .filter((name) => lstatSync(join(SOURCE, name)).isFile())
    .sort();
}

/** A digest of the plugin this build ships; a gateway loads plugins only when it starts. */
export function pluginDigest(): string {
  const hash = createHash("sha256");
  for (const name of pluginFiles())
    hash
      .update(name)
      .update("\0")
      .update(readFileSync(join(SOURCE, name)));
  return hash.digest("hex");
}

/**
 * Installs and enables the plugin that adds `hermes hephaestus`, which the
 * planning model page uses to set the factory Hermes's provider and model. It goes in
 * the factory root, or in one of its profiles when `profile` is given, so the
 * owner's own Hermes never loads it. A profile's turns load plugins from the
 * profile's own home, so the chat profile needs its own copy for the plugin's
 * channel metadata hook.
 */
export async function installModelPlugin(hermes: FactoryHermes, profile?: string): Promise<void> {
  const home = profile === undefined ? hermes.root : join(hermes.root, "profiles", profile);
  const target = join(home, "plugins", PLUGIN_NAME);
  mkdirSync(target, { recursive: true, mode: 0o755 });
  for (const name of pluginFiles()) copyFileSync(join(SOURCE, name), join(target, name));
  await hermes.run([
    ...(profile === undefined ? [] : ["-p", profile]),
    "plugins",
    "enable",
    PLUGIN_NAME,
  ]);
}
