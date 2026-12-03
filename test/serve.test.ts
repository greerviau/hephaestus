import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LoopRunner } from "../src/loops.js";
import { type LoopParts, serviceLoops } from "../src/serve.js";
import { openStore } from "../src/store.js";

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
    surveys: { tick: vi.fn(done) },
    resourceAlerts: { check: vi.fn() },
    workers: { tick: vi.fn(done) },
    reports: { tick: vi.fn(done) },
    backups: { store: new ConfigStore(openStore(":memory:")), dir },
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

  it("starts no survey pass while a survey runs, and checks for due surveys every minute", async () => {
    const slow = hold();
    const tick = vi.fn(slow.pass);
    start({ ...parts(), surveys: { tick } });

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
    const link = vi.fn(slow.pass);
    const progress = vi.fn(() => Promise.resolve());
    start({ ...parts(), requests: { link, progress } });

    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(link).toHaveBeenCalledTimes(1);
    slow.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toHaveBeenCalledTimes(1);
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
