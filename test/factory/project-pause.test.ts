import { describe, expect, it } from "vitest";
import { SHA, harness, implementResult, pr, type Harness } from "./harness.js";

const PAUSED = "The project octo/app is paused.";

let nextIssue = 10;

/** An admitted task for a new issue of `repo`, with a task on the Hermes board. */
function admitted(h: Harness, repo: string, title: string): number {
  const number = nextIssue++;
  h.github.issues.set(number, {
    number,
    title,
    body: `Body of ${title}.`,
    author: "owner",
    state: "OPEN",
  });
  const id = h.tasks.create({ repo, issueNumber: number, title }).id;
  h.tasks.update(id, { hermesTaskId: `h${String(id)}` });
  return id;
}

function twoProjects(): Harness {
  return harness((config) => {
    config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
  });
}

describe("pausing one project", () => {
  it("holds only the paused project's tasks, though one is first in the queue", async () => {
    const h = twoProjects();
    const app = admitted(h, "octo/app", "App");
    const lib = admitted(h, "octo/lib", "Lib");
    h.pipeline.pause.setProjectPaused("octo/app", true);

    await h.pipeline.queue(app, "brief app");
    await h.pipeline.queue(lib, "brief lib");
    expect(h.tasks.get(app)).toMatchObject({
      stage: "Queued",
      waiting: PAUSED,
    });
    expect(h.tasks.get(lib)).toMatchObject({ stage: "Implementing", waiting: null });
    expect(h.t3.launches).toHaveLength(1);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await h.pipeline.tick();
    expect(h.tasks.get(app)).toMatchObject({ stage: "Implementing", waiting: null });
  });

  it("holds the next thread of a paused project's task in progress", async () => {
    const h = twoProjects();
    const app = admitted(h, "octo/app", "App");
    await h.pipeline.queue(app, "brief");
    h.pipeline.pause.setProjectPaused("octo/app", true);
    h.github.prs.set(5, pr(5, SHA));
    h.finish("t1", implementResult(5, SHA));

    await h.pipeline.tick();
    expect(h.tasks.get(app)).toMatchObject({ waiting: PAUSED });
    expect(h.t3.launches).toHaveLength(1);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await h.pipeline.tick();
    expect(h.tasks.get(app).stage).toBe("Reviewing");
    expect(h.t3.launches).toHaveLength(2);
  });

  it("holds a message to a paused project's implement thread until the project resumes", async () => {
    const h = twoProjects();
    const id = admitted(h, "octo/app", "App");
    await h.pipeline.queue(id, "brief");
    h.tasks.update(id, { prNumber: 5, headSha: SHA });
    h.github.prs.set(5, pr(5, SHA));
    await h.pipeline.escalateToOwner(id, "check the PR");
    await h.pipeline.sendToLead(id, "go on");
    h.pipeline.pause.setProjectPaused("octo/app", true);
    const read = h.github.mergeState.bind(h.github);
    let reads = 0;
    h.github.mergeState = (repo, number) => {
      reads += 1;
      return read(repo, number);
    };
    await h.pipeline.startWork(id, "new brief");
    reads = 0;
    await h.pipeline.tick();
    expect(h.tasks.get(id)).toMatchObject({ stage: "Implementing", waiting: PAUSED });
    expect(h.tasks.get(id).pendingMessage).not.toBeNull();
    expect(h.t3.sends).toHaveLength(0);
    // The pause holds the message before the PR's merge state is read on GitHub.
    expect(reads).toBe(0);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await h.pipeline.tick();
    expect(h.t3.sends.map((send) => send.threadId)).toEqual(["t1"]);
    expect(h.t3.sends[0]?.message).toContain("new brief");
    expect(h.tasks.get(id)).toMatchObject({ pendingMessage: null, waiting: null });
  });

  it("holds a message when the project is paused while its PR's merge state is read", async () => {
    const h = twoProjects();
    const id = admitted(h, "octo/app", "App");
    await h.pipeline.queue(id, "brief");
    h.tasks.update(id, { prNumber: 5, headSha: SHA });
    h.github.prs.set(5, pr(5, SHA));
    await h.pipeline.escalateToOwner(id, "check the PR");
    await h.pipeline.sendToLead(id, "go on");
    h.pipeline.pause.setPaused(true);
    await h.pipeline.startWork(id, "new brief");
    const read = h.github.mergeState.bind(h.github);
    h.github.mergeState = (repo, number) => {
      h.pipeline.pause.setProjectPaused("octo/app", true);
      return read(repo, number);
    };
    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(h.t3.sends).toHaveLength(0);
    expect(h.tasks.get(id)).toMatchObject({ waiting: PAUSED });
    expect(h.tasks.get(id).pendingMessage).not.toBeNull();
  });

  it("holds the continue of a paused project's thread after its usage limit", async () => {
    const h = twoProjects();
    const id = admitted(h, "octo/app", "App");
    await h.pipeline.queue(id, "brief");
    // T3 reports no snooze, so the thread waits 30 minutes and Hephaestus continues it.
    h.limit("t1");
    await h.pipeline.tick();
    expect(h.tasks.get(id).waiting).toMatch(/usage limit/);
    h.pipeline.pause.setProjectPaused("octo/app", true);

    h.setClock(Date.parse("2026-11-25T12:31:00Z"));
    await h.pipeline.tick();
    expect(h.t3.sends).toHaveLength(0);
    expect(h.tasks.get(id)).toMatchObject({ stage: "Implementing", waiting: PAUSED });

    h.pipeline.pause.setProjectPaused("octo/app", false);
    h.setClock(Date.parse("2026-11-25T12:33:00Z"));
    await h.pipeline.tick();
    expect(h.t3.sends.map((send) => send.threadId)).toEqual(["t1"]);
    expect(h.t3.sends[0]?.message).toMatch(/usage limit/);
    expect(h.tasks.get(id).waiting).toBeNull();
  });

  it("keeps the factory's pause over every project, and a factory resume leaves a project paused", async () => {
    const h = twoProjects();
    const app = admitted(h, "octo/app", "App");
    const lib = admitted(h, "octo/lib", "Lib");
    h.pipeline.pause.setPaused(true);
    h.pipeline.pause.setProjectPaused("octo/app", true);
    await h.pipeline.queue(app, "brief app");
    await h.pipeline.queue(lib, "brief lib");
    expect(h.tasks.get(app).waiting).toBe("The factory is paused.");
    expect(h.tasks.get(lib).waiting).toBe("The factory is paused.");
    expect(h.t3.launches).toHaveLength(0);

    h.pipeline.pause.setPaused(false);
    await h.pipeline.tick();
    expect(h.pipeline.pause.pausedProjects()).toEqual(["octo/app"]);
    expect(h.tasks.get(app)).toMatchObject({
      stage: "Queued",
      waiting: PAUSED,
    });
    expect(h.tasks.get(lib).stage).toBe("Implementing");
  });

  it("keeps a project's pause across a restart", async () => {
    const h = twoProjects();
    h.pipeline.pause.setProjectPaused("octo/lib", true);
    const restarted = h.restart();
    expect(restarted.pause.pausedProjects()).toEqual(["octo/lib"]);
    const lib = admitted(h, "octo/lib", "Lib");
    await restarted.queue(lib, "brief");
    expect(h.tasks.get(lib).waiting).toBe("The project octo/lib is paused.");
    expect(h.t3.launches).toHaveLength(0);
  });

  it("finds the project whatever the repo's casing, and refuses a repo that is not one", () => {
    const h = twoProjects();
    expect(h.pipeline.pause.setProjectPaused("OCTO/Lib", true)).toEqual(["octo/lib"]);
    expect(() => h.pipeline.pause.setProjectPaused("octo/other", true)).toThrow(
      "octo/other is not a factory project.",
    );
    expect(() => h.pipeline.pause.setProjectPaused("octo/other", false)).toThrow(
      /not a factory project/,
    );
    expect(h.pipeline.pause.pausedProjects()).toEqual(["octo/lib"]);
    expect(h.pipeline.pause.paused()).toBe(false);
  });

  it("drops a removed project from the paused ones", () => {
    const h = twoProjects();
    h.pipeline.pause.setProjectPaused("octo/lib", true);
    h.pipeline.pause.setProjectPaused("octo/app", true);
    delete h.config.projects["octo/lib"];
    expect(h.pipeline.pause.pausedProjects()).toEqual(["octo/app"]);
  });
});
