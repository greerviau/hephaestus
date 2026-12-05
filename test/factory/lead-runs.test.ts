import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEAD_RUNS, LEAD_RUN_TIMEOUT_MS, LeadRuns } from "../../src/factory/lead-runs.js";
import { HermesTimeoutError, type HermesRun } from "../../src/hermes/cli.js";
import { harness, type Harness } from "./harness.js";

/** One hermes command the fake runner got, which runs until the test ends it. */
interface Call {
  args: string[];
  timeoutMs: number | undefined;
  end: () => void;
  fail: (error: Error) => void;
}

/** A fake hermes whose runs last until the test ends them, as a lead's chat run would. */
function fakeHermes(): { calls: Call[]; run: HermesRun } {
  const calls: Call[] = [];
  const run: HermesRun = (args, options) =>
    new Promise((resolve, reject) => {
      calls.push({
        args,
        timeoutMs: options?.timeoutMs,
        end: () => {
          resolve("");
        },
        fail: reject,
      });
    });
  return { calls, run };
}

function admit(h: Harness, number: number): number {
  h.github.issues.set(number, {
    number,
    title: `Issue ${String(number)}`,
    body: "Do the thing.",
    author: "owner",
    state: "OPEN",
  });
  return h.tasks.create({ repo: "octo/app", issueNumber: number, title: `Issue ${String(number)}` })
    .id;
}

function leadRuns(h: Harness, run: HermesRun): LeadRuns {
  return new LeadRuns({
    db: h.db,
    tasks: h.tasks,
    hermes: () => run,
    toOwner: (taskId, reason) => h.pipeline.escalateToOwner(taskId, reason),
  });
}

/** Lets the work after a run's end, such as its record and any escalation, finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const prompt = (call: Call | undefined): string => call?.args.at(-1) ?? "";

describe("Lead runs", () => {
  it("runs the lead once for each task that waits on it, at most three at once", async () => {
    const h = harness();
    const ids = [5, 6, 7, 8, 9].map((number) => admit(h, number));
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);

    runs.tick();
    runs.tick();

    expect(LEAD_RUNS).toBe(3);
    expect(hermes.calls).toHaveLength(3);
    expect(hermes.calls.map((call) => call.args.slice(0, 4))).toEqual(
      Array.from({ length: 3 }, () => ["-p", "lead", "chat", "-q"]),
    );
    const first = ids.find((id) => prompt(hermes.calls[0]).includes(`task ${String(id)} `));
    expect(first).toBeDefined();
    await h.pipeline.queue(first ?? 0, "Do it.");
    hermes.calls[0]?.end();
    await settle();
    runs.tick();

    expect(hermes.calls).toHaveLength(4);
    const started = hermes.calls.map((call) =>
      ids.find((id) => prompt(call).includes(`task ${String(id)} `)),
    );
    expect(new Set(started).size).toBe(4);
  });

  it("starts no run for a task that does not wait on the lead or that the Hermes board runs", async () => {
    const h = harness();
    const deferred = admit(h, 5);
    await h.pipeline.defer(deferred, "after the parser lands");
    const onBoard = admit(h, 6);
    h.tasks.update(onBoard, { hermesTaskId: "h6" });
    const queued = admit(h, 7);
    await h.pipeline.queue(queued, "Do it.");
    const escalated = admit(h, 8);
    await h.pipeline.escalateToOwner(escalated, "needs a decision");
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    expect(hermes.calls).toEqual([]);
  });

  it("runs the lead for a task escalated to it", async () => {
    const h = harness();
    const id = admit(h, 5);
    await h.pipeline.escalateToOwner(id, "needs a decision");
    await h.pipeline.sendToLead(id, "Split it in two.");
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    expect(hermes.calls).toHaveLength(1);
  });

  it("stops each run at the timeout and counts a run stopped there as failed", async () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);

    runs.tick();
    expect(hermes.calls[0]?.timeoutMs).toBe(LEAD_RUN_TIMEOUT_MS);
    hermes.calls[0]?.fail(new HermesTimeoutError("hermes -p lead chat timed out"));
    await settle();
    runs.tick();

    expect(prompt(hermes.calls[1])).toContain(
      "The run took longer than 20 minutes, so Hephaestus stopped it.",
    );
    expect(h.tasks.get(id).stage).toBe("Admitted");
  });

  it("gives the lead the task, its issue, and the task's history with the last failed run's error", async () => {
    const h = harness();
    const id = admit(h, 5);
    await h.pipeline.defer(id, "Waits for the parser.");
    await h.pipeline.escalateToOwner(id, "Which parser should it use?");
    await h.pipeline.sendToLead(id, "Use the new parser.");
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);
    runs.tick();
    hermes.calls[0]?.fail(new Error("hermes -p lead chat failed: provider refused the request"));
    await settle();

    runs.tick();

    const text = prompt(hermes.calls[1]);
    expect(text).toContain(`task ${String(id)} `);
    expect(text).toContain("https://github.com/octo/app/issues/5");
    expect(text).toContain("Waits for the parser.");
    expect(text).toContain("Which parser should it use?");
    expect(text).toContain("Use the new parser.");
    expect(text).toContain("provider refused the request");
  });

  it("gives the lead the owner's answer to a parked task planned again", async () => {
    const h = harness();
    const id = admit(h, 5);
    await h.pipeline.escalateToOwner(id, "Which flag name?");
    await h.pipeline.park(id, {});
    await h.pipeline.unpark(id, "Call it --fast.");
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    expect(prompt(hermes.calls[0])).toContain("Call it --fast.");
  });

  it("counts a run that ends with its task still waiting on the lead as failed, and one that decided as not", async () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);

    runs.tick();
    hermes.calls[0]?.end();
    await settle();
    runs.tick();

    expect(prompt(hermes.calls[1])).toContain(
      "The run ended while the task still waited to be queued, deferred, split, or escalated.",
    );
    await h.pipeline.queue(id, "Do it.");
    hermes.calls[1]?.end();
    await settle();
    expect(
      h.db.prepare("SELECT outcome FROM lead_runs WHERE task_id = ? ORDER BY id").all(id),
    ).toEqual([{ outcome: "failed" }, { outcome: "decided" }]);
  });

  it("sends the task to the owner with the last error after two failed runs in a row", async () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);

    runs.tick();
    hermes.calls[0]?.end();
    await settle();
    expect(h.tasks.get(id).stage).toBe("Admitted");
    runs.tick();
    hermes.calls[1]?.fail(
      new Error("hermes -p lead chat failed: Profile lead could not initialize"),
    );
    await settle();

    const task = h.tasks.get(id);
    expect(task).toMatchObject({ stage: "Escalated", escalatedTo: "owner" });
    expect(task.reason).toContain("could not initialize");
    expect(task.reason).not.toMatch(/\b(communicator|lead|improver)\b/i);
    expect(h.tasks.events(id).map((event) => event.detail)).toContain(
      "The run failed: Profile lead could not initialize",
    );
    runs.tick();
    expect(hermes.calls).toHaveLength(2);
  });

  it("counts failures again from the start once the owner sends the task back", async () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);
    for (const index of [0, 1]) {
      runs.tick();
      hermes.calls[index]?.end();
      await settle();
    }
    await h.pipeline.sendToLead(id, "Try again.");

    runs.tick();
    hermes.calls[2]?.end();
    await settle();

    expect(h.tasks.get(id)).toMatchObject({ stage: "Escalated", escalatedTo: "lead" });
  });

  it("ends a run Hephaestus stopped during without counting it against the task", async () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    leadRuns(h, hermes.run).tick();

    const restarted = leadRuns(h, hermes.run);
    restarted.recover();
    restarted.tick();
    hermes.calls[1]?.end();
    await settle();

    expect(h.tasks.get(id).stage).toBe("Admitted");
    expect(
      h.db.prepare("SELECT outcome FROM lead_runs WHERE task_id = ? ORDER BY id").all(id),
    ).toEqual([{ outcome: "stopped" }, { outcome: "failed" }]);
  });

  it("reads only the newest history events the prompt gives, however long the task's history", () => {
    const h = harness();
    const id = admit(h, 5);
    for (let i = 0; i < 2_000; i += 1) h.tasks.event(id, "thread:followed", "noise");
    for (let i = 0; i < 40; i += 1) h.tasks.event(id, "deferred", `reason ${String(i)}`);
    for (let i = 0; i < 2_000; i += 1) h.tasks.event(id, "thread:followed", "noise");
    const read: number[] = [];
    const prepare = h.db.prepare.bind(h.db);
    h.db.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!/\btask_events\b/.test(sql)) return statement;
      const all = statement.all.bind(statement);
      statement.all = (...params: unknown[]) => {
        const rows = all(...(params as Parameters<typeof all>));
        read.push(rows.length);
        return rows;
      };
      return statement;
    };
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    const text = prompt(hermes.calls[0]);
    expect(text).toContain("reason 39");
    expect(text).toMatch(/reason 10$/m);
    expect(text).not.toMatch(/reason 9$/m);
    expect(text).not.toContain("noise");
    expect(Math.max(0, ...read)).toBeLessThanOrEqual(30);
  });
});

describe("lead_runs table", () => {
  it("is queried only by LeadRuns, besides the schema", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".ts") && /\blead_runs\b/.test(readFileSync(path, "utf8")))
          readers.push(path);
      }
    };
    walk("src");
    expect(readers.sort()).toEqual([
      join("src", "factory", "lead-runs.ts"),
      join("src", "store.ts"),
    ]);
  });
});
