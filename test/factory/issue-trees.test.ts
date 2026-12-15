import { describe, expect, it } from "vitest";
import { OPEN_ISSUES_LIMIT } from "../../src/factory/github.js";
import { Intake, waitsOnTriage } from "../../src/factory/intake.js";
import { harness, intakeBoard, only, type Harness } from "./harness.js";
import type { NewTask } from "../../src/hermes/board.js";

/** Issue 1 holds 2, which holds 3: a three-level tree. */
function threeLevels(h: Harness): void {
  h.github.add({ number: 1, title: "Epic", body: "The goal." });
  h.github.add({ number: 2, title: "Part", body: "One part.", parent: 1 });
  h.github.add({ number: 3, title: "Step", body: "One step.", parent: 2 });
}

describe("Intake reads issue links", () => {
  it("records each issue's parent and whether it is a container issue after one poll", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();

    expect(h.intake.issue("octo/app", 1)).toMatchObject({ parent: null, container: true });
    expect(h.intake.issue("octo/app", 2)).toMatchObject({
      parent: { repo: "octo/app", number: 1 },
      container: true,
    });
    expect(h.intake.issue("octo/app", 3)).toMatchObject({
      parent: { repo: "octo/app", number: 2 },
      container: false,
    });
  });

  it("keeps the links current as they change on GitHub", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 2)).toMatchObject({ container: true });
    expect(h.intake.issue("octo/app", 3)).toMatchObject({
      parent: { repo: "octo/app", number: 2 },
    });

    h.github.move(3, null);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 2)).toMatchObject({ container: false });
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ parent: null });
  });

  it("keeps a link to an issue of a factory project in the config's spelling", async () => {
    const h = harness((config) => {
      const policy = config.projects["octo/app"];
      if (policy === undefined) throw new Error("no project");
      delete config.projects["octo/app"];
      config.projects["Octo/App"] = policy;
    });
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({
      number: 2,
      title: "Part",
      parent: 1,
      blockedBy: [{ repo: "octo/app", number: 1, state: "OPEN" }],
    });
    await h.intake.poll();

    expect(h.intake.issue("octo/app", 2)).toMatchObject({
      parent: { repo: "Octo/App", number: 1 },
      blockedBy: [{ repo: "Octo/App", number: 1, state: "OPEN" }],
    });
  });

  it("keeps the links of an issue the open list leaves out from its own read", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 5, title: "Waits" });
    await h.intake.poll();

    // A full list of newer issues leaves both out, so intake reads them on their own.
    for (let number = 1000; number < 1000 + OPEN_ISSUES_LIMIT; number += 1) {
      h.github.add({ number, title: "New" });
    }
    h.github.move(5, 1);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 5)).toMatchObject({
      parent: { repo: "octo/app", number: 1 },
    });
    expect(h.intake.issue("octo/app", 1)).toMatchObject({ container: true });
  });

  it("gives intake the blockers GitHub lists for each issue", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "First" });
    h.github.add({
      number: 5,
      title: "Second",
      blockedBy: [
        { repo: "octo/app", number: 4, state: "OPEN" },
        { repo: "octo/lib", number: 8, state: "CLOSED" },
      ],
    });
    await h.intake.poll();

    expect(h.intake.issue("octo/app", 5)?.blockedBy).toEqual([
      { repo: "octo/app", number: 4, state: "OPEN" },
      { repo: "octo/lib", number: 8, state: "CLOSED" },
    ]);
    expect(h.intake.issue("octo/app", 4)?.blockedBy).toEqual([]);

    // A link removed on GitHub is gone after the next poll.
    const second = h.github.issues.get(5);
    if (second !== undefined) second.blockedBy = [];
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 5)?.blockedBy).toEqual([]);
  });
});

/** The issue numbers that have a task, in task order. */
function tasked(h: Harness): number[] {
  return h.tasks.list().map((task) => task.issueNumber ?? 0);
}

/** Records a launch for the task that T3 has not answered yet. */
function pendingLaunch(h: Harness, taskId: number): () => void {
  h.db
    .prepare(
      `INSERT INTO factory_launches (client_request_id, environment_id, title, provider_instance_id,
         model, config_version, task_id, status, kind, created_at, updated_at)
       VALUES (?, 'w1', 't', 'p', 'm', 1, ?, 'pending', 'implement', 'x', 'x')`,
    )
    .run(`r${String(taskId)}`, String(taskId));
  return () => {
    h.db.prepare("DELETE FROM factory_launches WHERE task_id = ?").run(String(taskId));
  };
}

/** An intake whose board records the board tasks it creates, and each batch it creates them in. */
function withBoard(h: Harness): {
  intake: Intake;
  created: NewTask[];
  batches: NewTask[][];
  parked: string[];
} {
  const created: NewTask[] = [];
  const board = intakeBoard((task) => {
    created.push(task);
    return `h${String(created.length)}`;
  });
  const intake = new Intake({
    db: h.db,
    tasks: h.tasks,
    github: h.github,
    config: () => h.config,
    board: board.board,
  });
  return { intake, created, batches: board.batches, parked: board.parked };
}

/** Starts the task's implement thread, as the pipeline does. */
function start(h: Harness, taskId: number): void {
  h.tasks.transition(taskId, "Queued", "queued");
  h.tasks.transition(taskId, "Implementing", "started", {
    implementThread: `t${String(taskId)}`,
    startedAt: "2026-11-25T12:00:00Z",
  });
}

describe("Container issue admission", () => {
  it("admits every leaf issue under a container issue, at any depth, and gives the container none", async () => {
    const h = harness();
    threeLevels(h);
    h.github.add({ number: 4, title: "Other part", parent: 1 });
    await h.intake.poll();

    const admitted = await h.intake.approve("octo/app", 1);
    expect(admitted.map((task) => task.issueNumber).sort()).toEqual([3, 4]);
    expect(tasked(h).sort()).toEqual([3, 4]);
    for (const number of [1, 2, 3, 4]) {
      expect(h.intake.issue("octo/app", number)?.state).toBe("admitted");
    }
    expect(h.intake.issue("octo/app", 1)?.taskId).toBeNull();
    expect(h.intake.issue("octo/app", 2)?.taskId).toBeNull();
    // Each leaf issue keeps its text, as any admitted issue does.
    expect(h.tasks.get(h.intake.issue("octo/app", 3)?.taskId ?? 0)).toMatchObject({
      issueTitle: "Step",
      issueBody: "One step.",
    });

    // Admitting it again finds the same tasks and makes no more.
    await h.intake.approve("octo/app", 1);
    await h.intake.poll();
    expect(tasked(h).sort()).toEqual([3, 4]);
  });

  it("admits a sub-issue in another factory project, and never one in a repo that is not", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    h.github.add({ number: 1, title: "Epic" });
    h.github.addIn("octo/lib", { number: 5, title: "Library part", parent: 1 });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    await h.intake.poll();

    await h.intake.approve("octo/app", 1);
    expect(h.tasks.list().map((task) => `${task.repo}#${String(task.issueNumber)}`)).toEqual([
      "octo/lib#5",
    ]);
    expect(h.intake.issue("octo/other", 6)).toBeUndefined();
  });

  it("rejects a whole issue tree, and writes to GitHub on the container issue only", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();

    await h.intake.reject("octo/app", 1, { reason: "Not now.", comment: true, close: true });
    for (const number of [1, 2, 3]) {
      expect(h.intake.issue("octo/app", number)?.state).toBe("rejected");
    }
    expect(h.github.comments.map((comment) => comment.number)).toEqual([1]);
    expect(h.github.closed).toEqual([{ number: 1, reason: "not_planned" }]);
    expect(tasked(h)).toEqual([]);
  });

  it("admits only a sub-issue's own tree while its container issue waits", async () => {
    const h = harness();
    threeLevels(h);
    h.github.add({ number: 4, title: "Other part", parent: 1 });
    h.github.add({ number: 5, title: "Other step", parent: 2 });
    await h.intake.poll();

    await h.intake.approve("octo/app", 2);
    expect(tasked(h).sort()).toEqual([3, 5]);
    expect(h.intake.issue("octo/app", 1)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 4)?.state).toBe("awaiting-owner");

    await h.intake.reject("octo/app", 1);
    expect(h.intake.issue("octo/app", 4)?.state).toBe("rejected");
    // An admitted subtree stays admitted.
    expect(h.intake.issue("octo/app", 2)?.state).toBe("admitted");
    expect(h.intake.issue("octo/app", 3)?.state).toBe("admitted");
  });

  it("admits a sub-issue attached later on the next poll, an outside issue moved under it too", async () => {
    const h = harness();
    threeLevels(h);
    h.github.add({ number: 7, title: "Waiting elsewhere" });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    expect(tasked(h)).toEqual([3]);

    h.github.add({ number: 8, title: "New step", parent: 2 });
    h.github.move(7, 1);
    await h.intake.poll();
    expect(tasked(h).sort()).toEqual([3, 7, 8]);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("admitted");
  });

  it("turns an admitted issue that gains sub-issues before any thread starts into a container issue", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Big" });
    await h.intake.poll();
    const [task] = await h.intake.approve("octo/app", 1);

    h.github.add({ number: 2, title: "Half", parent: 1 });
    h.github.add({ number: 3, title: "Other half", parent: 1 });
    await h.intake.poll();
    expect(h.tasks.get(task?.id ?? 0)).toMatchObject({ stage: "Abandoned" });
    expect(h.intake.issue("octo/app", 1)).toMatchObject({ state: "admitted", container: true });
    expect(
      h.tasks
        .list()
        .filter((each) => each.stage === "Admitted")
        .map((each) => each.issueNumber)
        .sort(),
    ).toEqual([2, 3]);
  });

  it("keeps an unstarted task whose issue gains one sub-issue", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Big" });
    await h.intake.poll();
    const [task] = await h.intake.approve("octo/app", 1);

    h.github.add({ number: 2, title: "Only part", parent: 1 });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 1)?.container).toBe(true);
    expect(h.tasks.get(task?.id ?? 0).stage).toBe("Admitted");
  });

  it("keeps a started task running when its issue gains sub-issues, and tells the lead", async () => {
    const h = harness();
    const { intake, created } = withBoard(h);
    h.github.add({ number: 1, title: "Big" });
    await intake.poll();
    const [task] = await intake.approve("octo/app", 1);
    start(h, task?.id ?? 0);

    h.github.add({ number: 2, title: "Half", parent: 1 });
    h.github.add({ number: 3, title: "Other half", parent: 1 });
    await intake.poll();
    expect(h.tasks.get(task?.id ?? 0).stage).toBe("Implementing");
    expect(tasked(h).sort()).toEqual([1, 2, 3]);
    const notes = created.slice(1).map((each) => each.body);
    expect(notes).toHaveLength(2);
    for (const body of notes) {
      expect(body).toContain("#1");
      expect(body).toContain("#2");
      expect(body).toContain("#3");
      expect(body).toContain(`task ${String(task?.id ?? 0)}`);
    }
  });

  it("abandons the unstarted tasks under a container issue the owner closes, and keeps started ones", async () => {
    const h = harness();
    threeLevels(h);
    h.github.add({ number: 4, title: "Other part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    const taskOf = (number: number): number => h.intake.issue("octo/app", number)?.taskId ?? 0;
    start(h, taskOf(4));

    const top = h.github.issues.get(1);
    if (top !== undefined) top.state = "CLOSED";
    await h.intake.poll();
    expect(h.tasks.get(taskOf(3)).stage).toBe("Abandoned");
    expect(h.tasks.get(taskOf(4)).stage).toBe("Implementing");
    expect(h.intake.issue("octo/app", 1)?.closed).toBe(true);

    // Nothing attached under a closed container issue is admitted.
    h.github.add({ number: 9, title: "Late", parent: 1 });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 9)?.state).toBe("awaiting-owner");
  });

  it("admits no sub-issue while its parent's own task may still be launching", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Big" });
    await h.intake.poll();
    const [task] = await h.intake.approve("octo/app", 1);
    const launched = pendingLaunch(h, task?.id ?? 0);

    h.github.add({ number: 2, title: "Half", parent: 1 });
    h.github.add({ number: 3, title: "Other half", parent: 1 });
    await h.intake.poll();
    expect(h.tasks.get(task?.id ?? 0).stage).toBe("Admitted");
    expect(h.intake.issue("octo/app", 2)?.state).toBe("awaiting-owner");

    // The launch never answered; once it is gone, the task gives way to its sub-issues.
    launched();
    await h.intake.poll();
    expect(h.tasks.get(task?.id ?? 0).stage).toBe("Abandoned");
    expect(h.intake.issue("octo/app", 2)?.state).toBe("admitted");
  });

  it("keeps an unstarted task whose issue gains only sub-issues nothing admits", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Big" });
    h.github.add({ number: 2, title: "Done already", state: "CLOSED" });
    await h.intake.poll();
    const [task] = await h.intake.approve("octo/app", 1);

    h.github.addIn("octo/other", { number: 6, title: "Elsewhere", parent: 1 });
    h.github.move(2, 1);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 1)?.container).toBe(true);
    expect(h.tasks.get(task?.id ?? 0).stage).toBe("Admitted");
  });

  it("tells the lead about leaf issues under a new container sub-issue of a started task", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    const { intake, created } = withBoard(h);
    h.github.add({ number: 1, title: "Big" });
    await intake.poll();
    const [task] = await intake.approve("octo/app", 1);
    start(h, task?.id ?? 0);

    h.github.add({ number: 2, title: "Half", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    h.github.addIn("octo/lib", { number: 7, title: "Library step", parent: 1 });
    await intake.poll();
    const bodies = created.slice(1).map((each) => each.body);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toContain("octo/app#1");
      expect(body).toContain(`task ${String(task?.id ?? 0)}`);
      expect(body).toContain("octo/app#2");
      expect(body).toContain("octo/lib#7");
    }
  });

  it("keeps the tasks of new sub-issues when the started task's own work closes their parent", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Big" });
    await h.intake.poll();
    const [task] = await h.intake.approve("octo/app", 1);
    start(h, task?.id ?? 0);
    h.github.add({ number: 2, title: "Half", parent: 1 });
    await h.intake.poll();
    const half = h.intake.issue("octo/app", 2)?.taskId ?? 0;

    // The started task's PR says Closes #1.
    const top = h.github.issues.get(1);
    if (top !== undefined) top.state = "CLOSED";
    await h.intake.poll();
    expect(h.tasks.get(half).stage).toBe("Admitted");
  });

  it("abandons a task under a closed container issue once its launch is no longer pending", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    const leaf = h.intake.issue("octo/app", 3)?.taskId ?? 0;
    const launched = pendingLaunch(h, leaf);

    const top = h.github.issues.get(1);
    if (top !== undefined) top.state = "CLOSED";
    await h.intake.poll();
    expect(h.tasks.get(leaf).stage).toBe("Admitted");

    launched();
    await h.intake.poll();
    expect(h.tasks.get(leaf).stage).toBe("Abandoned");
  });

  it("keeps the task of a sub-issue detached from an admitted container issue", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    const taskId = h.intake.issue("octo/app", 3)?.taskId ?? 0;

    h.github.move(3, null);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ state: "admitted", parent: null });
    expect(h.tasks.get(taskId).stage).toBe("Admitted");
  });

  it("keeps a sub-issue whose admission failed admitted and off Triage, and gives it its task on the next poll", async () => {
    const h = harness();
    threeLevels(h);
    h.github.add({ number: 4, title: "Other part", parent: 1 });
    await h.intake.poll();
    const create = h.tasks.create.bind(h.tasks);
    let fail = true;
    h.tasks.create = (task) => {
      if (fail && task.issueNumber === 3) throw new Error("the database is busy");
      return create(task);
    };

    await h.intake.approve("octo/app", 1);
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ state: "admitted", taskId: null });
    for (const number of [1, 2, 3, 4]) {
      const issue = h.intake.issue("octo/app", number);
      expect(issue === undefined ? undefined : waitsOnTriage(issue)).toBe(false);
    }

    fail = false;
    await h.intake.poll();
    expect(tasked(h).sort()).toEqual([3, 4]);
    expect(h.intake.issue("octo/app", 3)?.taskId).not.toBeNull();
  });

  it("tries a board task that could not be created again on the next poll, under the same key", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();
    const calls: string[] = [];
    let fail = true;
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: intakeBoard((task) => {
        calls.push(task.idempotencyKey);
        if (fail) throw new Error("the board is down");
        return "h1";
      }).board,
    });

    const hermesEvents = (): number =>
      h.tasks.events(task?.id ?? 0).filter((event) => event.kind === "hermes").length;
    const [task] = await intake.approve("octo/app", 1);
    expect(task?.hermesTaskId).toBeNull();
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ state: "admitted", taskId: task?.id });
    expect(hermesEvents()).toBe(1);
    // A retry that fails too adds nothing to the task's log.
    await intake.poll();
    expect(hermesEvents()).toBe(1);
    expect(calls).toHaveLength(2);

    fail = false;
    await intake.poll();
    expect(calls).toEqual(Array(3).fill(`hephaestus-task-${String(task?.id)}`));
    expect(h.tasks.get(task?.id ?? 0).hermesTaskId).toBe("h1");
    // One a board task already holds is not created again.
    await intake.poll();
    expect(calls).toHaveLength(3);
    expect(hermesEvents()).toBe(1);
    expect(tasked(h)).toEqual([3]);

    // An admission whose board task is made, or that has no board, logs no failed board task.
    h.github.add({ number: 7, title: "Alone" });
    h.github.add({ number: 8, title: "Also alone" });
    await h.intake.poll();
    const boarded = await only(intake.approve("octo/app", 7));
    const plain = await only(h.intake.approve("octo/app", 8));
    for (const each of [boarded, plain]) {
      expect(h.tasks.events(each.id).filter((event) => event.kind === "hermes")).toEqual([]);
    }
  });

  it("marks issues that wait under an admitted container issue in the tree as admitted with the rest", async () => {
    const h = harness();
    // 1 waits and holds 2, which the owner admitted on its own; 3 and 4 are attached under 2 later.
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 6, title: "First step", parent: 2 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 2);
    h.github.add({ number: 3, title: "Later step", parent: 2 });
    h.github.add({ number: 4, title: "Another later step", parent: 2 });
    const create = h.tasks.create.bind(h.tasks);
    let fail = true;
    h.tasks.create = (task) => {
      if (fail) throw new Error("the database is busy");
      return create(task);
    };
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 4)?.state).toBe("awaiting-owner");
    fail = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: intakeBoard(async () => {
        await held;
        return "h1";
      }).board,
    });

    const admitting = intake.approve("octo/app", 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const number of [1, 2, 3, 4, 6]) {
      const issue = intake.issue("octo/app", number);
      expect(issue === undefined ? undefined : waitsOnTriage(issue)).toBe(false);
    }
    release();
    await admitting;
    expect(tasked(h).sort()).toEqual([3, 4, 6]);
  });

  it("reads every board task it tries again, with the notes of started issues above, before the first board call", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Started work" });
    h.github.add({ number: 7, title: "Alone" });
    h.github.add({ number: 8, title: "Also alone" });
    await h.intake.poll();
    const bodies: string[] = [];
    let fail = true;
    // Statements prepared so far, by the board call that saw them.
    const prepared: string[] = [];
    const seen: number[] = [];
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: intakeBoard((task) => {
        if (fail) throw new Error("the board is down");
        bodies.push(task.body);
        seen.push(prepared.length);
        return `h${String(bodies.length)}`;
      }).board,
    });
    start(h, (await only(h.intake.approve("octo/app", 1))).id);
    await intake.approve("octo/app", 7);
    await intake.approve("octo/app", 8);
    h.github.add({ number: 2, title: "New part", parent: 1 });
    await intake.poll();
    expect(tasked(h).sort()).toEqual([1, 2, 7, 8]);

    fail = false;
    const prepare = h.db.prepare.bind(h.db);
    h.db.prepare = (sql: string) => {
      prepared.push(sql);
      return prepare(sql);
    };
    await intake.poll();
    expect(bodies).toHaveLength(3);
    expect(
      bodies.filter((body) => body.includes("Issue octo/app#1 gained new sub-issues")),
    ).toEqual([expect.stringContaining("octo/app/issues/2.")]);
    const between = prepared.slice(seen[0], seen.at(-1));
    expect(between.filter((sql) => /\bissues\b/.test(sql))).toEqual([]);
  });

  it("marks no issue admitted that the tree's admission does not reach", async () => {
    const h = harness();
    // 1 holds 2, which is closed and holds 3; 4, which the owner rejected; and 5, which GitHub
    // does not yet count as a container issue, over 6.
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Closed part", parent: 1 });
    h.github.add({ number: 3, title: "Under closed", parent: 2 });
    h.github.add({ number: 4, title: "Rejected part", parent: 1 });
    h.github.add({ number: 5, title: "New container", parent: 1 });
    h.github.add({ number: 6, title: "Not counted yet", parent: 5 });
    await h.intake.poll();
    await h.intake.reject("octo/app", 4);
    // Attached under the rejected issue afterwards, so it waits on its own.
    h.github.add({ number: 10, title: "Under rejected", parent: 4 });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 10)?.state).toBe("awaiting-owner");
    h.db.prepare("UPDATE issues SET closed = 1 WHERE number = 2").run();
    h.db.prepare("UPDATE issues SET container = 0 WHERE number = 5").run();

    await h.intake.approve("octo/app", 1);
    expect(h.intake.issue("octo/app", 2)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 3)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 4)?.state).toBe("rejected");
    expect(h.intake.issue("octo/app", 6)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 10)?.state).toBe("awaiting-owner");
    expect(tasked(h)).toEqual([5]);
  });

  it("admits a leaf issue on its own as before, leaving the tree around it waiting", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();

    const [task] = await h.intake.approve("octo/app", 3);
    expect(task?.issueNumber).toBe(3);
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ state: "admitted", taskId: task?.id });
    expect(h.intake.issue("octo/app", 1)?.state).toBe("awaiting-owner");
    expect(h.intake.issue("octo/app", 2)?.state).toBe("awaiting-owner");
  });
});

describe("Sub-issue lists", () => {
  it("keeps each open container issue's sub-issues, those in other repos included", async () => {
    const h = harness();
    threeLevels(h);
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    h.github.addIn("octo/other", {
      number: 7,
      title: "Outside step",
      parent: { repo: "octo/other", number: 6 },
    });
    await h.intake.poll();

    expect(h.intake.subIssues("octo/app", 1)).toEqual([
      {
        repo: "octo/app",
        number: 2,
        title: "Part",
        body: "One part.",
        state: "OPEN",
        stateReason: null,
        container: true,
      },
      {
        repo: "octo/other",
        number: 6,
        title: "Outside part",
        body: "",
        state: "OPEN",
        stateReason: null,
        container: true,
      },
    ]);
    expect(h.intake.subIssues("octo/app", 2).map((sub) => sub.number)).toEqual([3]);
    // A sub-issue outside the factory's projects has its own list read, for the pages.
    expect(h.intake.subIssues("octo/other", 6).map((sub) => sub.number)).toEqual([7]);
    expect(h.intake.subIssues("octo/app", 3)).toEqual([]);
  });

  it("drops the list of an issue that no longer has sub-issues", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    await h.intake.poll();
    expect(h.intake.subIssues("octo/app", 1).map((sub) => sub.number)).toEqual([6]);

    const outsidePart = h.github.elsewhere.get("octo/other#6");
    if (outsidePart !== undefined) outsidePart.parent = null;
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 1)?.container).toBe(false);
    expect(h.intake.subIssues("octo/app", 1)).toEqual([]);
  });

  it("keeps the last list when a read fails", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();
    h.github.subIssueLists = () => Promise.reject(new Error("GitHub is down"));
    h.github.add({ number: 4, title: "Late", parent: 1 });
    await h.intake.poll();
    expect(h.intake.subIssues("octo/app", 1).map((sub) => sub.number)).toEqual([2]);
  });
});

describe("Closing container issues", () => {
  /** Closes an issue on GitHub, with the reason GitHub gives for it. */
  function close(
    h: Harness,
    number: number,
    reason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE",
  ): void {
    const issue = h.github.issues.get(number);
    if (issue === undefined) throw new Error(`no issue ${String(number)}`);
    issue.state = "CLOSED";
    issue.stateReason = reason;
  }

  it("closes the parent and then the top issue, in one poll, once the last leaf issue closes", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    h.github.add({ number: 4, title: "Other step", parent: 2 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    await h.intake.poll();
    close(h, 3, "COMPLETED");
    await h.intake.poll();
    expect(h.github.closed).toEqual([]);

    close(h, 4, "NOT_PLANNED");
    await h.intake.poll();

    expect(h.github.closed).toEqual([
      { number: 2, reason: "completed" },
      { number: 1, reason: "completed" },
    ]);
    await h.intake.poll();
    expect(h.github.closed).toHaveLength(2);
  });

  it("closes a container issue as not planned when no sub-issue was completed", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Other part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 2, "NOT_PLANNED");
    close(h, 3, "DUPLICATE");

    await h.intake.poll();

    expect(h.github.closed).toEqual([{ number: 1, reason: "not_planned" }]);
  });

  it("makes no close call for a container issue someone already closed", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 2, "COMPLETED");
    close(h, 1, "COMPLETED");

    await h.intake.poll();

    expect(h.github.writes).not.toContain("close");
  });

  it("leaves a container issue open while any sub-issue is open, one in another repo included", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 2, "COMPLETED");

    await h.intake.poll();

    expect(h.github.closed).toEqual([]);
  });

  it("leaves a container issue the owner reopens open until its sub-issues change", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 2, "COMPLETED");
    await h.intake.poll();
    expect(h.github.closed).toHaveLength(1);

    const epic = h.github.issues.get(1);
    if (epic === undefined) throw new Error("no issue 1");
    epic.state = "OPEN";
    await h.intake.poll();
    await h.intake.poll();
    expect(h.github.closed).toHaveLength(1);

    h.github.add({ number: 3, title: "More", parent: 1 });
    await h.intake.poll();
    close(h, 3, "NOT_PLANNED");
    await h.intake.poll();
    expect(h.github.closed).toEqual([
      { number: 1, reason: "completed" },
      { number: 1, reason: "completed" },
    ]);
  });

  it("leaves a container issue open while its own task is unfinished", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    await h.intake.poll();
    const own = (await only(h.intake.approve("octo/app", 1))).id;
    start(h, own);
    h.github.add({ number: 2, title: "Part", parent: 1 });
    await h.intake.poll();
    await h.intake.poll();
    close(h, 2, "COMPLETED");

    await h.intake.poll();

    expect(h.github.closed).toEqual([]);
  });

  it("tries a close that failed once in a poll, and again on the next poll", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 5, title: "Other epic" });
    h.github.add({ number: 6, title: "Other part", parent: 5 });
    h.github.add({ number: 7, title: "Step", parent: 6 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    await h.intake.approve("octo/app", 5);
    close(h, 2, "COMPLETED");
    close(h, 7, "COMPLETED");
    const real = h.github.setIssueState.bind(h.github);
    let tries = 0;
    h.github.setIssueState = (repo, number, state, reason) => {
      if (number !== 1) return real(repo, number, state, reason);
      tries += 1;
      return Promise.reject(new Error("GitHub refused"));
    };

    await h.intake.poll();
    expect(tries).toBe(1);
    expect(h.github.closed.map((each) => each.number)).toEqual([6, 5]);

    await h.intake.poll();
    expect(tries).toBe(2);
  });

  it("does not close the parent in the same poll when the container issue was already closed", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 3, title: "Step", parent: 2 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 3, "COMPLETED");
    const real = h.github.setIssueState.bind(h.github);
    h.github.setIssueState = async (repo, number, state, reason) => {
      if (number !== 2) return real(repo, number, state, reason);
      const done = await real(repo, number, state, reason);
      h.github.closed.pop();
      return { ...done, changed: false };
    };

    await h.intake.poll();

    expect(h.github.closed).toEqual([]);
  });

  it("checks the sub-issues again just before it closes a container issue", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    await h.intake.poll();
    await h.intake.approve("octo/app", 1);
    close(h, 2, "COMPLETED");
    const real = h.github.subIssueLists.bind(h.github);
    let reads = 0;
    h.github.subIssueLists = (issues) => {
      reads += 1;
      // Reopened between the poll's read and the close.
      if (reads === 2) {
        const part = h.github.issues.get(2);
        if (part !== undefined) part.state = "OPEN";
      }
      return real(issues);
    };

    await h.intake.poll();

    expect(h.github.closed).toEqual([]);
  });

  it("leaves a container issue that waits for the owner open", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    await h.intake.poll();
    close(h, 2, "COMPLETED");

    await h.intake.poll();

    expect(h.github.closed).toEqual([]);
  });
});

describe("Blocked-by deferral", () => {
  const blockers = (...numbers: number[]): { repo: string; number: number; state: "OPEN" }[] =>
    numbers.map((number) => ({ repo: "octo/app", number, state: "OPEN" }));

  it("creates a tree's board tasks in one call, each sub-issue blocked in the tree already parked", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Uses the parser", parent: 1, blockedBy: blockers(3) });
    h.github.add({ number: 3, title: "Parser", parent: 1 });
    h.github.add({ number: 4, title: "Unrelated", parent: 1 });
    await h.intake.poll();
    const { intake, batches, parked } = withBoard(h);

    await intake.approve("octo/app", 1);

    // Each board task came back as asked, so nothing is parked after the batch.
    expect(parked).toEqual([]);
    const taskOf = (number: number): number => intake.issue("octo/app", number)?.taskId ?? 0;
    const [user, parser, other] = [taskOf(2), taskOf(3), taskOf(4)];
    expect(batches).toHaveLength(1);
    const note = `Deferred until task ${String(parser)} is finished: On GitHub, octo/app#2 is blocked by octo/app#3 (task ${String(parser)}), which is not finished.`;
    expect(new Map(batches[0]?.map((task) => [task.idempotencyKey, task.park]))).toEqual(
      new Map([
        [`hephaestus-task-${String(user)}`, note],
        [`hephaestus-task-${String(parser)}`, undefined],
        [`hephaestus-task-${String(other)}`, undefined],
      ]),
    );
    expect(h.tasks.get(user)).toMatchObject({
      stage: "Admitted",
      deferAfter: parser,
      deferBlocked: true,
    });
    expect(h.tasks.get(user).hermesTaskId).toMatch(/^h/);
    expect(h.tasks.events(user).filter((event) => event.kind === "deferred")).toEqual([
      expect.objectContaining({ detail: note }),
    ]);
    for (const id of [parser, other]) expect(h.tasks.get(id).deferReason).toBeNull();

    // The pipeline finds the task already deferred, so it parks nothing again.
    await h.pipeline.tick();
    expect(h.tasks.events(user).filter((event) => event.kind === "deferred")).toHaveLength(1);
  });

  it("logs a failed board call on every task of the tree, and creates the deferred one parked on retry", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Uses the parser", parent: 1, blockedBy: blockers(3) });
    h.github.add({ number: 3, title: "Parser", parent: 1 });
    await h.intake.poll();
    let fail = true;
    const board = intakeBoard((task) => {
      if (fail) throw new Error("the board is down");
      return task.idempotencyKey;
    });
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: board.board,
    });

    await intake.approve("octo/app", 1);

    const user = intake.issue("octo/app", 2)?.taskId ?? 0;
    const parser = intake.issue("octo/app", 3)?.taskId ?? 0;
    for (const id of [user, parser]) {
      expect(h.tasks.events(id).filter((event) => event.kind === "hermes")).toEqual([
        expect.objectContaining({ detail: "the Hermes task could not be created" }),
      ]);
      expect(h.tasks.get(id).hermesTaskId).toBeNull();
    }

    fail = false;
    await intake.poll();
    expect(board.batches).toHaveLength(2);
    expect(
      board.batches[1]?.find((task) => task.idempotencyKey.endsWith(`-${String(user)}`))?.park,
    ).toBe(
      `Deferred until task ${String(parser)} is finished: ${h.tasks.get(user).deferReason ?? ""}`,
    );
    expect(
      board.batches[1]?.find((task) => task.idempotencyKey.endsWith(`-${String(parser)}`))?.park,
    ).toBeUndefined();
    expect(h.tasks.get(user).hermesTaskId).toBe(`hephaestus-task-${String(user)}`);
  });

  it("parks a deferred task's board task its key finds still with the lead", async () => {
    const h = harness();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Uses the parser", parent: 1, blockedBy: blockers(3) });
    h.github.add({ number: 3, title: "Parser", parent: 1 });
    await h.intake.poll();
    const board = intakeBoard((task) => task.idempotencyKey);
    const createTasks = board.board().createTasks;
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: () => ({
        ...board.board(),
        // A board task an earlier call made, which the lead's worker claimed since.
        createTasks: async (tasks) =>
          (await createTasks(tasks)).map((task) => ({ ...task, status: "running" })),
      }),
    });

    await intake.approve("octo/app", 1);

    const user = intake.issue("octo/app", 2)?.taskId ?? 0;
    expect(board.parked).toEqual([
      `hephaestus-task-${String(user)} ${h.tasks.events(user).find((event) => event.kind === "deferred")?.detail ?? ""}`,
    ]);
  });

  /** Admits issues as their own tasks, and returns the task ids in the same order. */
  async function admitAll(h: Harness, ...numbers: number[]): Promise<number[]> {
    await h.intake.poll();
    const ids: number[] = [];
    for (const number of numbers) {
      ids.push((await only(h.intake.approve("octo/app", number))).id);
      h.tasks.update(ids.at(-1) ?? 0, { hermesTaskId: `h${String(number)}` });
    }
    return ids;
  }

  it("defers a task blocked by an issue with an unfinished task, and gives it back when that task finishes", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [parser = 0, user = 0] = await admitAll(h, 4, 5);

    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ stage: "Admitted", deferAfter: parser });
    expect(h.tasks.get(user).deferReason).toContain(`octo/app#4 (task ${String(parser)})`);
    expect(h.board.at(-1)).toContain(`h5 park: Deferred until task ${String(parser)} is finished`);

    await h.pipeline.abandon(parser, "not needed");
    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ deferReason: null, deferAfter: null });
    expect(h.board.at(-1)).toContain("h5 hand back:");
  });

  it("defers a queued task that is blocked, before it starts", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    const blocked = h.github.add({ number: 5, title: "Uses the parser" });
    const [parser = 0, user = 0] = await admitAll(h, 4, 5);
    h.pipeline.pause.setPaused(true);
    await h.pipeline.queue(user, "brief");
    h.pipeline.pause.setPaused(false);
    blocked.blockedBy = blockers(4);
    await h.intake.poll();

    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ stage: "Admitted", deferAfter: parser });
    expect(h.t3.launches.map((launch) => launch.message)).not.toContainEqual(
      expect.stringContaining("Uses the parser"),
    );
  });

  it("keeps a task deferred until every blocking task is finished", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 7, title: "Lexer" });
    h.github.add({ number: 5, title: "Uses both", blockedBy: blockers(4, 7) });
    const [parser = 0, lexer = 0, user = 0] = await admitAll(h, 4, 7, 5);
    await h.pipeline.tick();

    await h.pipeline.abandon(parser, "not needed");
    await h.pipeline.tick();
    expect(h.tasks.get(user)).toMatchObject({ deferAfter: lexer });
    expect(h.tasks.get(user).deferReason).toContain(`octo/app#7 (task ${String(lexer)})`);
    expect(h.board.at(-1)).toContain(`h5 park: Deferred until task ${String(lexer)} is finished`);

    await h.pipeline.abandon(lexer, "not needed");
    await h.pipeline.tick();
    expect(h.tasks.get(user)).toMatchObject({ deferReason: null, deferAfter: null });
  });

  it("does not defer a task whose blocker has no task", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [user = 0] = await admitAll(h, 5);

    await h.pipeline.tick();

    expect(h.tasks.get(user).deferReason).toBeNull();
  });

  it("stops holding a task back once the blocked-by link is removed on GitHub", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    const blocked = h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [, user = 0] = await admitAll(h, 4, 5);
    await h.pipeline.tick();
    expect(h.tasks.get(user).deferReason).not.toBeNull();

    blocked.blockedBy = [];
    await h.intake.poll();
    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ deferReason: null, deferAfter: null });
  });

  it("refuses to queue a task whose issue is blocked by an issue with an unfinished task", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [parser = 0, user = 0] = await admitAll(h, 4, 5);

    await expect(h.pipeline.queue(user, "brief")).rejects.toThrow(
      `octo/app#4 (task ${String(parser)})`,
    );
    expect(h.tasks.get(user).stage).toBe("Admitted");
  });

  it("holds a blocked queued task back when its board task cannot be parked, and starts the rest", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    const blocked = h.github.add({ number: 5, title: "Uses the parser" });
    h.github.add({ number: 6, title: "Unrelated" });
    const [parser = 0, user = 0, other = 0] = await admitAll(h, 4, 5, 6);
    h.pipeline.pause.setPaused(true);
    await h.pipeline.queue(user, "brief");
    await h.pipeline.queue(other, "brief");
    h.pipeline.pause.setPaused(false);
    blocked.blockedBy = blockers(4);
    await h.intake.poll();
    h.hermesBoard.park = () => Promise.reject(new Error("hermes kanban timed out"));

    await h.pipeline.tick();
    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ stage: "Queued", deferReason: null });
    expect(h.tasks.get(user).waiting).toContain(`octo/app#4 (task ${String(parser)})`);
    expect(h.tasks.get(other).stage).toBe("Implementing");
    expect(h.t3.launches.map((launch) => launch.message)).not.toContainEqual(
      expect.stringContaining("Uses the parser"),
    );
    expect(h.tasks.events(user).filter((event) => event.kind === "error")).toEqual([]);
  });

  it("adds no error event on each pass while a blocked admitted task cannot be parked", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [, user = 0] = await admitAll(h, 4, 5);
    h.hermesBoard.park = () => Promise.reject(new Error("hermes kanban timed out"));

    await h.pipeline.tick();
    await h.pipeline.tick();

    expect(h.tasks.get(user).deferReason).toBeNull();
    expect(h.tasks.events(user).filter((event) => event.kind === "error")).toEqual([]);
  });

  it("holds neither task back when two issues block each other, and tells the owner once", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser", blockedBy: blockers(5) });
    h.github.add({ number: 5, title: "Uses the parser", blockedBy: blockers(4) });
    const [parser = 0, user = 0] = await admitAll(h, 4, 5);

    await h.pipeline.tick();
    await h.pipeline.tick();

    expect(h.tasks.get(parser).deferReason).toBeNull();
    expect(h.tasks.get(user).deferReason).toBeNull();
    const told = h.tasks.notifications().filter((note) => note.text.includes("each other"));
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("octo/app#4");
    expect(told[0]?.text).toContain("octo/app#5");
  });

  it("keeps a task the lead deferred parked when its deferral ends while its issue is blocked", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "Parser" });
    h.github.add({ number: 6, title: "Other" });
    const blocked = h.github.add({ number: 5, title: "Uses the parser" });
    const [parser = 0, other = 0, user = 0] = await admitAll(h, 4, 6, 5);
    await h.pipeline.defer(user, "after the other work", other);
    blocked.blockedBy = blockers(4);
    await h.intake.poll();

    await h.pipeline.abandon(other, "not needed");
    await h.pipeline.tick();

    expect(h.tasks.get(user)).toMatchObject({ deferAfter: parser, deferBlocked: true });
    expect(h.board.filter((line) => line.startsWith("h5 hand back"))).toEqual([]);
    expect(h.board.at(-1)).toContain(`h5 park: Deferred until task ${String(parser)} is finished`);
  });
});

describe("Filing sub-issues", () => {
  /** Admits issue 1 as a task, as the original issue a split starts from. */
  async function original(h: Harness): Promise<number> {
    h.github.add({ number: 1, title: "Big change", body: "All of it." });
    await h.intake.poll();
    return (await only(h.intake.approve("octo/app", 1))).id;
  }

  it("files an issue under a parent and admits it with the parent's text, keeping the parent's task while it is the only part", async () => {
    const h = harness();
    const task = await original(h);

    const part = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "First part",
      "Do A.",
      [],
      [],
      false,
      1,
    );

    expect(h.github.subIssueLinks).toEqual([{ parent: 1, child: part.number }]);
    expect(part).toMatchObject({
      state: "admitted",
      parent: { repo: "octo/app", number: 1 },
      linked: true,
      split: false,
    });
    const partTask = h.tasks.get(part.taskId ?? 0);
    expect(partTask.issueAncestors).toMatchObject([{ number: 1, title: "Big change" }]);

    await h.intake.poll();

    expect(h.tasks.get(task).stage).toBe("Admitted");
    expect(h.tasks.get(part.taskId ?? 0).stage).toBe("Admitted");
  });

  it("abandons the original's queued task when the second part is linked, before any poll", async () => {
    const h = harness();
    const task = await original(h);
    h.pipeline.pause.setPaused(true);
    await h.pipeline.queue(task, "brief");

    const first = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "First part",
      "Do A.",
      [],
      [],
      false,
      1,
    );
    expect(first.split).toBe(false);
    expect(h.tasks.get(task).stage).toBe("Queued");

    const second = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "Second part",
      "Do B.",
      [],
      [],
      false,
      1,
    );

    expect(second.split).toBe(true);
    expect(h.tasks.get(task).stage).toBe("Abandoned");
    expect(h.tasks.notifications().filter((note) => note.kind === "escalation")).toEqual([]);
  });

  it("counts the parent's sub-issues on GitHub, not only the ones the factory filed", async () => {
    const h = harness();
    const task = await original(h);
    h.github.add({ number: 5, title: "Linked by hand", parent: 1 });

    const part = await h.intake.fileIssue("lead", "octo/app", "Part", "Do A.", [], [], false, 1);

    expect(part.split).toBe(true);
    expect(h.tasks.get(task).stage).toBe("Abandoned");
  });

  it("does not count an open sub-issue in a repo that is not a factory project as a part", async () => {
    const h = harness();
    const task = await original(h);
    h.github.addIn("octo/other", { number: 6, title: "Elsewhere", parent: 1 });

    const part = await h.intake.fileIssue("lead", "octo/app", "Part", "Do A.", [], [], false, 1);
    await h.intake.poll();

    expect(part.split).toBe(false);
    expect(h.tasks.get(task).stage).toBe("Admitted");
  });

  it("counts the sub-issues intake recorded when GitHub cannot list them", async () => {
    const h = harness();
    const task = await original(h);
    h.github.subIssueLists = () => Promise.reject(new Error("GitHub is down"));

    const first = await h.intake.fileIssue("lead", "octo/app", "First", "Do A.", [], [], false, 1);
    expect(first.split).toBe(false);
    expect(h.tasks.get(task).stage).toBe("Admitted");
    const second = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "Second",
      "Do B.",
      [],
      [],
      false,
      1,
    );

    expect(second.split).toBe(true);
    expect(h.tasks.get(task).stage).toBe("Abandoned");
  });

  it("counts the parents of the links a poll makes again in one read of their sub-issues", async () => {
    const h = harness();
    const task = await original(h);
    h.github.linkFailures = 3;
    for (const title of ["First", "Second", "Third"]) {
      const part = await h.intake.fileIssue("lead", "octo/app", title, "Do it.", [], [], false, 1);
      expect(part.linked).toBe(false);
    }
    expect(h.tasks.get(task).stage).toBe("Admitted");
    const reads: number[][] = [];
    const list = h.github.subIssueLists.bind(h.github);
    h.github.subIssueLists = (issues) => {
      reads.push(issues.map((issue) => issue.number));
      return list(issues);
    };

    await h.intake.poll();

    expect(h.github.subIssueLinks).toHaveLength(3);
    expect(h.tasks.get(task).stage).toBe("Abandoned");
    // One read counts the parent's parts, and one reads the container issues' lists.
    expect(reads).toEqual([[1], [1]]);
  });

  it("abandons the original's task when a second part is linked later, and not before", async () => {
    const h = harness();
    const task = await original(h);
    await h.intake.fileIssue("lead", "octo/app", "First part", "Do A.", [], [], false, 1);
    await h.intake.poll();
    expect(h.tasks.get(task).stage).toBe("Admitted");

    h.github.add({ number: 9, title: "Second part", parent: 1 });
    await h.intake.poll();

    expect(h.tasks.get(task).stage).toBe("Abandoned");
  });

  it("stops trying a link a week after the filing", async () => {
    const h = harness();
    await original(h);
    h.github.linkFailures = 100;
    const part = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "First part",
      "Do A.",
      [],
      [],
      false,
      1,
    );
    expect(part.linked).toBe(false);

    h.setClock(Date.parse("2026-11-26T12:00:00Z"));
    await h.intake.poll();
    expect(h.github.linkFailures).toBe(98);

    h.setClock(Date.parse("2026-12-03T12:00:00Z"));
    await h.intake.poll();
    await h.intake.poll();
    expect(h.github.linkFailures).toBe(98);
  });

  it("does not try a link in a repo that is no longer a factory project", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    await original(h);
    h.github.linkFailures = 100;
    await h.intake.fileIssue("lead", "octo/app", "First part", "Do A.", [], [], false, 1);
    delete h.config.projects["octo/app"];

    await h.intake.poll();

    expect(h.github.linkFailures).toBe(99);
  });

  it("refuses a parent that does not exist or is a pull request before anything is filed", async () => {
    const h = harness();
    await original(h);
    h.github.pullNumbers.add(5);
    const writes = h.github.writes.length;

    await expect(
      h.intake.fileIssue("lead", "octo/app", "Part", "Do A.", [], [], false, 99),
    ).rejects.toThrow("does not exist");
    await expect(
      h.intake.fileIssue("lead", "octo/app", "Part", "Do A.", [], [], false, 5),
    ).rejects.toThrow("pull request");

    expect(h.github.writes.slice(writes)).toEqual([]);
  });

  it("links a filing whose reply was lost when the next poll finds it", async () => {
    const h = harness();
    await original(h);
    h.github.createIssueLostReplies = 1;

    await expect(
      h.intake.fileIssue("lead", "octo/app", "First part", "Do A.", [], [], false, 1),
    ).rejects.toThrow("timed out");
    await h.intake.poll();

    const filed = h.intake.issues().find((issue) => issue.title === "First part");
    expect(filed).toMatchObject({ provenance: "factory", state: "admitted" });
    expect(h.github.subIssueLinks).toEqual([{ parent: 1, child: filed?.number }]);
    expect(h.intake.issue("octo/app", filed?.number ?? 0)?.parent).toMatchObject({ number: 1 });
  });

  it("links the issue on the next poll when linking fails at filing", async () => {
    const h = harness();
    await original(h);
    h.github.linkFailures = 1;

    const part = await h.intake.fileIssue(
      "lead",
      "octo/app",
      "First part",
      "Do A.",
      [],
      [],
      false,
      1,
    );
    expect(part.state).toBe("admitted");
    expect(h.github.subIssueLinks).toEqual([]);

    await h.intake.poll();

    expect(h.github.subIssueLinks).toEqual([{ parent: 1, child: part.number }]);
  });
});
