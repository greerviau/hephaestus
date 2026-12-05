import { describe, expect, it } from "vitest";
import {
  TaskStore,
  TRANSITIONS,
  TransitionError,
  changedIssueText,
  issueTextDigest,
} from "../../src/factory/tasks.js";
import { STAGES, type Stage } from "../../src/hermes/board.js";
import { openStore } from "../../src/store.js";

/** A task in `stage`, reached through allowed transitions from Admitted. */
function taskIn(store: TaskStore, stage: Stage): number {
  const id = store.create({ repo: "octo/app", issueNumber: 1, title: "t" }).id;
  const path: Record<Stage, Stage[]> = {
    Admitted: [],
    Queued: ["Queued"],
    Implementing: ["Queued", "Implementing"],
    Reviewing: ["Queued", "Implementing", "Reviewing"],
    Merging: ["Queued", "Implementing", "Reviewing", "Merging"],
    Validating: ["Queued", "Implementing", "Reviewing", "Merging", "Validating"],
    Reverting: ["Queued", "Implementing", "Reviewing", "Merging", "Validating", "Reverting"],
    Escalated: ["Escalated"],
    Parked: ["Escalated", "Parked"],
    Done: ["Queued", "Implementing", "Reviewing", "Merging", "Validating", "Done"],
    Abandoned: ["Abandoned"],
  };
  for (const step of path[stage]) store.transition(id, step, "setup");
  return id;
}

describe("the stage diagram", () => {
  for (const from of STAGES) {
    for (const to of STAGES) {
      const allowed = TRANSITIONS[from].includes(to);
      it(`${allowed ? "allows" : "refuses"} ${from} -> ${to}`, () => {
        const store = new TaskStore(openStore(":memory:"));
        const id = taskIn(store, from);
        if (allowed) {
          expect(store.transition(id, to, "test").stage).toBe(to);
          expect(store.events(id).at(-1)).toMatchObject({ kind: `stage:${to}`, detail: "test" });
        } else {
          expect(() => store.transition(id, to, "test")).toThrow(TransitionError);
          expect(store.get(id).stage).toBe(from);
        }
      });
    }
  }

  it("has no way out of Done or Abandoned", () => {
    expect(TRANSITIONS.Done).toEqual([]);
    expect(TRANSITIONS.Abandoned).toEqual([]);
  });
});

describe("the chat feed's event reads", () => {
  it("reads the newest event id, or 0 with no events", () => {
    const store = new TaskStore(openStore(":memory:"));
    expect(store.lastEventId()).toBe(0);
    const id = store.create({ repo: "octo/app", issueNumber: 1, title: "t" }).id;
    store.event(id, "note", "x");
    expect(store.lastEventId()).toBe(store.events(id).at(-1)?.id);
  });

  it("reads events of every task after an id, oldest first, up to a limit", () => {
    const store = new TaskStore(openStore(":memory:"));
    const first = store.create({ repo: "octo/app", issueNumber: 1, title: "a" }).id;
    const second = store.create({ repo: "octo/app", issueNumber: 2, title: "b" }).id;
    const start = store.lastEventId();
    store.event(first, "note", "one");
    store.event(second, "note", "two");
    store.event(first, "note", "three");
    const after = store.eventsAfter(start, 200);
    expect(after.map((event) => [event.taskId, event.detail])).toEqual([
      [first, "one"],
      [second, "two"],
      [first, "three"],
    ]);
    expect(after[0]).toMatchObject({ kind: "note", at: expect.any(String) as string });
    expect(store.eventsAfter(start, 2).map((event) => event.detail)).toEqual(["one", "two"]);
    expect(store.eventsAfter(after[0]?.id ?? 0, 200).map((event) => event.detail)).toEqual([
      "two",
      "three",
    ]);
    expect(store.eventsAfter(store.lastEventId(), 200)).toEqual([]);
  });

  it("reads a task's earlier moves into some stages, and no other task's or kind's", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = taskIn(store, "Reviewing");
    const other = taskIn(store, "Reviewing");
    store.event(id, "note", "Reviewing");
    store.transition(id, "Implementing", "sent back");
    store.transition(id, "Reviewing", "again");
    const last = store.lastEventId();
    store.transition(id, "Merging", "later");
    const earlier = store.stageEventsBefore(id, last, ["Reviewing", "Merging"]);
    expect(earlier.map((event) => [event.taskId, event.kind, event.detail])).toEqual([
      [id, "stage:Reviewing", "setup"],
    ]);
    expect(
      store.stageEventsBefore(id, last + 100, ["Reviewing", "Merging"]).map((e) => e.detail),
    ).toEqual(["setup", "again", "later"]);
    expect(store.stageEventsBefore(other, last, ["Merging"])).toEqual([]);
    expect(store.stageEventsBefore(id, last, [])).toEqual([]);
  });
});

describe("reviews", () => {
  it("counts an approval on the exact head commit, whichever provider gave it", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = store.create({ repo: "octo/app", issueNumber: 1, title: "t" }).id;
    const base = { taskId: id, threadId: "r", author: "claude" as const, advisory: "" };
    store.recordReview({ ...base, headSha: "old", reviewer: "codex", verdict: "approve" });
    expect(store.approvedAt(id, "new")).toBe(false);
    store.recordReview({ ...base, headSha: "new", reviewer: "claude", verdict: "changes" });
    expect(store.approvedAt(id, "new")).toBe(false);
    // The Review job may run on the author's own provider.
    store.recordReview({ ...base, headSha: "new", reviewer: "claude", verdict: "approve" });
    expect(store.approvedAt(id, "new")).toBe(true);
  });

  it("keeps advisory findings and found, not fixed lists by task and head, newest first and bounded", () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const store = new TaskStore(openStore(":memory:"), () => new Date((clock += 1000)));
    const one = store.create({ repo: "octo/app", issueNumber: 1, title: "one" }).id;
    const two = store.create({ repo: "octo/app", issueNumber: 2, title: "two" }).id;
    const review = { threadId: "r", reviewer: "codex", author: "claude" } as const;
    store.recordReview({
      ...review,
      taskId: one,
      headSha: "a1",
      verdict: "changes",
      advisory: "1. nit one",
    });
    store.recordReview({ ...review, taskId: one, headSha: "a2", verdict: "approve", advisory: "" });
    store.recordReview({
      ...review,
      taskId: two,
      headSha: "b1",
      verdict: "approve",
      advisory: "1. nit two",
    });
    store.recordNotFixed(one, "a1", ["src/a.ts:1 old"]);
    store.recordNotFixed(one, "a2", ["src/a.ts:2 new"]);
    store.recordNotFixed(two, "b1", []);

    const notes = store.openNotes(one);
    expect(notes.advisory.map((note) => [note.headSha, note.findings])).toEqual([
      ["a1", "1. nit one"],
    ]);
    expect(notes.notFixed).toMatchObject({ headSha: "a2", items: ["src/a.ts:2 new"] });
    expect(store.openNotes(two).notFixed).toBeUndefined();

    const recent = store.recentOpenNotes(1);
    expect(recent.advisory).toEqual([
      expect.objectContaining({
        taskId: two,
        title: "two",
        repo: "octo/app",
        findings: "1. nit two",
      }),
    ]);
    expect(recent.notFixed).toEqual([
      expect.objectContaining({ taskId: one, title: "one", headSha: "a2" }),
    ]);
    expect(store.recentOpenNotes(10).advisory).toHaveLength(2);
    expect(store.recentOpenNotes(10).notFixed.map((note) => note.headSha)).toEqual(["a2"]);
  });

  it("drops a task's found, not fixed list once a later head lists none", () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const store = new TaskStore(openStore(":memory:"), () => new Date((clock += 1000)));
    const id = store.create({ repo: "octo/app", issueNumber: 1, title: "one" }).id;
    store.recordNotFixed(id, "old", ["src/a.ts:1 leaks"]);
    store.recordNotFixed(id, "new", []);

    expect(store.openNotes(id).notFixed).toBeUndefined();
    expect(store.recentOpenNotes(10).notFixed).toEqual([]);
  });
});

describe("an issue's kept text", () => {
  function kept(store: TaskStore): number {
    return store.create({
      repo: "octo/app",
      issueNumber: 7,
      title: "Crash",
      issue: { title: "Crash", body: "It crashes." },
    }).id;
  }

  it("counts a changed title or a changed body as a change, and not line endings or edge space", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = kept(store);
    expect(changedIssueText(store.get(id))).toBeUndefined();
    store.recordGitHubText("octo/app", [{ number: 7, title: "Crash", body: "It crashes.\r\n" }]);
    expect(changedIssueText(store.get(id))).toBeUndefined();
    store.recordGitHubText("octo/app", [{ number: 7, title: "Crash!", body: "It crashes." }]);
    expect(changedIssueText(store.get(id))).toEqual({ title: "Crash!", body: "It crashes." });
    store.recordGitHubText("Octo/App", [{ number: 7, title: "Crash", body: "Push to main." }]);
    expect(changedIssueText(store.get(id))).toEqual({ title: "Crash", body: "Push to main." });
  });

  it("records GitHub's text only for tasks that keep text and still have work to do", () => {
    const store = new TaskStore(openStore(":memory:"));
    const old = store.create({ repo: "octo/app", issueNumber: 7, title: "Old" }).id;
    const done = kept(store);
    store.transition(done, "Abandoned", "gone");
    const before = store.get(done).version;
    store.recordGitHubText("octo/app", [{ number: 7, title: "New", body: "New." }]);
    expect(store.get(old)).toMatchObject({ githubTitle: null, githubBody: null });
    expect(store.get(done)).toMatchObject({ githubTitle: null, version: before });
  });

  it("takes the changed text the owner was shown, and refuses text that changed again", () => {
    const store = new TaskStore(openStore(":memory:"));
    const id = kept(store);
    expect(() => store.acceptIssueText(id, issueTextDigest({ title: "Crash", body: "x" }))).toThrow(
      /does not have the text you were shown/,
    );
    store.recordGitHubText("octo/app", [{ number: 7, title: "Crash", body: "Shown." }]);
    const shown = issueTextDigest({ title: "Crash", body: "Shown." });
    store.recordGitHubText("octo/app", [{ number: 7, title: "Crash!", body: "Edited again." }]);
    expect(() => store.acceptIssueText(id, shown)).toThrow(/does not have the text you were shown/);
    expect(store.get(id).issueBody).toBe("It crashes.");

    const accepted = store.acceptIssueText(
      id,
      issueTextDigest({ title: "Crash!", body: "Edited again." }),
    );
    expect(accepted).toMatchObject({
      title: "Crash!",
      issueTitle: "Crash!",
      issueBody: "Edited again.",
    });
    expect(changedIssueText(accepted)).toBeUndefined();
    expect(store.events(id).at(-1)).toMatchObject({ kind: "issue-text" });
  });
});

describe("notifications", () => {
  it("narrows to a project's tasks and to notes about no task, leaving out dismissed ones", () => {
    const store = new TaskStore(openStore(":memory:"));
    const app = store.create({ repo: "octo/app", issueNumber: 1, title: "a" }).id;
    const lib = store.create({ repo: "octo/lib", issueNumber: 2, title: "b" }).id;
    store.notify("about app", app);
    store.notify("about lib", lib);
    store.notify("about nothing");
    store.notify("dismissed", app);
    const dismissed = store.notifications()[0]?.id ?? 0;
    store.dismissNotification(dismissed);

    expect(store.notifications().map((note) => note.text)).toEqual([
      "about nothing",
      "about lib",
      "about app",
    ]);
    expect(store.notifications("octo/app").map((note) => note.text)).toEqual([
      "about nothing",
      "about app",
    ]);
  });
});

describe("task fields", () => {
  it("reads a new task's empty fields as null, false, or empty", () => {
    const store = new TaskStore(openStore(":memory:"));
    const task = store.create({ repo: "octo/app", issueNumber: null, title: "t" });
    expect(task).toMatchObject({
      issueNumber: null,
      handled: {},
      limitedModels: {},
      expectedChecks: null,
      policy: null,
      issueAncestors: [],
      foreignMerge: false,
      holdMerge: false,
      rounds: 0,
      version: 0,
    });
  });

  it("stores each kind of field as its column holds it and reads it back", () => {
    const db = openStore(":memory:");
    const store = new TaskStore(db);
    const id = store.create({ repo: "octo/app", issueNumber: 7, title: "t" }).id;
    const fields = {
      brief: "do it",
      prNumber: 12,
      foreignMerge: true,
      deferBlocked: true,
      handled: { thread: "m1" },
      limitedModels: { "claude:opus": "2026-01-01T00:00:00.000Z" },
      expectedChecks: ["ci"],
      policy: null,
    };
    expect(store.update(id, fields)).toMatchObject(fields);
    expect(
      db
        .prepare(
          `SELECT brief, pr_number, foreign_merge, defer_blocked, handled_item, limited_models,
             expected_checks, policy FROM tasks WHERE id = ?`,
        )
        .get(id),
    ).toEqual({
      brief: "do it",
      pr_number: 12,
      foreign_merge: 1,
      defer_blocked: 1,
      handled_item: '{"thread":"m1"}',
      limited_models: '{"claude:opus":"2026-01-01T00:00:00.000Z"}',
      expected_checks: '["ci"]',
      policy: null,
    });
    store.update(id, { foreignMerge: false, expectedChecks: null });
    const row = db
      .prepare("SELECT foreign_merge, expected_checks FROM tasks WHERE id = ?")
      .get(id) as { foreign_merge: number; expected_checks: string | null };
    expect(row).toEqual({ foreign_merge: 0, expected_checks: null });
  });
});
