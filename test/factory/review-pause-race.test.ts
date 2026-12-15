import { describe, expect, it } from "vitest";
import { RATE_LIMIT_NOTE } from "../../src/factory/pipeline.js";
import { harness, type Harness } from "./harness.js";

const NOTE = "Hephaestus parked this task and hands it back when the pause ends.";

/**
 * A board whose dispatcher claims a task as soon as it is handed back to the lead, before the
 * pipeline's next step, so a hand-back made while paused would start a run the pause cannot stop.
 */
function claimingDispatcher(h: Harness): void {
  const handBack = h.hermesBoard.handBack.bind(h.hermesBoard);
  h.hermesBoard.handBack = async (id, note) => {
    await handBack(id, note);
    h.hermes.claimed.add(id);
  };
}

function admitted(h: Harness, title: string, repo = "octo/app"): number {
  const { id } = h.tasks.create({ repo, issueNumber: null, title });
  h.tasks.update(id, { hermesTaskId: `h${String(id)}` });
  return id;
}

const twoProjects = (config: Harness["config"]): void => {
  config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
};

const handBacks = (h: Harness): string[] => h.board.filter((line) => line.includes("hand back"));

describe("a hand-back to the lead while paused", () => {
  it("keeps a deferred task parked when its blocker finishes during a pause, and hands it back on resume", async () => {
    const h = harness();
    claimingDispatcher(h);
    const parent = admitted(h, "Parent");
    const child = admitted(h, "Child");
    await h.pipeline.defer(child, "needs the parent", parent);
    h.pipeline.pause.setPaused(true);

    await h.pipeline.abandon(parent, "not needed");
    await h.pipeline.tick();
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([]);
    expect(h.hermes.claimed.size).toBe(0);
    expect(h.tasks.get(child)).toMatchObject({ deferReason: "needs the parent" });

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([
      `h${String(child)} hand back: Task ${String(parent)} is finished, so this task is no longer deferred. It was deferred because: needs the parent`,
    ]);
    expect(h.tasks.get(child)).toMatchObject({ deferReason: null, pauseParked: false });
  });

  it("holds only the paused project's deferred task and hands back another project's", async () => {
    const h = harness(twoProjects);
    claimingDispatcher(h);
    const parent = admitted(h, "Parent");
    const app = admitted(h, "App child");
    const lib = admitted(h, "Lib child", "octo/lib");
    await h.pipeline.defer(app, "needs the parent", parent);
    await h.pipeline.defer(lib, "needs the parent", parent);
    h.pipeline.pause.setProjectPaused("octo/app", true);

    await h.pipeline.abandon(parent, "not needed");
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([
      `h${String(lib)} hand back: Task ${String(parent)} is finished, so this task is no longer deferred. It was deferred because: needs the parent`,
    ]);
    expect(h.tasks.get(app).deferReason).toBe("needs the parent");

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await h.pipeline.tick();
    expect(handBacks(h).slice(1)).toEqual([
      `h${String(app)} hand back: Task ${String(parent)} is finished, so this task is no longer deferred. It was deferred because: needs the parent`,
    ]);
  });

  it("keeps a task the owner sends to the lead parked with the note while paused, and hands it back on resume", async () => {
    const h = harness();
    claimingDispatcher(h);
    const id = admitted(h, "Unclear");
    await h.pipeline.escalateToOwner(id, "unclear");
    h.pipeline.pause.setPaused(true);

    await h.pipeline.sendToLead(id, "it is clear now");
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([]);
    expect(h.board.at(-1)).toBe(
      `h${String(id)} park: Escalated to the lead: it is clear now\n\nThe factory is paused. ${NOTE}`,
    );
    expect(h.tasks.get(id)).toMatchObject({ escalatedTo: "lead", pauseParked: true });
    expect(h.hermes.claimed.size).toBe(0);

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([
      `h${String(id)} hand back: The pause is over, so this task is yours again.`,
    ]);
    expect(h.tasks.get(id).pauseParked).toBe(false);
  });

  it("keeps a task the merge gate escalates to the lead parked while paused, and hands it back on resume", async () => {
    const h = harness();
    claimingDispatcher(h);
    const id = admitted(h, "No PR");
    h.db.prepare("UPDATE tasks SET stage = 'Merging' WHERE id = ?").run(id);
    h.pipeline.pause.setPaused(true);

    await h.pipeline.tick();
    expect(h.tasks.get(id)).toMatchObject({
      stage: "Escalated",
      escalatedTo: "lead",
      pauseParked: true,
    });
    expect(handBacks(h)).toEqual([]);
    expect(h.board.at(-1)).toBe(
      `h${String(id)} park: Escalated to the lead: no PR to merge\n\nThe factory is paused. ${NOTE}`,
    );

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([
      `h${String(id)} hand back: The pause is over, so this task is yours again.`,
    ]);
  });

  it("retries a task Hermes gave up on during GitHub's rate limit only after resume, without sending it to the owner", async () => {
    const h = harness();
    claimingDispatcher(h);
    const { id } = h.tasks.create({ repo: "octo/app", issueNumber: 5, title: "Add a flag" });
    h.tasks.update(id, { hermesTaskId: "t_1" });
    h.db
      .prepare(
        "INSERT INTO mcp_calls (role, tool, arguments, ok, result, at) VALUES ('lead', 'read_issue', ?, 0, ?, ?)",
      )
      .run(
        JSON.stringify({ repo: "octo/app", issue_number: 5 }),
        JSON.stringify({
          error:
            "GitHub's API rate limit was reached, and the call still failed after 3 retries over 100 seconds: gh: API rate limit exceeded for user ID 1. (HTTP 403)",
        }),
        "2026-11-25T11:58:00.000Z",
      );
    h.hermes.parked.set("t_1", "Hermes stopped retrying the task after repeated failures.");
    h.hermes.gaveUp.add("t_1");
    h.pipeline.pause.setPaused(true);

    h.setClock(Date.parse("2026-11-25T12:05:00Z"));
    await h.pipeline.tick();
    h.setClock(Date.parse("2026-11-25T12:20:00Z"));
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([]);
    expect(h.tasks.get(id)).toMatchObject({ stage: "Admitted", escalatedTo: null });

    h.pipeline.pause.setPaused(false);
    h.setClock(Date.parse("2026-11-25T12:40:00Z"));
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([`t_1 hand back: ${RATE_LIMIT_NOTE}`]);
    expect(h.tasks.get(id)).toMatchObject({ stage: "Admitted", escalatedTo: null });
  });

  it("hands back no more tasks once the factory is paused again during an earlier task's hand-back", async () => {
    const h = harness();
    const first = admitted(h, "First");
    const second = admitted(h, "Second");
    h.pipeline.pause.setPaused(true);
    await h.pipeline.followPause();
    expect(h.tasks.get(first).pauseParked).toBe(true);
    expect(h.tasks.get(second).pauseParked).toBe(true);

    const handBack = h.hermesBoard.handBack.bind(h.hermesBoard);
    h.hermesBoard.handBack = async (id, note) => {
      await handBack(id, note);
      // The owner pauses again while the board call for the first task is still out.
      h.pipeline.pause.setPaused(true);
    };
    h.pipeline.pause.setPaused(false);
    await h.pipeline.followPause();

    expect(handBacks(h)).toHaveLength(1);
    const marks = [first, second].map((id) => h.tasks.get(id).pauseParked);
    expect(marks.sort()).toEqual([false, true]);
  });

  it("marks a task sent to the lead while a worker still has it claimed only once the pause parks it", async () => {
    const h = harness();
    const id = admitted(h, "Claimed");
    await h.pipeline.escalateToOwner(id, "unclear");
    // The lead's run still holds the board task, as after a board update that failed.
    h.hermes.claimed.add(`h${String(id)}`);
    h.pipeline.pause.setPaused(true);

    await h.pipeline.sendToLead(id, "it is clear now");
    expect(h.tasks.get(id)).toMatchObject({ escalatedTo: "lead", pauseParked: false });
    expect(h.board.filter((line) => line.includes("park:"))).toEqual([]);

    h.hermes.claimed.delete(`h${String(id)}`);
    await h.pipeline.tick();
    expect(h.board.at(-1)).toBe(`h${String(id)} park: The factory is paused. ${NOTE}`);
    expect(h.tasks.get(id).pauseParked).toBe(true);

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(handBacks(h)).toEqual([
      `h${String(id)} hand back: The pause is over, so this task is yours again.`,
    ]);
  });
});
