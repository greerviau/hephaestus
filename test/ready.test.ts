import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waitForDashboard } from "../src/ready.js";
import { ensureDashboardCertificate, tlsFiles } from "../src/tls.js";
import { TEST_TLS, TEST_TLS_DIR } from "./tls.js";

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
});

async function listen(instanceId: string): Promise<number> {
  server = createServer(TEST_TLS, (_request, response) => {
    response.writeHead(200, { "x-hephaestus-instance": instanceId });
    response.end();
  });
  const running = server;
  await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve));
  return (running.address() as AddressInfo).port;
}

describe("waitForDashboard", () => {
  it("resolves when this install's dashboard answers on the port", async () => {
    const port = await listen("mine");

    await expect(
      waitForDashboard(
        { port, instanceId: "mine", caFile: tlsFiles(TEST_TLS_DIR).ca },
        { timeoutMs: 2000 },
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects when another server holds the port", async () => {
    const port = await listen("someone-else");

    await expect(
      waitForDashboard(
        { port, instanceId: "mine", caFile: tlsFiles(TEST_TLS_DIR).ca },
        { timeoutMs: 500 },
      ),
    ).rejects.toThrow(/did not answer on port/);
  });

  it("rejects a server whose certificate this install's CA did not sign", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hephaestus-ready-"));
    const port = await listen("mine");
    ensureDashboardCertificate(dir, ["127.0.0.1"]);

    try {
      await expect(
        waitForDashboard(
          { port, instanceId: "mine", caFile: tlsFiles(dir).ca },
          { timeoutMs: 500 },
        ),
      ).rejects.toThrow(/did not answer on port/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for the CA file a service that is still starting writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hephaestus-ready-"));
    const caFile = join(dir, "ca.pem");
    const port = await listen("mine");
    setTimeout(() => {
      writeFileSync(caFile, TEST_TLS.ca);
    }, 300);

    try {
      await expect(
        waitForDashboard({ port, instanceId: "mine", caFile }, { timeoutMs: 3000, intervalMs: 50 }),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects when nothing listens", async () => {
    const port = await listen("closing");
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;

    await expect(
      waitForDashboard(
        { port, instanceId: "mine", caFile: tlsFiles(TEST_TLS_DIR).ca },
        { timeoutMs: 500 },
      ),
    ).rejects.toThrow(/did not answer on port/);
  });
});
