import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import type { Server } from "node:https";
import { TEST_TLS } from "./tls.js";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setMeta } from "../src/meta.js";
import { createDashboardServer } from "../src/server.js";
import { type Checkpoint, checkpoint, openStore } from "../src/store.js";
import { pragma, writeMegabytes } from "./store-writes.js";

let dir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function storePath(): string {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-checkpoints-"));
  return join(dir, "state.db");
}

describe("checkpoint", () => {
  it("checkpoints a store's WAL on a worker thread", async () => {
    const path = storePath();
    const db = openStore(path);
    writeMegabytes(db, 8);
    const before = statSync(path).size;

    const result = await checkpoint(db);

    expect(result?.busy).toBe(false);
    expect(result?.log).toBeGreaterThan(2000);
    expect(result?.checkpointed).toBe(result?.log);
    expect(statSync(path).size).toBeGreaterThan(before + 8_000_000);
    db.close();
  });

  it("answers a dashboard request and a write while the worker holds a checkpoint", async () => {
    const path = storePath();
    const db = openStore(path);
    writeMegabytes(db, 8);
    const server: Server = createDashboardServer({
      db,
      instanceId: "test-instance",
      tls: TEST_TLS,
      routes: [],
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const hold = new Int32Array(new SharedArrayBuffer(8));
    hold[0] = 1;
    let finished: Checkpoint | undefined;
    const pending = checkpoint(db, hold).then((result) => (finished = result));
    await vi.waitFor(() => {
      expect(Atomics.load(hold, 1)).toBe(1);
    });

    const response = await fetch(`${base}/login`);
    setMeta(db, "written-during-checkpoint", "yes");

    expect(response.status).toBe(200);
    expect(finished).toBeUndefined();
    Atomics.store(hold, 0, 0);
    Atomics.notify(hold, 0);
    const result = await pending;
    expect(result?.log).toBeGreaterThan(2000);
    expect(result?.checkpointed).toBe(result?.log);
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it("does nothing for a store in memory", async () => {
    const db = openStore(":memory:");
    await expect(checkpoint(db)).resolves.toBeUndefined();
    db.close();
  });

  it("removes the WAL when the store closes, after its worker closes its connection", async () => {
    const path = storePath();
    const db = openStore(path);
    writeMegabytes(db, 1);
    await checkpoint(db);
    db.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  it("puts a store back on SQLite's own checkpoints when its worker stops", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const path = storePath();
    const db = openStore(path);
    rmSync(dir ?? "", { recursive: true, force: true });

    await expect(checkpoint(db)).rejects.toThrow(/open/);

    expect(pragma(db, "wal_autocheckpoint")).toBe(1000);
    expect(errors).toHaveBeenCalledWith(
      "The state database's checkpoint worker stopped",
      expect.any(Error),
    );
    await expect(checkpoint(db)).resolves.toBeUndefined();
    db.close();
  });
});
