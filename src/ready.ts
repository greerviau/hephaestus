import { readFileSync } from "node:fs";
import { get } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.js";
import { INSTANCE_HEADER } from "./server.js";

/**
 * Polls the dashboard on loopback until it answers with this install's
 * instance id over HTTPS with a certificate from the CA in `caFile`. Another
 * server on the same port does not count.
 */
export async function waitForDashboard(
  config: Pick<Config, "port" | "instanceId"> & { caFile: string },
  { timeoutMs = 15_000, intervalMs = 250 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = `https://127.0.0.1:${String(config.port)}/login`;
  while (Date.now() < deadline) {
    // Read on each try: a service starting for the first time writes the CA before it listens.
    const ca = readCa(config.caFile);
    if (ca !== undefined && (await instanceAt(url, ca, intervalMs * 4)) === config.instanceId) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `The dashboard did not answer on port ${String(config.port)} within ${String(timeoutMs / 1000)} s. ` +
      "Check `journalctl --user -u hephaestus.service`; another program may hold the port.",
  );
}

/** The instance id the server at `url` answers with, or undefined when it does not answer. */
function instanceAt(url: string, ca: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const request = get(url, { ca, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      response.resume();
      const instance = response.headers[INSTANCE_HEADER];
      resolve(typeof instance === "string" ? instance : undefined);
    });
    request.on("error", () => {
      resolve(undefined);
    });
  });
}

function readCa(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
