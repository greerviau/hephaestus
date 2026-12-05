import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const SERVICE_NAME = "hephaestus.service";
export const GATEWAY_SERVICE_NAME = "hephaestus-hermes-gateway.service";

export interface Paths {
  home: string;
  root: string;
  config: string;
  state: string;
  baseline: string;
  backups: string;
  secrets: string;
  /** The dashboard's local CA, its HTTPS certificate, and their keys. */
  tls: string;
  /** The factory Hermes root: a Hermes home of its own, separate from the owner's. */
  hermes: string;
  /** Held while an update runs, from the dashboard or a shell. */
  updateLock: string;
  unit: string;
  /** The factory Hermes gateway's unit, beside Hephaestus's own. */
  gatewayUnit: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.HOME ?? homedir();
  const root = join(home, ".hephaestus");
  // The XDG spec says to ignore an empty or relative XDG_CONFIG_HOME.
  const xdg = env.XDG_CONFIG_HOME;
  const configHome = xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, ".config");
  return {
    home,
    root,
    config: join(root, "config.json"),
    state: join(root, "state.db"),
    baseline: join(root, "baseline.json"),
    backups: join(root, "backups"),
    secrets: join(root, "secrets.json"),
    tls: join(root, "tls"),
    hermes: join(root, "hermes"),
    updateLock: join(root, "update.lock"),
    unit: join(configHome, "systemd", "user", SERVICE_NAME),
    gatewayUnit: join(configHome, "systemd", "user", GATEWAY_SERVICE_NAME),
  };
}
