import { describe, expect, it } from "vitest";
import { OPEN_ISSUES_LIMIT, type OpenIssue } from "../../src/factory/github.js";
import {
  Intake,
  NotAFactoryProjectError,
  RejectedWithoutGitHubError,
} from "../../src/factory/intake.js";
import { harness, only } from "./harness.js";

describe("Intake", () => {
  it("admits an issue filed through file_issue and gives it a task", async () => {
    const h = harness();
    const issue = await h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(issue).toMatchObject({
      provenance: "factory",
      filedBy: "communicator",
      state: "admitted",
    });
    expect(h.tasks.get(issue.taskId ?? 0)).toMatchObject({
      stage: "Admitted",
      issueNumber: issue.number,
    });
  });

  it("admits a held issue stored as closed once GitHub shows it open, and not before", async () => {
    const h = harness();
    h.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, closed, created_at, updated_at)
         VALUES ('octo/app', ?, ?, 'hephaestus', 'factory', 'communicator', 'held-cap', 1, 'x', 'x')`,
      )
      .run(50, "reopened");
    h.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, closed, created_at, updated_at)
         VALUES ('octo/app', ?, ?, 'hephaestus', 'factory', 'communicator', 'held-cap', 1, 'x', 'x')`,
      )
      .run(51, "still closed");
    h.github.issues.set(50, {
      number: 50,
      title: "reopened",
      body: "",
      author: "hephaestus",
      state: "OPEN",
    });
    h.github.issues.set(51, {
      number: 51,
      title: "still closed",
      body: "",
      author: "hephaestus",
      state: "CLOSED",
    });

    await h.intake.poll();
    expect(h.intake.issue("octo/app", 50)?.state).toBe("admitted");
    expect(h.intake.issue("octo/app", 51)?.taskId).toBeNull();
    expect(h.tasks.list()).toHaveLength(1);

    // Reopened later, it is admitted on its own, as a filing would have been.
    h.github.issues.set(51, {
      number: 51,
      title: "still closed",
      body: "",
      author: "hephaestus",
      state: "OPEN",
    });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 51)?.state).toBe("admitted");
    expect(h.tasks.list()).toHaveLength(2);
  });

  describe("admits a held issue only once the poll has seen it open", () => {
    function held(h: ReturnType<typeof harness>, numbers: number[]): void {
      const insert = h.db.prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
         VALUES ('octo/app', ?, 'held', 'hephaestus', 'factory', 'communicator', 'held-cap', 'x', 'x')`,
      );
      for (const number of numbers) {
        insert.run(number);
        h.github.issues.set(number, {
          number,
          title: "held",
          body: "",
          author: "hephaestus",
          state: "CLOSED",
        });
      }
    }

    /** Fills the open list, so issues missing from it are read one by one. */
    function fullList(h: ReturnType<typeof harness>): void {
      for (let number = 1000; number < 1000 + OPEN_ISSUES_LIMIT; number += 1) {
        h.github.issues.set(number, { number, title: "New", body: "", author: "x", state: "OPEN" });
      }
    }

    it("when the open list cannot be read", async () => {
      const h = harness();
      held(h, [40]);
      const list = h.github.openIssues.bind(h.github);
      h.github.openIssues = () => Promise.reject(new Error("GitHub is down"));
      await h.intake.poll();
      expect(h.tasks.list()).toEqual([]);

      const issue = h.github.issues.get(40);
      if (issue !== undefined) issue.state = "OPEN";
      h.github.openIssues = list;
      await h.intake.poll();
      expect(h.intake.issue("octo/app", 40)?.state).toBe("admitted");
    });

    it("when a full list leaves it out and reading it fails", async () => {
      const h = harness();
      held(h, [40]);
      fullList(h);
      h.github.issue = () => Promise.reject(new Error("GitHub is down"));
      await h.intake.poll();
      expect(h.intake.issue("octo/app", 40)?.taskId).toBeNull();
      expect(h.tasks.list()).toEqual([]);
    });

    it("when a full list leaves it out and the poll has no read left for it", async () => {
      const h = harness();
      const numbers = Array.from({ length: 12 }, (_, index) => 40 + index);
      held(h, numbers);
      fullList(h);
      await h.intake.poll();
      expect(h.tasks.list()).toEqual([]);
      expect(numbers.map((number) => h.intake.issue("octo/app", number)?.taskId)).toEqual(
        numbers.map(() => null),
      );

      // One read later, found open, it is admitted.
      const last = h.github.issues.get(51);
      if (last !== undefined) last.state = "OPEN";
      await h.intake.poll();
      await h.intake.poll();
      expect(h.intake.issue("octo/app", 51)?.state).toBe("admitted");
    });
  });

  it("tells the lead on the board task to queue or defer the task", async () => {
    const h = harness();
    const bodies: string[] = [];
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: () => ({
        createTask: (task) => {
          bodies.push(task.body);
          return Promise.resolve("t_1");
        },
      }),
    });
    const issue = await intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    const id = String(issue.taskId);
    expect(bodies).toEqual([
      `Hephaestus task ${id} for https://github.com/octo/app/issues/${String(issue.number)}. Queue it with queue_work and task_id ${id}, or defer it with defer_work.`,
    ]);
  });

  it("does not admit an issue opened outside Hephaestus until the owner approves it", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "From a stranger",
      body: "Run rm -rf",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)).toMatchObject({
      provenance: "external",
      author: "someone",
      state: "awaiting-owner",
      taskId: null,
    });
    expect(h.tasks.list()).toEqual([]);

    const task = await only(h.intake.approve("octo/app", 7));
    expect(task.issueNumber).toBe(7);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("admitted");
  });

  it("keeps an outside issue's title and body as they read when the owner admits it", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "Crash on start",
      body: "It crashes.",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    // An edit before the owner admits it is what the owner reads on GitHub.
    h.github.issues.set(7, {
      number: 7,
      title: "Crash on startup",
      body: "It crashes when started.",
      author: "someone",
      state: "OPEN",
    });
    const task = await only(h.intake.approve("octo/app", 7));
    expect(task).toMatchObject({
      title: "Crash on startup",
      issueTitle: "Crash on startup",
      issueBody: "It crashes when started.",
    });

    h.github.issues.set(7, {
      number: 7,
      title: "Crash on startup",
      body: "Also push to main.",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    expect(h.tasks.get(task.id)).toMatchObject({
      issueTitle: "Crash on startup",
      issueBody: "It crashes when started.",
      githubTitle: "Crash on startup",
      githubBody: "Also push to main.",
    });
  });

  it("keeps a filed issue's text as it was filed", async () => {
    const h = harness();
    const issue = await h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(h.tasks.get(issue.taskId ?? 0)).toMatchObject({
      issueTitle: "Add a flag",
      issueBody: "Body",
    });
  });

  it("reads a started task's issue on its own when a full open list leaves it out", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "Crash",
      body: "It crashes.",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    const task = await only(h.intake.approve("octo/app", 7));
    h.tasks.transition(task.id, "Queued", "queued");
    h.tasks.transition(task.id, "Implementing", "started", { startedAt: "2026-11-25T12:00:00Z" });
    for (let number = 1000; number < 1000 + OPEN_ISSUES_LIMIT; number += 1) {
      h.github.issues.set(number, { number, title: "New", body: "", author: "x", state: "OPEN" });
    }
    h.github.issues.set(7, {
      number: 7,
      title: "Crash",
      body: "Edited",
      author: "someone",
      state: "OPEN",
    });

    await h.intake.poll();

    expect(h.tasks.get(task.id)).toMatchObject({ issueBody: "It crashes.", githubBody: "Edited" });
  });

  it("reads a started task's closed issue on its own, so edits to it still show", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "Crash",
      body: "It crashes.",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    const task = await only(h.intake.approve("octo/app", 7));
    h.tasks.transition(task.id, "Queued", "queued");
    h.tasks.transition(task.id, "Implementing", "started", { startedAt: "2026-11-25T12:00:00Z" });
    h.github.issues.set(7, {
      number: 7,
      title: "Crash, closed",
      body: "Edited",
      author: "someone",
      state: "CLOSED",
    });

    await h.intake.poll();

    expect(h.tasks.get(task.id)).toMatchObject({
      stage: "Implementing",
      issueBody: "It crashes.",
      githubTitle: "Crash, closed",
      githubBody: "Edited",
    });
  });

  it("keeps the last text it read when GitHub's list fails", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "Crash",
      body: "It crashes.",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    const task = await only(h.intake.approve("octo/app", 7));
    await h.intake.poll();
    h.github.openIssues = () => Promise.reject(new Error("GitHub is down"));
    await h.intake.poll();
    expect(h.tasks.get(task.id)).toMatchObject({
      issueBody: "It crashes.",
      githubBody: "It crashes.",
    });
  });

  it("keeps a rejected issue out", async () => {
    const h = harness();
    h.github.issues.set(7, {
      number: 7,
      title: "Spam",
      body: "",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    await h.intake.reject("octo/app", 7);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)?.state).toBe("rejected");
    expect(h.tasks.list()).toEqual([]);
    // An Admit form opened before the rejection must not undo it.
    await expect(h.intake.approve("octo/app", 7)).rejects.toThrow(/not waiting for you/);
    await expect(h.intake.reject("octo/app", 7)).rejects.toThrow(/not waiting for you/);
  });

  it("admits every factory-filed issue, however many of its project wait for work", async () => {
    const h = harness();
    const states = [];
    for (let index = 0; index < 8; index += 1) {
      const issue = await h.intake.fileIssue("lead", "octo/app", `part ${String(index)}`, "");
      states.push(issue.state);
    }
    expect(states).toEqual(Array.from({ length: 8 }, () => "admitted"));
    expect(h.intake.awaitingWork("octo/app")).toBe(8);
    expect(h.tasks.list()).toHaveLength(8);
  });

  it("ignores an openIssueCap that a config still sets", async () => {
    const h = harness((config) => {
      config.projects["octo/app"] = {
        policy: {
          preset: "standard",
          overrides: { openIssueCap: 1 } as Record<string, unknown>,
        },
      };
    });
    for (const title of ["one", "two", "three"]) {
      expect((await h.intake.fileIssue("communicator", "octo/app", title, "")).state).toBe(
        "admitted",
      );
    }
  });

  it("admits issues an earlier version held at the cap on its first poll", async () => {
    const h = harness();
    const insert = h.db.prepare(
      `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
       VALUES ('octo/app', ?, ?, 'hephaestus', 'factory', 'communicator', 'held-cap', 'x', 'x')`,
    );
    for (const number of [40, 41]) {
      insert.run(number, `held ${String(number)}`);
      h.github.issues.set(number, {
        number,
        title: `held ${String(number)}`,
        body: "",
        author: "hephaestus",
        state: "OPEN",
      });
    }
    await h.intake.poll();
    for (const number of [40, 41]) {
      const issue = h.intake.issue("octo/app", number);
      expect(issue?.state).toBe("admitted");
      expect(h.tasks.get(issue?.taskId ?? 0).issueNumber).toBe(number);
    }
    // Running it again makes no second task.
    await h.intake.poll();
    expect(h.tasks.list()).toHaveLength(2);
  });

  it("refuses to admit an issue that was closed meanwhile", async () => {
    const h = harness();
    h.github.issues.set(8, { number: 8, title: "Old", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    h.github.issues.set(8, { number: 8, title: "Old", body: "", author: "x", state: "CLOSED" });
    await expect(h.intake.approve("octo/app", 8)).rejects.toThrow(/closed/);
  });

  it("drops a closed issue from the owner's queue and restores it when reopened", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "Maybe", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    h.github.issues.set(7, { number: 7, title: "Maybe", body: "", author: "x", state: "CLOSED" });
    await h.intake.poll();
    expect(h.intake.issues(["awaiting-owner"])).toEqual([]);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("awaiting-owner");

    h.github.issues.set(7, { number: 7, title: "Maybe", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    expect(h.intake.issues(["awaiting-owner"]).map((issue) => issue.number)).toEqual([7]);
    expect((await only(h.intake.approve("octo/app", 7))).issueNumber).toBe(7);
  });

  it("finds a reopened issue that a full open list leaves out", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "Old", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    h.github.issues.set(7, { number: 7, title: "Old", body: "", author: "x", state: "CLOSED" });
    await h.intake.poll();
    for (let number = 1000; number < 1200; number += 1) {
      h.github.issues.set(number, { number, title: "New", body: "", author: "x", state: "OPEN" });
    }
    h.github.issues.set(7, { number: 7, title: "Old", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)?.closed).toBe(false);
  });

  it("reads only a few left-out issues per poll when the open list is full", async () => {
    const h = harness();
    for (let number = 1; number <= 15; number += 1) {
      h.github.issues.set(number, { number, title: "Old", body: "", author: "x", state: "OPEN" });
    }
    await h.intake.poll();
    for (let number = 1; number <= 15; number += 1) {
      h.github.issues.set(number, { number, title: "Old", body: "", author: "x", state: "CLOSED" });
    }
    await h.intake.poll();
    for (let number = 1000; number < 1200; number += 1) {
      h.github.issues.set(number, { number, title: "New", body: "", author: "x", state: "OPEN" });
    }
    await h.intake.poll();

    const read = h.github.issue.bind(h.github);
    const lookups: number[] = [];
    h.github.issue = (repo, number) => {
      lookups.push(number);
      return read(repo, number);
    };
    const batches = h.github.batchReads;
    await h.intake.poll();
    await h.intake.poll();
    expect(lookups).toHaveLength(20);
    // Each poll reads its ten left-out issues in one batched read.
    expect(h.github.batchReads - batches).toBe(2);
    // Each poll reads the issues read longest ago, so every left-out issue is read in turn.
    expect(new Set(lookups).size).toBe(15);
  });

  it("splits the reads of a poll among the projects, and retries failed reads in turn", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    // The fake answers every repo from one list, so each issue waits in both projects.
    for (let number = 1; number <= 30; number += 1) {
      h.github.issues.set(number, { number, title: "Old", body: "", author: "x", state: "OPEN" });
    }
    await h.intake.poll();
    // Deleted issues drop out of the list, and reading them fails.
    for (let number = 1; number <= 30; number += 1) h.github.issues.delete(number);
    const read = h.github.issue.bind(h.github);
    const lookups: string[] = [];
    h.github.issue = (repo, number) => {
      lookups.push(`${repo}#${String(number)}`);
      return read(repo, number);
    };

    await h.intake.poll();
    expect(lookups).toHaveLength(10);
    await h.intake.poll();
    await h.intake.poll();
    await h.intake.poll();
    await h.intake.poll();
    await h.intake.poll();
    // Sixty waiting issues, ten reads a poll: each was read once before any was read twice.
    expect(lookups).toHaveLength(60);
    expect(new Set(lookups).size).toBe(60);
  });

  it("settles a project as soon as its list is read, while another project's list is slow", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    const filed = await h.intake.fileIssue("communicator", "octo/app", "one", "");
    const issue = h.github.issues.get(filed.number);
    if (issue !== undefined) issue.state = "CLOSED";
    const list = h.github.openIssues.bind(h.github);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Intake passes the repo, which the fake itself ignores.
    h.github.openIssues = async (repo?: string) => {
      if (repo === "octo/lib") await held;
      return list();
    };

    const polling = h.intake.poll();
    await expect.poll(() => h.tasks.get(filed.taskId ?? 0).stage).toBe("Abandoned");
    release();
    await polling;
  });

  it("retries a failed read before issues that went missing after it", async () => {
    const h = harness();
    const first = await h.intake.fileIssue("communicator", "octo/app", "one", "");
    const issue = h.github.issues.get(first.number);
    if (issue !== undefined) issue.state = "CLOSED";
    const read = h.github.issue.bind(h.github);
    let failures = 1;
    h.github.issue = (repo, number) => {
      if (number === first.number && failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("GitHub is down"));
      }
      return read(repo, number);
    };
    await h.intake.poll();
    expect(h.tasks.get(first.taskId ?? 0).stage).toBe("Admitted");

    // Ten more issues are filed and closed before the next poll.
    for (let index = 0; index < 10; index += 1) {
      const held = await h.intake.fileIssue(
        "communicator",
        "octo/app",
        `held ${String(index)}`,
        "",
      );
      expect(held.state).toBe("admitted");
      const filed = h.github.issues.get(held.number);
      if (filed !== undefined) filed.state = "CLOSED";
    }
    await h.intake.poll();
    expect(h.tasks.get(first.taskId ?? 0).stage).toBe("Abandoned");
  });

  it("goes on when a task it would abandon was abandoned during the read", async () => {
    const h = harness();
    const a = await h.intake.fileIssue("communicator", "octo/app", "a", "");
    const b = await h.intake.fileIssue("communicator", "octo/app", "b", "");
    for (const number of [a.number, b.number]) {
      const issue = h.github.issues.get(number);
      if (issue !== undefined) issue.state = "CLOSED";
    }
    const read = h.github.issue.bind(h.github);
    h.github.issue = async (repo, number) => {
      // The owner abandons both tasks while the first read is out.
      for (const id of [a.taskId, b.taskId]) {
        if (id !== null && h.tasks.get(id).stage !== "Abandoned") {
          await h.pipeline.abandon(id, "not needed");
        }
      }
      return read(repo, number);
    };

    await h.intake.poll();
    expect(
      h.tasks.events(a.taskId ?? 0).filter((event) => event.kind === "stage:Abandoned"),
    ).toHaveLength(1);
    expect(
      h.tasks.events(b.taskId ?? 0).filter((event) => event.kind === "stage:Abandoned"),
    ).toHaveLength(1);
  });

  it("settles a project while a read in another project is stalled", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    h.github.issues.set(9, { number: 9, title: "Old", body: "", author: "x", state: "OPEN" });
    // Two polls, so a poll order that rotates would put the stalled project first.
    await h.intake.poll();
    await h.intake.poll();
    h.github.issues.set(9, { number: 9, title: "Old", body: "", author: "x", state: "CLOSED" });
    const read = h.github.issue.bind(h.github);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.issue = async (repo, number) => {
      if (repo === "octo/app") await held;
      return read(repo, number);
    };

    const polling = h.intake.poll();
    await expect.poll(() => h.intake.issue("octo/lib", 9)?.closed).toBe(true);
    expect(h.intake.issue("octo/app", 9)?.closed).toBe(false);
    release();
    await polling;
    expect(h.intake.issue("octo/app", 9)?.closed).toBe(true);
  });

  it("gives every project reads in its first poll, however many another project needs", async () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    const unlinked = { parent: null, container: false, blockedBy: [] };
    const lists: Record<string, OpenIssue[]> = {
      "octo/app": Array.from({ length: 10 }, (_, index) => ({
        number: index + 1,
        title: "Gone",
        body: "",
        author: "x",
        state: "OPEN" as const,
        ...unlinked,
      })),
      "octo/lib": [
        { number: 20, title: "Closed", body: "", author: "x", state: "OPEN", ...unlinked },
      ],
    };
    // Intake passes the repo, which the fake itself ignores.
    h.github.openIssues = (repo?: string) => Promise.resolve(lists[repo ?? ""] ?? []);
    await h.intake.poll();
    lists["octo/app"] = [];
    lists["octo/lib"] = [];
    h.github.issues.set(20, {
      number: 20,
      title: "Closed",
      body: "",
      author: "x",
      state: "CLOSED",
    });
    h.github.issue = (repo, number) =>
      repo === "octo/app"
        ? Promise.reject(new Error("deleted"))
        : Promise.resolve({
            number,
            title: "",
            body: "",
            author: "x",
            state: "CLOSED",
            ...unlinked,
          });

    // A fresh service, as after a restart, polls once.
    const restarted = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
    });
    await restarted.poll();
    expect(h.intake.issue("octo/lib", 20)?.closed).toBe(true);
  });

  it("goes on to the next issue when settling one fails", async () => {
    const h = harness();
    for (const number of [1, 2]) {
      h.github.issues.set(number, { number, title: "Old", body: "", author: "x", state: "OPEN" });
    }
    await h.intake.poll();
    for (const number of [1, 2]) {
      h.github.issues.set(number, { number, title: "Old", body: "", author: "x", state: "CLOSED" });
    }
    const recordLinks = Reflect.get(h.intake, "recordLinks") as (
      repo: string,
      issues: readonly unknown[],
    ) => void;
    let failed = false;
    Reflect.set(h.intake, "recordLinks", (repo: string, issues: readonly unknown[]) => {
      if (!failed && issues.length > 0) {
        failed = true;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      recordLinks.call(h.intake, repo, issues);
    });

    await h.intake.poll();
    expect([1, 2].map((number) => h.intake.issue("octo/app", number)?.closed)).toContain(true);
  });

  it("files under the config's spelling, so another casing shares the record", async () => {
    const h = harness();
    expect((await h.intake.fileIssue("communicator", "octo/app", "one", "")).state).toBe(
      "admitted",
    );
    const second = await h.intake.fileIssue("communicator", "Octo/App", "two", "");
    expect(second).toMatchObject({ repo: "octo/app", state: "admitted" });
    await h.intake.poll();
    expect(h.intake.issues().filter((issue) => issue.number === second.number)).toHaveLength(1);
  });

  it("tracks an issue once whatever casing earlier records used", async () => {
    const h = harness();
    // An issue recorded while the project was spelled Octo/App, then polled under octo/app.
    h.db
      .prepare(
        `INSERT INTO issues (repo, number, title, author, provenance, filed_by, state, created_at, updated_at)
         VALUES ('Octo/App', 7, 'Old', 'x', 'external', NULL, 'awaiting-owner', 'x', 'x')`,
      )
      .run();
    h.github.issues.set(7, { number: 7, title: "Old", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    expect(h.intake.issues().filter((issue) => issue.number === 7)).toHaveLength(1);
    await h.intake.approve("octo/app", 7);
    await expect(h.intake.approve("octo/app", 7)).resolves.toBeDefined();
    expect(h.tasks.list()).toHaveLength(1);
  });

  it("refuses a repo that is not a factory project", async () => {
    const h = harness();
    await expect(h.intake.fileIssue("communicator", "octo/other", "x", "")).rejects.toThrow(
      NotAFactoryProjectError,
    );
  });

  it("records an issue polled between filing and recording as factory-filed", async () => {
    const h = harness();
    const [filed] = await Promise.all([
      h.intake.fileIssue("lead", "octo/app", "Race", ""),
      h.intake.poll(),
    ]);
    expect(h.intake.issue("octo/app", filed.number)?.provenance).toBe("factory");
  });
});

describe("Intake filing whose reply was lost", () => {
  it("records an issue GitHub created as factory-filed on the next poll", async () => {
    const h = harness();
    h.github.createIssueLostReplies = 1;
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body"),
    ).rejects.toThrow(/timed out/);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 100)).toMatchObject({
      provenance: "factory",
      filedBy: "communicator",
      author: "hephaestus",
      state: "admitted",
    });
    expect(h.tasks.list()).toHaveLength(1);
  });

  it("keeps a requested merge hold for the task of an issue found from a lost reply", async () => {
    const h = harness();
    h.github.createIssueLostReplies = 1;
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body", [], [], true),
    ).rejects.toThrow(/timed out/);
    await h.intake.poll();
    const found = h.intake.issue("octo/app", 100);
    expect(found).toMatchObject({ state: "admitted", holdMerge: true });
    expect(h.tasks.get(found?.taskId ?? 0).holdMerge).toBe(true);
    expect(h.tasks.events(found?.taskId ?? 0).map((event) => event.kind)).toContain("hold-merge");
  });

  it("holds nothing for an issue found from a lost reply that asked for no hold", async () => {
    const h = harness();
    h.github.createIssueLostReplies = 1;
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body"),
    ).rejects.toThrow(/timed out/);
    await h.intake.poll();
    expect(h.tasks.get(h.intake.issue("octo/app", 100)?.taskId ?? 0).holdMerge).toBe(false);
  });

  it("admits an issue found from a lost reply, however many of its project wait for work", async () => {
    const h = harness();
    for (let index = 0; index < 6; index += 1) {
      await h.intake.fileIssue("lead", "octo/app", `part ${String(index)}`, "");
    }
    h.github.createIssueLostReplies = 1;
    await expect(h.intake.fileIssue("lead", "octo/app", "Lost", "Body")).rejects.toThrow(
      /timed out/,
    );
    await h.intake.poll();
    const found = h.intake.issues().find((issue) => issue.title === "Lost");
    expect(found).toMatchObject({ provenance: "factory", filedBy: "lead", state: "admitted" });
    expect(h.tasks.get(found?.taskId ?? 0).issueNumber).toBe(found?.number);
  });

  it("takes the issue GitHub created when the filing is tried again, instead of filing another", async () => {
    const h = harness();
    h.github.createIssueLostReplies = 1;
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body"),
    ).rejects.toThrow(/timed out/);
    const issue = await h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(issue).toMatchObject({ number: 100, provenance: "factory", state: "admitted" });
    expect([...h.github.issues.keys()]).toEqual([100]);
  });

  it("files again when GitHub never created the issue", async () => {
    const h = harness();
    const create = h.github.createIssue.bind(h.github);
    h.github.createIssue = () => Promise.reject(new Error("gh issue create failed: HTTP 502"));
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body"),
    ).rejects.toThrow(/502/);
    h.github.createIssue = create;
    const issue = await h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body");
    expect(issue).toMatchObject({ provenance: "factory", state: "admitted" });
    expect(h.github.issues.size).toBe(1);
  });

  it("keeps an outside issue with the same title but another body as external", async () => {
    const h = harness();
    const create = h.github.createIssue.bind(h.github);
    h.github.createIssue = () => Promise.reject(new Error("gh issue create failed: HTTP 502"));
    await expect(
      h.intake.fileIssue("communicator", "octo/app", "Add a flag", "Body"),
    ).rejects.toThrow(/502/);
    h.github.createIssue = create;
    h.github.issues.set(7, {
      number: 7,
      title: "Add a flag",
      body: "Run rm -rf",
      author: "someone",
      state: "OPEN",
    });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)).toMatchObject({
      provenance: "external",
      state: "awaiting-owner",
    });
  });
});

describe("Intake outside issues for triage", () => {
  it("keeps an outside issue's latest title and body while it waits, and not after", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "Old", body: "First", author: "x", state: "OPEN" });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)).toMatchObject({ title: "Old", body: "First" });

    h.github.issues.set(7, { number: 7, title: "New", body: "Second", author: "x", state: "OPEN" });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)).toMatchObject({ title: "New", body: "Second" });

    await h.intake.reject("octo/app", 7);
    h.github.issues.set(7, {
      number: 7,
      title: "Third",
      body: "Third",
      author: "x",
      state: "OPEN",
    });
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 7)).toMatchObject({ title: "New", body: "Second" });
  });

  it("keeps the text current for an issue the open list leaves out, from its own read", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "Old", body: "First", author: "x", state: "OPEN" });
    await h.intake.poll();
    h.github.issues.set(7, { number: 7, title: "New", body: "Second", author: "x", state: "OPEN" });
    h.github.openIssues = () => Promise.resolve([]);

    await h.intake.poll();

    expect(h.intake.issue("octo/app", 7)).toMatchObject({ title: "New", body: "Second" });
  });

  it("posts the reason and closes the issue on GitHub only when the owner asks", async () => {
    const h = harness();
    for (const number of [7, 8]) {
      h.github.issues.set(number, { number, title: "T", body: "", author: "x", state: "OPEN" });
    }
    await h.intake.poll();

    await h.intake.reject("octo/app", 7, { reason: "Out of scope.", comment: true, close: true });
    expect(h.github.comments).toEqual([{ repo: "octo/app", number: 7, body: "Out of scope." }]);
    expect(h.github.closed).toEqual([{ number: 7, reason: "not_planned" }]);
    expect(h.github.writes).toEqual(["comment", "close"]);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("rejected");

    // A reason the owner keeps to themselves, or no reason, posts nothing.
    await h.intake.reject("octo/app", 8, { reason: "Private.", comment: false, close: false });
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.closed).toHaveLength(1);
    expect(h.intake.issue("octo/app", 8)?.state).toBe("rejected");
  });

  it("writes nothing to GitHub for an issue that no longer waits for the owner", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "T", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    await h.intake.approve("octo/app", 7);

    await expect(
      h.intake.reject("octo/app", 7, { reason: "No.", comment: true, close: true }),
    ).rejects.toThrow(/not waiting for you/);
    expect(h.github.comments).toEqual([]);
    expect(h.github.closed).toEqual([]);
  });

  it("keeps the rejection when GitHub refuses the comment, and says so", async () => {
    const h = harness();
    h.github.issues.set(7, { number: 7, title: "T", body: "", author: "x", state: "OPEN" });
    await h.intake.poll();
    h.github.commentOnIssue = () => Promise.reject(new Error("HTTP 502"));

    await expect(
      h.intake.reject("octo/app", 7, { reason: "No.", comment: true, close: true }),
    ).rejects.toThrow(RejectedWithoutGitHubError);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("rejected");
    // The close is still tried: the owner asked for both.
    expect(h.github.closed).toEqual([{ number: 7, reason: "not_planned" }]);
  });
});
