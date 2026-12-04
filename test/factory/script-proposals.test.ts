import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScriptProposals } from "../../src/factory/script-proposals.js";
import { harness, type Harness } from "./harness.js";

/** Two octo/app tasks with a thread each, and a proposal store over them. */
function setup(): { h: Harness; scripts: ScriptProposals; tasks: number[] } {
  const h = harness();
  const tasks = [7, 9].map(
    (issueNumber) =>
      h.tasks.create({ repo: "octo/app", issueNumber, title: `Task for #${String(issueNumber)}` })
        .id,
  );
  for (const id of tasks) {
    h.events.recordThread({
      environmentId: "w1",
      threadId: `impl-${String(id)}`,
      title: `Task ${String(id)}`,
      providerInstanceId: "hephaestus-claude",
      model: "m",
      configVersion: 1,
      taskId: String(id),
      kind: "implement",
    });
  }
  return { h, scripts: new ScriptProposals({ ...h }), tasks };
}

function input(tasks: number[]) {
  return {
    repo: "octo/app",
    title: "Add a script that checks doc links",
    message: "Engineers checked doc links by hand in two tasks.",
    purpose: "Reads every markdown file and checks each relative link resolves.",
    inputs: "None; it reads docs/ and README.md.",
    outputs: "Each broken link with its file and line, and exit code 1 when any is broken.",
    path: "scripts/check-links.mjs",
    saves: "About 6 minutes and 40k tokens a task.",
    checked: "package.json has lint, test, and build; scripts/ has none that reads links.",
    tasks,
    evidence: tasks.map((id) => ({
      environment_id: "w1",
      thread_id: `impl-${String(id)}`,
      note: "checked links by hand",
    })),
  };
}

describe("script proposals", () => {
  it("records a suggestion as a draft and files nothing until the owner approves it", async () => {
    const { h, scripts, tasks } = setup();
    const proposal = scripts.propose(input(tasks));
    expect(proposal).toMatchObject({ state: "draft", repo: "octo/app", tasks, issueNumber: null });
    expect(scripts.waiting().map((each) => each.id)).toEqual([proposal.id]);
    expect(h.github.writes).not.toContain("issue");

    const { body } = scripts.issue(proposal.id);
    for (const part of [
      "Reads every markdown file",
      "- Inputs: None; it reads docs/ and README.md.",
      "- Outputs: Each broken link",
      "- Where: `scripts/check-links.mjs`",
      "- Saves: About 6 minutes and 40k tokens a task.",
      "scripts/ has none that reads links",
      `task ${String(tasks[0])} (#7), task ${String(tasks[1])} (#9)`,
      "`impl-",
      "## Acceptance criteria",
    ]) {
      expect(body).toContain(part);
    }

    const issue = await scripts.approve(proposal.id);
    expect(h.github.writes).toEqual(["issue"]);
    expect(h.github.issues.get(issue.number)).toMatchObject({
      title: "Add a script that checks doc links",
      body,
    });
    // The filed issue is ordinary factory work: intake admits it and gives it a task.
    expect(issue).toMatchObject({ provenance: "factory", filedBy: "improver", state: "admitted" });
    expect(issue.taskId).not.toBeNull();
    expect(scripts.get(proposal.id)).toMatchObject({ state: "filed", issueNumber: issue.number });
    expect(scripts.waiting()).toEqual([]);
    await expect(scripts.approve(proposal.id)).rejects.toThrow(/is filed/);
    expect(h.github.writes).toEqual(["issue"]);
  });

  it("files nothing for a rejected suggestion", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    scripts.reject(id);
    expect(scripts.get(id).state).toBe("rejected");
    await expect(scripts.approve(id)).rejects.toThrow(/is rejected/);
    expect(h.github.writes).toEqual([]);
  });

  it("files the issue once when the owner approves twice at the same time", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    const results = await Promise.allSettled([scripts.approve(id), scripts.approve(id)]);
    expect(results.map((each) => each.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(h.github.writes).toEqual(["issue"]);
  });

  it("settles a suggestion whose filing lost its reply once intake records the issue", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    const other = scripts.propose({ ...input(tasks), title: "Add a script that lists stale docs" });
    h.github.createIssueLostReplies = 1;
    await expect(scripts.approve(id)).rejects.toThrow(/timed out/);
    await h.intake.poll();
    const recorded = h.intake.issues().find((issue) => issue.title === input(tasks).title);
    expect(recorded).toMatchObject({ filedBy: "improver", state: "admitted" });
    expect(scripts.waiting().map((each) => each.id)).toEqual([other.id]);
    expect(scripts.get(id)).toMatchObject({ state: "filed", issueNumber: recorded?.number });
    await expect(scripts.approve(id)).rejects.toThrow(/is filed/);
    expect(h.github.writes).toEqual(["issue"]);
    expect(h.tasks.list().filter((task) => task.issueNumber === recorded?.number)).toHaveLength(1);
  });

  it("files no second issue when the owner approves again before the waiting list is read", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    h.github.createIssueLostReplies = 1;
    await expect(scripts.approve(id)).rejects.toThrow(/timed out/);
    await h.intake.poll();
    const issue = await scripts.approve(id).catch((error: unknown) => error);
    expect(issue).toBeInstanceOf(Error);
    expect(h.github.writes).toEqual(["issue"]);
    expect(scripts.get(id).state).toBe("filed");
  });

  it("gives a lost-reply issue to the approved draft, not an older draft of the same title", async () => {
    const { h, scripts, tasks } = setup();
    const older = scripts.propose(input(tasks));
    const newer = scripts.propose(input(tasks));
    h.github.createIssueLostReplies = 1;
    await expect(scripts.approve(newer.id)).rejects.toThrow(/timed out/);
    await h.intake.poll();
    const recorded = h.intake.issues().find((issue) => issue.title === input(tasks).title);
    expect(scripts.waiting().map((each) => each.id)).toEqual([older.id]);
    expect(scripts.get(newer.id)).toMatchObject({ state: "filed", issueNumber: recorded?.number });
    expect(scripts.get(older.id)).toMatchObject({ state: "draft", issueNumber: null });
    await expect(scripts.approve(newer.id)).rejects.toThrow(/is filed/);
    expect(h.github.writes).toEqual(["issue"]);
  });

  it("reads no filed proposals while no approval has started", () => {
    const { h, scripts, tasks } = setup();
    scripts.propose(input(tasks));
    const seen: string[] = [];
    const prepare = h.db.prepare.bind(h.db);
    h.db.prepare = (sql: string) => {
      seen.push(sql);
      return prepare(sql);
    };
    expect(scripts.waiting()).toHaveLength(1);
    expect(seen.filter((sql) => /state = 'filed'|FROM issues/.test(sql))).toEqual([]);
  });

  it("does not take an issue filed for an earlier suggestion of the same title", async () => {
    const { h, scripts, tasks } = setup();
    const first = scripts.propose(input(tasks));
    const filed = await scripts.approve(first.id);
    const again = scripts.propose(input(tasks));
    // Its approval fails before GitHub, so it has a recorded filing whose text matches the first issue.
    const projects = h.config.projects;
    h.config.projects = {};
    await expect(scripts.approve(again.id)).rejects.toThrow(/not a factory project/);
    h.config.projects = projects;
    expect(scripts.get(again.id).filingAt).not.toBeNull();
    expect(scripts.issue(again.id)).toEqual(scripts.issue(first.id));
    expect(scripts.waiting().map((each) => each.id)).toEqual([again.id]);
    expect(scripts.get(again.id)).toMatchObject({ state: "draft", issueNumber: null });
    expect(scripts.get(first.id)).toMatchObject({ state: "filed", issueNumber: filed.number });
  });

  it("gives a lost-reply issue to the draft whose text it has when another same-titled draft also started filing", async () => {
    const { h, scripts, tasks } = setup();
    const filedDraft = scripts.propose(input(tasks));
    const other = scripts.propose({ ...input(tasks), message: "Links broke in a third task too." });
    const projects = h.config.projects;
    h.config.projects = {};
    await expect(scripts.approve(other.id)).rejects.toThrow(/not a factory project/);
    h.config.projects = projects;
    h.github.createIssueLostReplies = 1;
    await expect(scripts.approve(filedDraft.id)).rejects.toThrow(/timed out/);
    await h.intake.poll();
    const recorded = h.intake.issues().find((issue) => issue.title === input(tasks).title);
    expect(scripts.waiting().map((each) => each.id)).toEqual([other.id]);
    expect(scripts.get(filedDraft.id)).toMatchObject({
      state: "filed",
      issueNumber: recorded?.number,
    });
    expect(scripts.get(other.id)).toMatchObject({ state: "draft", issueNumber: null });
  });

  it("refuses to reject a suggestion whose lost-reply issue a poll recorded", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    h.github.createIssueLostReplies = 1;
    await expect(scripts.approve(id)).rejects.toThrow(/timed out/);
    await h.intake.poll();
    expect(() => {
      scripts.reject(id);
    }).toThrow(/is filed/);
    expect(scripts.get(id).state).toBe("filed");
  });

  it("keeps the suggestion a draft when filing fails, so it can be approved again", async () => {
    const { h, scripts, tasks } = setup();
    const { id } = scripts.propose(input(tasks));
    h.config.projects = {};
    await expect(scripts.approve(id)).rejects.toThrow(/not a factory project/);
    expect(scripts.get(id).state).toBe("draft");
  });

  it("refuses a process that only one task shows", () => {
    const { scripts, tasks } = setup();
    const once = tasks.slice(0, 1);
    expect(() => scripts.propose(input([...once, ...once]))).toThrow(/at least two tasks/);
    expect(scripts.waiting()).toEqual([]);
  });

  it("refuses tasks of another project and threads that are not the tasks' own", () => {
    const { h, scripts, tasks } = setup();
    const other = h.tasks.create({ repo: "octo/other", issueNumber: 3, title: "x" }).id;
    expect(() => scripts.propose(input([tasks[0] ?? 0, other]))).toThrow(/is on octo\/other/);
    h.events.recordThread({
      environmentId: "w1",
      threadId: "stray",
      title: "Task",
      providerInstanceId: "hephaestus-claude",
      model: "m",
      configVersion: 1,
      taskId: String(other),
      kind: "implement",
    });
    const stray = { ...input(tasks), evidence: [{ environment_id: "w1", thread_id: "stray" }] };
    expect(() => scripts.propose(stray)).toThrow(/not a thread of the tasks cited/);
    const missing = { ...input(tasks), evidence: [{ environment_id: "w1", thread_id: "nope" }] };
    expect(() => scripts.propose(missing)).toThrow(/not a factory thread/);
    expect(scripts.waiting()).toEqual([]);
  });
});

describe("script proposal tables", () => {
  it("are queried only by ScriptProposals, besides the schema", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          path.endsWith(".ts") &&
          /\bscript_(proposals|evidence)\b/.test(readFileSync(path, "utf8"))
        )
          readers.push(path);
      }
    };
    walk("src");
    expect(readers.sort()).toEqual([
      join("src", "factory", "script-proposals.ts"),
      join("src", "store.ts"),
    ]);
  });
});
