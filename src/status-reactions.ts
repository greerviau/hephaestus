import type { Stage } from "./hermes/board.js";

/**
 * The emoji, by Slack name, that show a task's state on the message that asked for it. A
 * workspace that names them differently changes them here; `github-merged` is a custom emoji.
 */
const WORKING = "hourglass_flowing_sand";
const MERGED = "github-merged";
const DONE = "white_check_mark";

const BY_STAGE: Record<Stage, string | undefined> = {
  Admitted: WORKING,
  Queued: WORKING,
  Implementing: WORKING,
  Reviewing: WORKING,
  Merging: WORKING,
  Reverting: WORKING,
  Validating: MERGED,
  Done: DONE,
  // A task that waits on someone, or stopped, shows no status.
  Escalated: undefined,
  Parked: undefined,
  Abandoned: undefined,
};

/** The status reaction for a task at `stage`, or undefined when the message shows none. */
export function statusReaction(stage: Stage): string | undefined {
  return BY_STAGE[stage];
}
