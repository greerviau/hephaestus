import { describe, expect, it } from "vitest";
import type { PresetName } from "../../src/config/policy.js";
import { SHA, SHA2, harness, implementResult, pr, reviewResult, type Harness } from "./harness.js";

const HELD = "the task is held for the owner's merge approval, whatever the project's policy";

function admitted(h: Harness, preset: PresetName = "standard"): number {
  h.config.projects["octo/app"] = { policy: { preset, overrides: {} } };
  h.github.issues.set(5, {
    number: 5,
    title: "Add a flag",
    body: "Please add --flag.",
    author: "owner",
    state: "OPEN",
  });
  return h.tasks.create({ repo: "octo/app", issueNumber: 5, title: "Add a flag" }).id;
}

/** Starts the task and takes it to Reviewing with PR 5 at SHA. */
async function toReview(h: Harness, id: number): Promise<void> {
  await h.pipeline.queue(id, "Add the flag to the CLI.");
  h.github.prs.set(5, pr(5, SHA));
  h.finish("t1", implementResult(5, SHA));
  await h.pipeline.tick();
}

describe("a task held for the owner's merge approval", () => {
  it("is not held by default", () => {
    const h = harness();
    expect(h.tasks.get(admitted(h)).holdMerge).toBe(false);
  });

  it.each<PresetName>(["strict", "standard", "yolo"])(
    "%s: waits for the owner on Home though checks pass and the review approved the head",
    async (preset) => {
      const h = harness();
      const id = admitted(h, preset);
      await h.pipeline.setHoldMerge(id, true);
      await toReview(h, id);
      h.finish("t2", reviewResult("approve", SHA));
      await h.pipeline.tick();
      await h.pipeline.tick();

      expect(h.github.merged).toEqual([]);
      expect(h.tasks.get(id)).toMatchObject({
        stage: "Escalated",
        escalatedTo: "owner",
        ownerAction: "merge",
        reason: HELD,
      });
      // Told once, and the dashboard and the chat read the same notification.
      const told = h.tasks.notifications().filter((note) => note.taskId === id);
      expect(told.map((note) => note.text)).toEqual([
        `Task ${String(id)} in octo/app needs you: ${HELD}`,
      ]);

      await h.pipeline.approveMerge(id, SHA);
      await h.pipeline.tick();
      expect(h.github.merged).toEqual([5]);
    },
  );

  it.each<[PresetName, boolean]>([
    ["strict", false],
    ["standard", true],
    ["yolo", true],
  ])("%s: merges as the policy says when the task is not held", async (preset, merges) => {
    const h = harness();
    const id = admitted(h, preset);
    await toReview(h, id);
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();
    expect(h.github.merged).toEqual(merges ? [5] : []);
    if (!merges) expect(h.tasks.get(id).reason).not.toBe(HELD);
  });

  it.each<[PresetName, boolean]>([
    ["strict", false],
    ["standard", true],
    ["yolo", true],
  ])(
    "%s: once the hold is cleared while the PR waits, the next pass follows the policy",
    async (preset, merges) => {
      const h = harness();
      const id = admitted(h, preset);
      await h.pipeline.setHoldMerge(id, true);
      await toReview(h, id);
      h.finish("t2", reviewResult("approve", SHA));
      await h.pipeline.tick();
      expect(h.tasks.get(id).reason).toBe(HELD);

      const cleared = await h.pipeline.setHoldMerge(id, false);
      expect(cleared).toMatchObject({ holdMerge: false, stage: "Merging", escalatedTo: null });
      await h.pipeline.tick();
      expect(h.github.merged).toEqual(merges ? [5] : []);
      if (!merges) {
        expect(h.tasks.get(id)).toMatchObject({ stage: "Escalated", escalatedTo: "owner" });
        expect(h.tasks.get(id).reason).toBe("the policy has the owner approve every merge");
      }
    },
  );

  it("leaves a task that waits on the owner for another reason where it is when the hold is cleared", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.setHoldMerge(id, true);
    await toReview(h, id);
    h.github.prs.set(5, pr(5, SHA, { files: [".github/workflows/ci.yml"] }));
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();
    const reason = "the PR touches an escalation path: .github/workflows/ci.yml";
    expect(h.tasks.get(id).reason).toBe(reason);

    await h.pipeline.setHoldMerge(id, false);
    expect(h.tasks.get(id)).toMatchObject({ stage: "Escalated", escalatedTo: "owner", reason });
  });

  it("holds a task set while it waits on checks at the gate", async () => {
    const h = harness();
    const id = admitted(h, "yolo");
    await toReview(h, id);
    h.github.prs.set(5, pr(5, SHA, { checks: "pending" }));
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();
    expect(h.tasks.get(id).stage).toBe("Merging");

    await h.pipeline.setHoldMerge(id, true);
    h.github.prs.set(5, pr(5, SHA));
    await h.pipeline.tick();
    expect(h.github.merged).toEqual([]);
    expect(h.tasks.get(id).reason).toBe(HELD);
  });

  it("revokes the owner's earlier merge approval when a hold is set", async () => {
    const h = harness();
    const id = admitted(h, "strict");
    await toReview(h, id);
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();
    await h.pipeline.approveMerge(id, SHA);
    expect(h.tasks.get(id)).toMatchObject({ stage: "Merging", ownerApprovedSha: SHA });

    await h.pipeline.setHoldMerge(id, true);
    expect(h.tasks.get(id).ownerApprovedSha).toBeNull();
    await h.pipeline.tick();
    expect(h.github.merged).toEqual([]);
    expect(h.tasks.get(id)).toMatchObject({
      stage: "Escalated",
      ownerAction: "merge",
      reason: HELD,
    });

    await h.pipeline.approveMerge(id, SHA);
    await h.pipeline.tick();
    expect(h.github.merged).toEqual([5]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["every merge needs the owner", {}],
    ["auto-merge is off", { autoMerge: false, ownerApprovesEveryMerge: false }],
  ])(
    "names the hold, and tells the owner once, when a task already waits because %s",
    async (_, overrides) => {
      const h = harness();
      const id = admitted(h, "strict");
      h.config.projects["octo/app"] = { policy: { preset: "strict", overrides } };
      await toReview(h, id);
      h.finish("t2", reviewResult("approve", SHA));
      await h.pipeline.tick();
      const policyReason = h.tasks.get(id).reason;
      expect(policyReason).not.toBe(HELD);

      await h.pipeline.setHoldMerge(id, true);
      await h.pipeline.tick();
      await h.pipeline.setHoldMerge(id, true);

      expect(h.tasks.get(id)).toMatchObject({
        stage: "Escalated",
        escalatedTo: "owner",
        ownerAction: "merge",
        reason: HELD,
      });
      const told = h.tasks.notifications().filter((note) => note.taskId === id);
      expect(told.map((note) => note.text)).toEqual([
        `Task ${String(id)} in octo/app needs you: ${HELD}`,
        `Task ${String(id)} in octo/app needs you: ${policyReason ?? ""}`,
      ]);
      expect(h.github.merged).toEqual([]);
    },
  );

  it("keeps a reason that is not the policy's own when a hold is set", async () => {
    const h = harness();
    const id = admitted(h);
    await toReview(h, id);
    h.github.prs.set(5, pr(5, SHA, { files: [".github/workflows/ci.yml"] }));
    h.finish("t2", reviewResult("approve", SHA));
    await h.pipeline.tick();
    const reason = "the PR touches an escalation path: .github/workflows/ci.yml";

    await h.pipeline.setHoldMerge(id, true);
    expect(h.tasks.get(id).reason).toBe(reason);
    expect(h.tasks.notifications().filter((note) => note.taskId === id)).toHaveLength(1);
  });

  it("keeps the hold through a review round and a restart", async () => {
    const h = harness();
    const id = admitted(h, "yolo");
    await h.pipeline.setHoldMerge(id, true);
    await toReview(h, id);
    h.finish("t2", reviewResult("changes", SHA, "1. fix it"));
    await h.pipeline.tick();
    expect(h.tasks.get(id)).toMatchObject({ stage: "Implementing", holdMerge: true });

    const restarted = h.restart();
    h.github.prs.set(5, pr(5, SHA2));
    h.finish("t1", implementResult(5, SHA2));
    await restarted.tick();
    h.finish("t3", reviewResult("approve", SHA2));
    await restarted.tick();
    expect(h.github.merged).toEqual([]);
    expect(h.tasks.get(id)).toMatchObject({ holdMerge: true, reason: HELD });
  });

  it("logs each change and ignores a change to the value the task already has", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.setHoldMerge(id, true);
    await h.pipeline.setHoldMerge(id, true);
    await h.pipeline.setHoldMerge(id, false);
    const logged = h.tasks.events(id).filter((event) => event.kind === "hold-merge");
    expect(logged.map((event) => event.detail)).toEqual(["on", "off"]);
  });

  it("refuses a finished task", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.abandonUnstarted(id, "not needed");
    await expect(h.pipeline.setHoldMerge(id, true)).rejects.toThrow(/abandoned/i);
  });
});
