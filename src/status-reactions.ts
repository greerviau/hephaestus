import type { Stage } from "./hermes/board.js";

/**
 * The emoji, by Slack name, that show a task's state on the message that asked for it. They are
 * standard emoji, so any workspace has them; a workspace that wants others changes them here.
 */
const WORKING = "hourglass_flowing_sand";
const DONE = "white_check_mark";

const BY_STAGE: Record<Stage, string | undefined> = {
  Admitted: WORKING,
  Queued: WORKING,
  Implementing: WORKING,
  Reviewing: WORKING,
  Merging: WORKING,
  Reverting: WORKING,
  Validating: WORKING,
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
