import { describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.js";

/** The pipeline moves only board-linked tasks on the board, so each task gets a Hermes task id. */
function admitted(h: Harness): number {
  h.github.issues.set(10, {
    number: 10,
    title: "Fix it",
    body: "Body.",
    author: "owner",
    state: "OPEN",
  });
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 10, title: "Fix it" }).id;
  h.tasks.update(id, { hermesTaskId: `h${String(id)}` });
  return id;
}

function escalations(h: Harness, id: number): string[] {
  return h.tasks
    .notifications()
    .filter((note) => note.taskId === id && note.kind === "escalation")
    .map((note) => note.text);
}

describe("pipeline stage changes", () => {
  it("moves the board task when the lead queues a task", async () => {
    const h = harness();
    const id = admitted(h);
    h.pipeline.pause.setPaused(true);
    await h.pipeline.queue(id, "brief");
    expect(h.tasks.get(id).stage).toBe("Queued");
    expect(h.board).toEqual([`h${String(id)} Queued`]);
  });

  it("moves the board task when a task is abandoned", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.abandon(id, "not needed");
    expect(h.tasks.get(id).stage).toBe("Abandoned");
    expect(h.board).toEqual([`h${String(id)} Abandoned`]);
    expect(escalations(h, id)).toEqual([]);
  });

  it("moves the board task and tells the owner once when a task is escalated to them", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.escalateToOwner(id, "Which flag name?");
    expect(h.tasks.get(id)).toMatchObject({ stage: "Escalated", escalatedTo: "owner" });
    expect(h.board).toEqual([`h${String(id)} Escalated`]);
    expect(escalations(h, id)).toEqual([
      `Task ${String(id)} in octo/app needs you: Which flag name?`,
    ]);
  });

  it("hands the board task back to the lead, without telling the owner, on an escalation to the lead", async () => {
    const h = harness();
    const id = admitted(h);
    await h.pipeline.queue(id, "brief");
    const thread = h.tasks.get(id).implementThread ?? "";
    expect(thread).not.toBe("");
    h.finish(thread, '```hephaestus-result\n{"status": "blocked", "reason": "no access"}\n```');
    await h.pipeline.tick();
    expect(h.tasks.get(id)).toMatchObject({ stage: "Escalated", escalatedTo: "lead" });
    expect(h.board.at(-1)).toMatch(
      new RegExp(`^h${String(id)} hand back: Escalated to the lead: `),
    );
    expect(escalations(h, id)).toEqual([]);
  });
});
