import { describe, expect, it } from "vitest";
import { FactoryBoard, kanbanStateFor } from "../../src/hermes/board.js";
import { FakeHermes } from "./fake-hermes.js";

function board(): { hermes: FakeHermes; board: FactoryBoard } {
  const hermes = new FakeHermes();
  return { hermes, board: new FactoryBoard({ root: "/factory", run: hermes.run }) };
}

/** Answers `set-stage` as the plugin does: it notes the stage only on a task already in the stage's state. */
function stages(hermes: FakeHermes, status: () => string): void {
  hermes.answer(
    (args) => args.includes("set-stage"),
    (args) => {
      const state = args.find((arg) => arg.startsWith("--state="))?.slice("--state=".length);
      return JSON.stringify({ ok: true, status: status(), recorded: status() === state });
    },
  );
}

describe("kanbanStateFor", () => {
  it("maps task stages onto kanban states as the Hermes prototype proposed", () => {
    expect(kanbanStateFor("Admitted")).toBe("ready");
    for (const stage of [
      "Queued",
      "Implementing",
      "Reviewing",
      "Merging",
      "Validating",
      "Reverting",
      "Escalated",
    ] as const) {
      expect(kanbanStateFor(stage)).toBe("scheduled");
    }
    expect(kanbanStateFor("Done")).toBe("done");
    expect(kanbanStateFor("Abandoned")).toBe("archived");
  });
});

describe("FactoryBoard", () => {
  it("creates the factory board, which Hermes treats as a no-op when it exists", async () => {
    const { hermes, board: b } = board();

    await b.ensure();

    expect(hermes.lines()).toEqual(["kanban boards create --name=Factory -- factory"]);
  });

  it("creates many tasks for the lead in one plugin call, some parked with a note, and returns their ids", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("create-tasks"),
      JSON.stringify({
        ok: true,
        tasks: [
          { id: "t_1", status: "ready" },
          { id: "t_2", status: "scheduled" },
        ],
      }),
    );

    const created = await b.createTasks([
      { title: "--urgent fix", body: "--draft", idempotencyKey: "task-7" },
      {
        title: "Later",
        body: "Body",
        idempotencyKey: "task-8",
        park: "Deferred until task 7 is finished: x",
      },
    ]);

    expect(created).toEqual([
      { id: "t_1", status: "ready" },
      { id: "t_2", status: "scheduled" },
    ]);
    expect(hermes.calls).toHaveLength(1);
    expect(hermes.calls[0]?.args).toEqual(["hephaestus", "create-tasks", "--board=factory"]);
    expect(JSON.parse(hermes.calls[0]?.input ?? "")).toEqual({
      tasks: [
        { title: "--urgent fix", body: "--draft", assignee: "lead", idempotency_key: "task-7" },
        {
          title: "Later",
          body: "Body",
          assignee: "lead",
          idempotency_key: "task-8",
          park: "Deferred until task 7 is finished: x",
        },
      ],
    });
  });

  it("runs nothing to create no tasks, and fails a batch the plugin refuses or answers without an id", async () => {
    const { hermes, board: b } = board();
    expect(await b.createTasks([])).toEqual([]);
    expect(hermes.calls).toEqual([]);

    hermes.answer(
      (args) => args.includes("create-tasks"),
      JSON.stringify({ ok: true, tasks: [{ id: "t_1", status: "ready" }] }),
    );
    await expect(
      b.createTasks([
        { title: "A", body: "B", idempotencyKey: "task-1" },
        { title: "C", body: "D", idempotencyKey: "task-2" },
      ]),
    ).rejects.toThrow(/task-2 returned no id/);

    const refusing = board();
    refusing.hermes.answer(() => true, JSON.stringify({ outdated: "AttributeError: create_task" }));
    await expect(
      refusing.board.createTasks([{ title: "A", body: "B", idempotencyKey: "task-1" }]),
    ).rejects.toThrow(/Creating 1 tasks failed: Hermes code the plugin calls is missing/);
  });

  it("parks a task for a tracked stage once, without a block Hermes counts, and records the stage", async () => {
    const { hermes, board: b } = board();
    let status = "ready";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("schedule"),
      () => {
        status = "scheduled";
        return "";
      },
    );

    await b.setStage("t_1", "Implementing", "thread-9");
    await b.setStage("t_1", "Reviewing", "thread-10");

    expect(hermes.lines()).toEqual([
      "hephaestus set-stage --board=factory --state=scheduled -- t_1 stage=Implementing thread=thread-9",
      "kanban --board factory schedule -- t_1 stage=Implementing",
      "kanban --board factory show --json -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Implementing thread=thread-9",
      // Already scheduled: the plugin notes the stage, with no move and no read-back.
      "hephaestus set-stage --board=factory --state=scheduled -- t_1 stage=Reviewing thread=thread-10",
    ]);
  });

  it("fails a stage change the plugin refuses or cannot run", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("set-stage"),
      JSON.stringify({ refused: "Task t_9 is not on board factory." }),
    );

    await expect(b.setStage("t_9", "Queued")).rejects.toThrow(/not on board factory/);
    expect(hermes.lines()).toHaveLength(1);
  });

  it("parks a deferred task, with the note saying why, in one plugin call", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("park"),
      JSON.stringify({ ok: true, status: "scheduled" }),
    );

    await b.park("t_1", "-Deferred until a task finishes: later");

    expect(hermes.lines()).toEqual([
      "hephaestus park --board=factory -- t_1 -Deferred until a task finishes: later",
    ]);
  });

  it("fails a park that left the task out of scheduled, or that the plugin refuses", async () => {
    const { hermes, board: b } = board();
    hermes.answer((args) => args.includes("t_1"), JSON.stringify({ ok: true, status: "done" }));
    hermes.answer(
      (args) => args.includes("t_9"),
      JSON.stringify({ refused: "Task t_9 is not on board factory." }),
    );

    await expect(b.park("t_1", "later")).rejects.toThrow(
      "Task t_1 is still done; expected scheduled.",
    );
    await expect(b.park("t_9", "later")).rejects.toThrow(
      /Parking task t_9 failed: Task t_9 is not on board/,
    );
  });

  it("holds only a waiting task, and reports a claimed one as not held", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("t_1"),
      JSON.stringify({ ok: true, status: "scheduled" }),
    );
    hermes.answer((args) => args.includes("t_2"), JSON.stringify({ ok: true, status: "running" }));
    hermes.answer(
      (args) => args.includes("t_9"),
      JSON.stringify({ refused: "Task t_9 is not on board factory." }),
    );

    await expect(b.holdWaiting("t_1", "Paused")).resolves.toBe(true);
    await expect(b.holdWaiting("t_2", "Paused")).resolves.toBe(false);
    await expect(b.holdWaiting("t_9", "Paused")).rejects.toThrow(/Holding task t_9 failed/);
    expect(hermes.lines().slice(0, 2)).toEqual([
      "hephaestus park --board=factory --waiting -- t_1 Paused",
      "hephaestus park --board=factory --waiting -- t_2 Paused",
    ]);
  });

  it("records Done only after the task completes, and archives for Abandoned", async () => {
    const { hermes, board: b } = board();
    let status = "blocked";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("complete") || args.includes("archive"),
      (args) => {
        status = args.includes("complete") ? "done" : "archived";
        return "";
      },
    );

    await b.setStage("t_1", "Done");
    await b.setStage("t_2", "Abandoned");

    expect(hermes.lines().filter((line) => !/ show |set-stage/.test(line))).toEqual([
      "kanban --board factory complete --result=Validated and merged. -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Done",
      "kanban --board factory archive -- t_2",
      "kanban --board factory comment --author=hephaestus -- t_2 stage=Abandoned",
    ]);
  });

  it("fails without recording the stage when the task did not reach its state", async () => {
    const { hermes, board: b } = board();
    stages(hermes, () => "blocked");
    hermes.answer(
      (args) => args.includes("show"),
      JSON.stringify({ task: { id: "t_1", status: "blocked" } }),
    );

    await expect(b.setStage("t_1", "Done")).rejects.toThrow(/still blocked/);
    expect(hermes.lines().some((line) => line.includes("comment"))).toBe(false);
  });

  it("moves a scheduled task back to ready for Admitted, and refuses from done", async () => {
    const { hermes, board: b } = board();
    let status = "scheduled";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("unblock"),
      () => {
        status = "ready";
        return "";
      },
    );

    await b.setStage("t_1", "Admitted");
    expect(hermes.lines()).toContain("kanban --board factory unblock -- t_1");

    status = "done";
    await expect(b.setStage("t_1", "Admitted")).rejects.toThrow(/done/);
  });

  it("parks a task Hermes moved to triage through the plugin, which can move it from there", async () => {
    const { hermes, board: b } = board();
    let status = "triage";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("move-task"),
      () => {
        status = "scheduled";
        return `noise\n${JSON.stringify({ ok: true, status })}\n`;
      },
    );

    await b.setStage("t_1", "Reviewing", "thread-10");

    expect(hermes.lines().filter((line) => !/ show |set-stage/.test(line))).toEqual([
      "hephaestus move-task --board=factory --to=scheduled -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Reviewing thread=thread-10",
    ]);
  });

  it("hands a task in triage back to the lead's ready queue", async () => {
    const { hermes, board: b } = board();
    let status = "triage";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("move-task"),
      () => {
        status = "ready";
        return JSON.stringify({ ok: true, status });
      },
    );

    await b.handBack("t_1", "Escalated to the lead: the review thread ended failed");
    status = "triage";
    await b.setStage("t_1", "Admitted");

    expect(hermes.lines().filter((line) => !/ show |set-stage/.test(line))).toEqual([
      "kanban --board factory comment --author=hephaestus -- t_1 Escalated to the lead: the review thread ended failed",
      "hephaestus move-task --board=factory --to=ready -- t_1",
      "hephaestus move-task --board=factory --to=ready -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Admitted",
    ]);
  });

  it("fails a hand-back the plugin refuses or cannot run, after leaving the note", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("show"),
      JSON.stringify({ task: { id: "t_1", status: "triage" } }),
    );
    hermes.answer(
      (args) => args.includes("move-task"),
      JSON.stringify({ refused: "Hermes did not move task t_1 to ready." }),
    );

    await expect(b.handBack("t_1", "note")).rejects.toThrow(/did not move task t_1/);
    expect(hermes.lines()).toContain(
      "kanban --board factory comment --author=hephaestus -- t_1 note",
    );
  });

  it("leaves the note before moving a task back, and moves nothing when the note fails", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("show"),
      JSON.stringify({ task: { id: "t_1", status: "scheduled" } }),
    );
    hermes.answer(
      (args) => args.includes("comment"),
      () => {
        throw new Error("database is locked");
      },
    );

    await expect(b.handBack("t_1", "note")).rejects.toThrow(/locked/);
    expect(hermes.lines().some((line) => line.includes("unblock"))).toBe(false);
  });

  it("fails a hand-back of a task no status change can return to the lead", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args.includes("show"),
      JSON.stringify({ task: { id: "t_1", status: "archived" } }),
    );

    await expect(b.handBack("t_1", "note")).rejects.toThrow(/archived/);
  });

  it("fails a hand-back whose task is not in the lead's queue once it is done", async () => {
    const { hermes, board: b } = board();
    let statuses = ["triage", "archived"];
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status: statuses.shift() ?? "archived" } }),
    );
    hermes.answer(
      (args) => args.includes("move-task"),
      JSON.stringify({ ok: true, status: "archived" }),
    );

    await expect(b.handBack("t_1", "note")).rejects.toThrow(/archived/);

    // The lead blocks a ready task while the note goes on.
    statuses = ["ready", "blocked"];
    await expect(b.handBack("t_1", "note")).rejects.toThrow(/blocked/);
  });

  it("says why a task is parked from the event that parked it", async () => {
    const { hermes, board: b } = board();
    const block = (reason: string, kind = "blocked") => ({ kind, payload: { reason } });
    const tasks: Record<string, unknown> = {
      t_lead: {
        status: "blocked",
        events: [
          { kind: "unblocked", payload: null },
          block("Waiting on task 5 to merge."),
          { kind: "commented", payload: { author: "lead" } },
        ],
      },
      t_triage: {
        status: "triage",
        events: [block("Waiting on task 5.", "block_loop_detected")],
      },
      t_gave_up: {
        status: "blocked",
        events: [block("Old reason."), { kind: "unblocked" }, { kind: "gave_up", payload: {} }],
      },
      t_crashed: {
        status: "blocked",
        events: [
          {
            kind: "gave_up",
            payload: { failures: 1, error: "pid 12 exited with code 1 ---- 'rate limit hit'" },
          },
        ],
      },
      // Hermes reads the status and the events apart, so an unblock can land between them.
      t_unblocking: {
        status: "blocked",
        events: [block("Waiting on task 5."), { kind: "unblocked", payload: null }],
      },
      t_ready: {
        status: "ready",
        events: [block("Waiting on task 5.")],
      },
    };
    hermes.answer(
      (args) => args[1] === "show",
      (args) =>
        `noise\n${JSON.stringify({
          ok: true,
          tasks: Object.fromEntries(
            args.slice(args.indexOf("--") + 1).map((id) => [id, tasks[id] ?? null]),
          ),
        })}\n`,
    );

    const ids = Object.keys(tasks);
    expect(await b.outsideBlocks([...ids, "t_missing"])).toEqual(
      new Map([
        ["t_lead", { reason: "Waiting on task 5 to merge.", gaveUp: false }],
        ["t_triage", { reason: "Waiting on task 5.", gaveUp: false }],
        [
          "t_gave_up",
          { reason: "Hermes stopped retrying the task after repeated failures.", gaveUp: true },
        ],
        [
          "t_crashed",
          {
            reason:
              "Hermes stopped retrying the task after repeated failures. The last one: pid 12 exited with code 1 ---- 'rate limit hit'",
            gaveUp: true,
          },
        ],
      ]),
    );
    // One process reads every task.
    expect(hermes.lines()).toEqual([
      `hephaestus show --board=factory -- ${ids.join(" ")} t_missing`,
    ]);
    expect(await b.outsideBlocks([])).toEqual(new Map());
    expect(hermes.lines()).toHaveLength(1);
  });

  it("fails a read of parked tasks the plugin refuses or cannot run", async () => {
    const { hermes, board: b } = board();
    hermes.answer(
      (args) => args[1] === "show",
      JSON.stringify({ outdated: "ImportError: kanban_db" }),
    );

    await expect(b.outsideBlocks(["t_1"])).rejects.toThrow(/missing \(ImportError: kanban_db\)/);
  });

  it("completes a parked task through blocked, which Hermes completes and no worker claims", async () => {
    const { hermes, board: b } = board();
    let status = "scheduled";
    stages(hermes, () => status);
    hermes.answer(
      (args) => args.includes("show"),
      () => JSON.stringify({ task: { id: "t_1", status } }),
    );
    hermes.answer(
      (args) => args.includes("move-task"),
      () => {
        status = "blocked";
        return JSON.stringify({ ok: true, status });
      },
    );
    hermes.answer(
      (args) => args.includes("complete"),
      () => {
        status = "done";
        return "";
      },
    );

    await b.setStage("t_1", "Done");
    status = "triage";
    await b.setStage("t_1", "Done");

    expect(hermes.lines().filter((line) => !/ show |set-stage/.test(line))).toEqual([
      "hephaestus move-task --board=factory --to=blocked -- t_1",
      "kanban --board factory complete --result=Validated and merged. -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Done",
      "hephaestus move-task --board=factory --to=blocked -- t_1",
      "kanban --board factory complete --result=Validated and merged. -- t_1",
      "kanban --board factory comment --author=hephaestus -- t_1 stage=Done",
    ]);
  });
});
