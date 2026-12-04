import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Checkpoint, Checkpoints, checkpointInWorker, openStore } from "../src/store.js";
import { pragma, writeMegabytes } from "./store-writes.js";

let dir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** The next checkpoint the worker reports, or its next failure as an error. */
function nextCheckpoint(checkpoints: Checkpoints): Promise<Checkpoint> {
  return new Promise((resolve, reject) => {
    checkpoints.once("checkpoint", resolve);
    checkpoints.once("failure", (message) => {
      reject(new Error(message));
    });
  });
}

describe("Checkpoints", () => {
  it("checkpoints the WAL from a worker thread after writes", async () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const db = openStore(path);
    writeMegabytes(db, 8);
    const checkpoints = new Checkpoints(path, 10);
    const checkpoint = await nextCheckpoint(checkpoints);
    expect(checkpoint.busy).toBe(false);
    expect(checkpoint.log).toBeGreaterThan(2000);
    expect(checkpoint.checkpointed).toBe(checkpoint.log);
    expect(statSync(path).size).toBeGreaterThan(8_000_000);
    checkpoints.stop();
    db.close();
  });

  it("answers reads and writes on the main connection while a checkpoint runs", async () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const db = openStore(path);
    writeMegabytes(db, 8);
    const checkpoints = new Checkpoints(path, 10);
    let checkpoint: Checkpoint | undefined;
    void nextCheckpoint(checkpoints).then((done) => (checkpoint = done));
    const answered: number[] = [];
    const insert = db.prepare("INSERT INTO meta (key, value) VALUES (?, 'x')");
    const count = db.prepare("SELECT count(*) AS rows FROM meta");
    while (checkpoint === undefined) {
      insert.run(`key-${String(answered.length)}`);
      count.get();
      answered.push(performance.timeOrigin + performance.now());
      await new Promise((resolve) => setImmediate(resolve));
    }
    const { started, finished } = checkpoint;
    expect(answered.some((at) => at > started && at < finished)).toBe(true);
    checkpoints.stop();
    db.close();
  });

  it("removes the WAL when the store closes, after its worker closes its connection", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    const db = openStore(path);
    writeMegabytes(db, 1);
    db.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  it("reports a worker that cannot open the database as stopped", async () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const checkpoints = new Checkpoints(join(dir, "missing", "state.db"), 10);
    const failure = await new Promise<[string, boolean]>((resolve) => {
      checkpoints.once("failure", (message, stopped) => {
        resolve([message, stopped]);
      });
    });
    expect(failure).toEqual([expect.stringMatching(/open/), true]);
    const start = Date.now();
    checkpoints.stop();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("puts a store back on SQLite's own checkpoints when its worker stops", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = openStore(":memory:");
    db.exec("PRAGMA wal_autocheckpoint = 0");
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const checkpoints = new Checkpoints(join(dir, "missing", "state.db"), 10);
    checkpointInWorker(db, checkpoints);
    await new Promise((resolve) => checkpoints.once("failure", resolve));
    expect(pragma(db, "wal_autocheckpoint")).toBe(1000);
    expect(errors).toHaveBeenCalledWith(
      "Checkpointing the state database failed:",
      expect.stringMatching(/open/),
    );
    db.close();
  });

  it("logs a checkpoint failure once while it repeats, and again after a checkpoint", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = openStore(":memory:");
    db.exec("PRAGMA wal_autocheckpoint = 0");
    dir = mkdtempSync(join(tmpdir(), "hephaestus-store-"));
    const path = join(dir, "state.db");
    openStore(path).close();
    const checkpoints = new Checkpoints(path, 60_000);
    checkpointInWorker(db, checkpoints);
    checkpoints.emit("failure", "database is locked", false);
    checkpoints.emit("failure", "database is locked", false);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(pragma(db, "wal_autocheckpoint")).toBe(0);
    checkpoints.emit("checkpoint", {
      started: 0,
      finished: 0,
      busy: false,
      log: 0,
      checkpointed: 0,
    });
    checkpoints.emit("failure", "database is locked", false);
    expect(errors).toHaveBeenCalledTimes(2);
    db.close();
  });
});
