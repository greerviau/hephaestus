import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LoopRunner } from "../src/loops.js";
import { type LoopParts, serviceLoops } from "../src/serve.js";
import { type Checkpoint, checkpoint, openStore } from "../src/store.js";
import { writeMegabytes } from "./store-writes.js";

let dir: string;
let loops: LoopRunner;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "hephaestus-serve-"));
  loops = new LoopRunner();
});

afterEach(async () => {
  await loops.stop();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** Parts whose passes all finish at once. */
function parts(): LoopParts {
  const done = (): Promise<void> => Promise.resolve();
  return {
    sampler: { tick: vi.fn() },
    offerStarters: vi.fn(),
    versionCheck: { refresh: vi.fn(done) },
    usage: { poll: vi.fn(done) },
    pipeline: { tick: vi.fn(done) },
    intake: { poll: vi.fn(done) },
    suggestions: { sweep: vi.fn(done) },
    audits: { tick: vi.fn(done) },
    leadRuns: { tick: vi.fn() },
    resourceAlerts: { check: vi.fn() },
    workers: { tick: vi.fn(done) },
    reports: { tick: vi.fn(done) },
    backups: { store: new ConfigStore(openStore(":memory:")), dir },
    checkpoint: vi.fn(done),
    certificate: { renew: vi.fn() },
  };
}

function start(loopParts: LoopParts): void {
  for (const loop of serviceLoops(loopParts)) loops.start(loop);
}

/** A pass that runs until the test lets it finish. */
function hold(): { pass: () => Promise<void>; finish: () => void } {
  let finish = (): void => undefined;
  const running = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { pass: () => running, finish };
}

describe("serviceLoops", () => {
  it("checks the dashboard certificate for renewal every six hours while the service runs", async () => {
    const renew = vi.fn();
    const renewal = serviceLoops({ ...parts(), certificate: { renew } }).filter(
      (loop) => loop.failure === "Renewing the dashboard certificate failed",
    );
    for (const loop of renewal) loops.start(loop);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - 1);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it("starts no worker tick while the last one runs", async () => {
    const slow = hold();
    const tick = vi.fn(slow.pass);
    start({ ...parts(), workers: { tick } });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(1);

    slow.finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("skips intake polls while one runs, rather than queueing them", async () => {
    const slow = hold();
    const poll = vi.fn(slow.pass);
    const sweep = vi.fn(() => Promise.resolve());
    start({ ...parts(), intake: { poll }, suggestions: { sweep } });

    await vi.advanceTimersByTimeAsync(10 * 120_000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(sweep).not.toHaveBeenCalled();

    slow.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("sweeps for suggestions after a failed intake poll", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sweep = vi.fn(() => Promise.resolve());
    start({
      ...parts(),
      intake: { poll: () => Promise.reject(new Error("GitHub is down")) },
      suggestions: { sweep },
    });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "Reading factory project issues failed",
      new Error("GitHub is down"),
    );
    error.mockRestore();
  });

  it("starts no audit pass while an audit runs, and checks for due audits every minute", async () => {
    const slow = hold();
    const tick = vi.fn(slow.pass);
    start({ ...parts(), audits: { tick } });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(tick).toHaveBeenCalledTimes(1);

    slow.finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("starts no request-thread pass while the last one runs", async () => {
    const slow = hold();
    const tick = vi.fn(slow.pass);
    start({ ...parts(), requests: { tick } });

    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(tick).toHaveBeenCalledTimes(1);
    slow.finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("checkpoints the state database on its worker every 5 seconds", async () => {
    const path = join(dir, "state.db");
    const db = openStore(path);
    writeMegabytes(db, 8);
    const before = statSync(path).size;
    const pass = vi.fn(() => checkpoint(db));
    start({ ...parts(), checkpoint: pass });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(pass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(1);
    const result = (await pass.mock.results[0]?.value) as Checkpoint | undefined;

    expect(result?.log).toBeGreaterThan(2000);
    expect(result?.checkpointed).toBe(result?.log);
    expect(statSync(path).size).toBeGreaterThan(before + 8_000_000);
    await loops.stop();
    db.close();
  });

  it("runs the startup passes at once and the rest after their interval", () => {
    const loopParts = parts();
    const applyShipped = vi.fn(() => Promise.resolve());
    start({ ...loopParts, applyShipped });

    expect(loopParts.sampler.tick).toHaveBeenCalledTimes(1);
    expect(applyShipped).toHaveBeenCalledTimes(1);
    expect(loopParts.offerStarters).toHaveBeenCalledTimes(1);
    expect(loopParts.versionCheck.refresh).toHaveBeenCalledTimes(1);
    expect(loopParts.usage.poll).toHaveBeenCalledTimes(1);
    expect(loopParts.workers.tick).not.toHaveBeenCalled();
    expect(loopParts.pipeline.tick).not.toHaveBeenCalled();
    expect(loopParts.intake.poll).not.toHaveBeenCalled();
  });
});
