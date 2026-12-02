import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoopRunner } from "../src/loops.js";

/** A pass that stays running until the test settles it. */
function gate(): { promise: Promise<void>; open: () => void; fail: (error: Error) => void } {
  let open = (): void => undefined;
  let fail: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LoopRunner", () => {
  it("runs a pass on every tick", async () => {
    const loops = new LoopRunner();
    const pass = vi.fn();
    loops.start({ failure: "failed", every: 1000, pass });

    expect(pass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pass).toHaveBeenCalledTimes(3);
    await loops.stop();
  });

  it("runs the first pass at once when asked", async () => {
    const loops = new LoopRunner();
    const pass = vi.fn();
    loops.start({ failure: "failed", every: 1000, pass, now: true });

    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledTimes(2);
    await loops.stop();
  });

  it("skips ticks while the last pass runs, and does not queue them", async () => {
    const loops = new LoopRunner();
    let slow = gate();
    const pass = vi.fn(() => slow.promise);
    loops.start({ failure: "failed", every: 1000, pass });

    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledTimes(1);

    const first = slow;
    slow = gate();
    first.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledTimes(2);
    slow.open();
    await loops.stop();
  });

  it("logs a failed pass and runs again on the next tick", async () => {
    const log = vi.fn();
    const loops = new LoopRunner({ log });
    const pass = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("slow GitHub"))
      .mockImplementationOnce(() => {
        throw new Error("thrown");
      })
      .mockResolvedValue(undefined);
    loops.start({ failure: "Reading issues failed", every: 1000, pass });

    await vi.advanceTimersByTimeAsync(3000);
    expect(pass).toHaveBeenCalledTimes(3);
    expect(log.mock.calls).toEqual([
      ["Reading issues failed", new Error("slow GitHub")],
      ["Reading issues failed", new Error("thrown")],
    ]);
    await loops.stop();
  });

  it("waits the delay a function gives before each tick", async () => {
    const loops = new LoopRunner();
    const pass = vi.fn();
    const delays = [1000, 5000];
    loops.start({ failure: "failed", every: () => delays.shift() ?? 10_000, pass });

    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(2);
    await loops.stop();
  });

  it("stops ticking and waits for running passes on stop", async () => {
    const loops = new LoopRunner();
    const slow = gate();
    const slowPass = vi.fn(() => slow.promise);
    const quickPass = vi.fn();
    loops.start({ failure: "failed", every: 1000, pass: slowPass, now: true });
    loops.start({ failure: "failed", every: 1000, pass: quickPass });

    let stopped = false;
    const stopping = loops.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);
    expect(quickPass).not.toHaveBeenCalled();
    expect(slowPass).toHaveBeenCalledTimes(1);

    slow.open();
    await stopping;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes stopping when a running pass fails", async () => {
    const log = vi.fn();
    const loops = new LoopRunner({ log });
    const slow = gate();
    loops.start({ failure: "failed", every: 1000, pass: () => slow.promise, now: true });

    const stopping = loops.stop();
    slow.fail(new Error("gone"));
    await stopping;
    expect(log).toHaveBeenCalledWith("failed", new Error("gone"));
  });

  it("refuses a loop after stop", async () => {
    const loops = new LoopRunner();
    await loops.stop();
    expect(() => {
      loops.start({ failure: "failed", every: 1000, pass: vi.fn() });
    }).toThrow(/stopped/);
  });
});
