import { describe, expect, it } from "vitest";
import { STAGES } from "../src/hermes/board.js";
import { statusReaction } from "../src/status-reactions.js";

describe("statusReaction", () => {
  it("names one emoji for work in progress, including a merged PR, and one for done", () => {
    expect(Object.fromEntries(STAGES.map((stage) => [stage, statusReaction(stage)]))).toEqual({
      Admitted: "hourglass_flowing_sand",
      Queued: "hourglass_flowing_sand",
      Implementing: "hourglass_flowing_sand",
      Reviewing: "hourglass_flowing_sand",
      Merging: "hourglass_flowing_sand",
      Reverting: "hourglass_flowing_sand",
      Validating: "hourglass_flowing_sand",
      Done: "white_check_mark",
      Escalated: undefined,
      Parked: undefined,
      Abandoned: undefined,
    });
  });
});
