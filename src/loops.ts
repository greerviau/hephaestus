/** A service loop: a pass the service runs on a schedule for as long as it runs. */
export interface Loop {
  /** Logged with the error when a pass fails. */
  failure: string;
  /** Milliseconds between ticks, or a function giving the delay to the next tick. */
  every: number | (() => number);
  pass: () => unknown;
  /** Runs the first pass when the loop starts, instead of one interval later. */
  now?: boolean;
}

export interface LoopRunnerOptions {
  log?: (message: string, error: unknown) => void;
}

/**
 * Runs the service's loops. A tick that comes while the loop's last pass still
 * runs is skipped, so passes never overlap or queue up, and a failed pass is
 * logged and the loop tries again on the next tick.
 */
export class LoopRunner {
  private readonly log: (message: string, error: unknown) => void;
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly running = new Set<Promise<void>>();
  private stopped = false;

  constructor(options: LoopRunnerOptions = {}) {
    this.log =
      options.log ??
      ((message, error) => {
        console.error(message, error);
      });
  }

  start(loop: Loop): void {
    if (this.stopped) throw new Error("The loops have stopped.");
    let current: Promise<void> | undefined;
    const run = (): void => {
      if (current !== undefined) return;
      let result: unknown;
      try {
        result = loop.pass();
      } catch (error) {
        this.log(loop.failure, error);
        return;
      }
      if (!(result instanceof Promise)) return;
      const pass = result.then(
        () => undefined,
        (error: unknown) => {
          this.log(loop.failure, error);
        },
      );
      current = pass;
      this.running.add(pass);
      void pass.finally(() => {
        current = undefined;
        this.running.delete(pass);
      });
    };
    const schedule = (): void => {
      const delay = typeof loop.every === "number" ? loop.every : loop.every();
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (this.stopped) return;
        run();
        schedule();
      }, delay);
      this.timers.add(timer);
    };
    if (loop.now === true) run();
    schedule();
  }

  /** Starts no more passes and resolves once every running pass has finished. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.running);
  }
}
