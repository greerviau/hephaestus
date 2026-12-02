import type { ThreadFollower } from "../../src/t3/follower.js";

/**
 * Runs the follower's production loop until `done` holds, then stops it and waits for
 * every read in flight to be stored.
 */
export async function followUntil(
  follower: ThreadFollower,
  done: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const stop = new AbortController();
  const running = follower.run(stop.signal, 10);
  const deadline = Date.now() + timeoutMs;
  try {
    while (!done()) {
      if (Date.now() > deadline) throw new Error("The follower did not get there in time.");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    stop.abort();
    await running;
  }
}
