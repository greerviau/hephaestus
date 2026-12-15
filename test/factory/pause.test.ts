import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Intake } from "../../src/factory/intake.js";
import { FactoryPause } from "../../src/factory/pause.js";
import { openStore } from "../../src/store.js";
import { harness, intakeBoard, type Harness } from "./harness.js";

const NOTE = "Hephaestus parked this task and hands it back when the pause ends.";

/** An admitted task that waits on the lead, with its task on the Hermes board. */
function waiting(h: Harness, repo: string, hermesTaskId: string): number {
  const { id } = h.tasks.create({ repo, issueNumber: null, title: `Work on ${repo}` });
  h.tasks.update(id, { hermesTaskId });
  return id;
}

const twoProjects = (config: Harness["config"]): void => {
  config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
};

describe("FactoryPause", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("writes the marker as the factory pauses and removes it as it resumes, once its folder exists", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-pause-"));
    const marker = join(dir, "hermes", "hephaestus-paused");
    const pause = new FactoryPause({ db: openStore(":memory:"), projects: () => ({}), marker });

    // No folder yet: nothing is written, and nothing creates the factory Hermes root early.
    pause.setPaused(true);
    expect(existsSync(join(dir, "hermes"))).toBe(false);

    mkdirSync(join(dir, "hermes"));
    pause.syncMarker();
    expect(existsSync(marker)).toBe(true);
    pause.setPaused(false);
    expect(existsSync(marker)).toBe(false);
    pause.setPaused(true);
    expect(existsSync(marker)).toBe(true);
  });

  it("says when either pause changes, and only the factory's pause writes the marker", () => {
    dir = mkdtempSync(join(tmpdir(), "hephaestus-pause-"));
    const marker = join(dir, "hephaestus-paused");
    const changed = vi.fn();
    const pause = new FactoryPause({
      db: openStore(":memory:"),
      projects: () => ({ "octo/app": { policy: { preset: "standard", overrides: {} } } }),
      marker,
      changed,
    });
    pause.setProjectPaused("octo/app", true);
    expect(existsSync(marker)).toBe(false);
    pause.setPaused(true);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("the lead's board tasks while paused", () => {
  it("parks a waiting task when the factory pauses, once, and hands it back on resume", async () => {
    const h = harness();
    const id = waiting(h, "octo/app", "hb-1");
    h.pipeline.pause.setPaused(true);

    await h.pipeline.tick();
    await h.pipeline.followPause();
    expect(h.board).toEqual([`hb-1 park: The factory is paused. ${NOTE}`]);
    expect(h.tasks.get(id).pauseParked).toBe(true);

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    await h.pipeline.followPause();
    expect(h.board.slice(1)).toEqual([
      "hb-1 hand back: The pause is over, so this task is yours again.",
    ]);
    expect(h.tasks.get(id).pauseParked).toBe(false);
  });

  it("parks only a paused project's tasks and leaves another project's with the lead", async () => {
    const h = harness(twoProjects);
    waiting(h, "octo/app", "hb-app");
    waiting(h, "octo/lib", "hb-lib");
    h.pipeline.pause.setProjectPaused("octo/app", true);

    await h.pipeline.followPause();
    expect(h.board).toEqual([`hb-app park: The project octo/app is paused. ${NOTE}`]);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await h.pipeline.followPause();
    expect(h.board.slice(1)).toEqual([
      "hb-app hand back: The pause is over, so this task is yours again.",
    ]);
  });

  it("leaves a run Hermes already claimed going, and parks the task once the run ends", async () => {
    const h = harness();
    const id = waiting(h, "octo/app", "hb-1");
    h.hermes.claimed.add("hb-1");
    h.pipeline.pause.setPaused(true);

    await h.pipeline.followPause();
    expect(h.board).toEqual([]);
    expect(h.tasks.get(id).pauseParked).toBe(false);

    h.hermes.claimed.delete("hb-1");
    await h.pipeline.followPause();
    expect(h.board).toEqual([`hb-1 park: The factory is paused. ${NOTE}`]);
    expect(h.tasks.get(id).pauseParked).toBe(true);
  });

  it("only unmarks a parked task that stopped waiting on the lead, such as one escalated to the owner", async () => {
    const h = harness();
    const id = waiting(h, "octo/app", "hb-1");
    h.pipeline.pause.setPaused(true);
    await h.pipeline.followPause();
    h.db
      .prepare("UPDATE tasks SET stage = 'Escalated', escalated_to = 'owner' WHERE id = ?")
      .run(id);

    h.pipeline.pause.setPaused(false);
    await h.pipeline.followPause();
    expect(h.board).toEqual([`hb-1 park: The factory is paused. ${NOTE}`]);
    expect(h.tasks.get(id).pauseParked).toBe(false);
  });

  it("keeps the mark when the board refuses, so the next pass tries again", async () => {
    const h = harness();
    const id = waiting(h, "octo/app", "hb-1");
    const hold = h.hermesBoard.holdWaiting.bind(h.hermesBoard);
    let fail = true;
    h.hermesBoard.holdWaiting = (task, note) =>
      fail ? Promise.reject(new Error("hermes timed out")) : hold(task, note);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.pipeline.pause.setPaused(true);

    await h.pipeline.followPause();
    expect(h.tasks.get(id).pauseParked).toBe(false);
    fail = false;
    await h.pipeline.followPause();
    expect(h.tasks.get(id).pauseParked).toBe(true);
  });

  it("parks a new board task when the factory pauses during the board call that creates it", async () => {
    const h = harness();
    const made = intakeBoard(() => "hb-new");
    const createTasks = made.board().createTasks;
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: () => ({
        ...made.board(),
        createTasks: async (tasks) => {
          const created = await createTasks(tasks);
          h.pipeline.pause.setPaused(true);
          return created;
        },
      }),
      pause: h.pipeline.pause,
    });

    const issue = await intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(made.batches[0]?.[0]?.park).toBeUndefined();
    expect(made.held).toEqual([`hb-new The factory is paused. ${NOTE}`]);
    expect(made.parked).toEqual([]);
    expect(h.tasks.get(issue.taskId ?? 0)).toMatchObject({
      hermesTaskId: "hb-new",
      pauseParked: true,
    });

    h.pipeline.pause.setPaused(false);
    await h.pipeline.followPause();
    expect(h.board).toEqual(["hb-new hand back: The pause is over, so this task is yours again."]);
  });

  it("leaves a board task the key finds claimed by a worker running while paused, unmarked", async () => {
    const h = harness();
    const made = intakeBoard(() => "hb-old");
    made.claimed.add("hb-old");
    const createTasks = made.board().createTasks;
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: () => ({
        ...made.board(),
        // A board task an earlier call made, which the lead's worker claimed since.
        createTasks: async (tasks) =>
          (await createTasks(tasks)).map((task) => ({ ...task, status: "running" })),
      }),
      pause: h.pipeline.pause,
    });
    h.pipeline.pause.setPaused(true);

    const issue = await intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(made.parked).toEqual([]);
    expect(made.held).toEqual([]);
    expect(h.tasks.get(issue.taskId ?? 0)).toMatchObject({
      hermesTaskId: "hb-old",
      pauseParked: false,
    });
  });

  it("creates the board task of a task admitted while paused already parked, and hands it back on resume", async () => {
    const h = harness();
    const made = intakeBoard(() => "hb-new");
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: made.board,
      pause: h.pipeline.pause,
    });
    h.pipeline.pause.setPaused(true);

    const issue = await intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(made.batches[0]?.[0]?.park).toBe(`The factory is paused. ${NOTE}`);
    expect(h.tasks.get(issue.taskId ?? 0)).toMatchObject({
      hermesTaskId: "hb-new",
      pauseParked: true,
    });

    h.pipeline.pause.setPaused(false);
    await h.pipeline.followPause();
    expect(h.board).toEqual(["hb-new hand back: The pause is over, so this task is yours again."]);
  });
});
