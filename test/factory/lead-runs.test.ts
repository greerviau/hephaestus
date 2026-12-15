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

function admit(h: Harness, number: number, repo = "octo/app"): number {
  h.github.issues.set(number, {
    number,
    title: `Issue ${String(number)}`,
    body: "Do the thing.",
    author: "owner",
    state: "OPEN",
  });
  return h.tasks.create({ repo, issueNumber: number, title: `Issue ${String(number)}` }).id;
}

function leadRuns(h: Harness, run: HermesRun): LeadRuns {
  return new LeadRuns({
    db: h.db,
    tasks: h.tasks,
    hermes: () => run,
    pipeline: h.pipeline,
    pause: h.pipeline.pause,
  });
}

/** Lets the work after a run's end, such as its record and any escalation, finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Whether this Node's SQLite counts each statement's VM steps. */
const STEP_COUNTS =
  typeof (harness().db.prepare("SELECT 1") as unknown as { stat?: unknown }).stat === "function";

/** Records each statement prepared on the harness's store whose SQL reads accepts. */
function watchReads(
  h: Harness,
  reads: (sql: string) => boolean,
): { sql: string; statement: unknown }[] {
  const statements: { sql: string; statement: unknown }[] = [];
  const prepare = h.db.prepare.bind(h.db);
  h.db.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (reads(sql)) statements.push({ sql, statement });
    return statement;
  };
  return statements;
}

/** Records each statement prepared on the harness's store that reads task_events by kind. */
function watchHistoryReads(h: Harness): { sql: string; statement: unknown }[] {
  return watchReads(h, (sql) => /\btask_events\b/.test(sql) && /\bkind\b/.test(sql));
}

/** Records each statement that reads lead runs by their outcome. */
function watchOutcomeReads(h: Harness): { sql: string; statement: unknown }[] {
  return watchReads(
    h,
    (sql) => /^\s*SELECT\b/.test(sql) && /\blead_runs\b/.test(sql) && /\boutcome\b/.test(sql),
  );
}

/** The VM steps the statements took, where Node's SQLite counts them. */
function vmSteps(statements: readonly { statement: unknown }[]): number {
  return statements.reduce(
    (sum, { statement }) => sum + (statement as { stat(counter: string): number }).stat("vmStep"),
    0,
  );
}

/**
 * A task whose earlier lead run failed, followed by that many decided runs and stopped runs, as
 * after many earlier rounds with the lead and restarts during runs.
 */
function withRunHistory(h: Harness, other: number): number {
  const id = admit(h, 5);
  const insert = h.db.prepare(
    "INSERT INTO lead_runs (task_id, started_at, ended_at, outcome, error) VALUES (?, 'x', 'x', ?, ?)",
  );
  insert.run(id, "failed", "the old error");
  for (const outcome of ["decided", "stopped"]) {
    for (let i = 0; i < other; i += 1) insert.run(id, outcome, null);
  }
  return id;
}

const prompt = (call: Call | undefined): string => call?.args.at(-1) ?? "";

describe("Lead runs", () => {
  it("starts no run while the factory is paused, and runs the waiting task after resume", () => {
    const h = harness();
    const id = admit(h, 5);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);
    h.pipeline.pause.setPaused(true);

    runs.tick();
    expect(hermes.calls).toHaveLength(0);

    h.pipeline.pause.setPaused(false);
    runs.tick();
    expect(hermes.calls).toHaveLength(1);
    expect(prompt(hermes.calls[0])).toContain(`task ${String(id)} `);
  });

  it("starts no run for a paused project's task and still runs another project's", () => {
    const h = harness((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    const app = admit(h, 5);
    const lib = admit(h, 6, "octo/lib");
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);
    h.pipeline.pause.setProjectPaused("octo/app", true);

    runs.tick();
    expect(hermes.calls).toHaveLength(1);
    expect(prompt(hermes.calls[0])).toContain(`task ${String(lib)} `);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    runs.tick();
    expect(hermes.calls).toHaveLength(2);
    expect(prompt(hermes.calls[1])).toContain(`task ${String(app)} `);
  });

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
    // The owner's answer may be to drop the task, which the lead can carry out.
    expect(text).toContain("drop it with drop_task when the owner decided to drop it");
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
    expect(task).toMatchObject({ stage: "Escalated", escalatedTo: "owner", ownerQuestion: false });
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

  it("gives the newest history events of the kinds the prompt names, however long the task's history", () => {
    const h = harness();
    const id = admit(h, 5);
    for (let i = 0; i < 40; i += 1) h.tasks.event(id, "deferred", `reason ${String(i)}`);
    h.tasks.event(id, "thread:followed", "noise");
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    const text = prompt(hermes.calls[0]);
    expect(text).toMatch(/reason 39$/m);
    expect(text).toMatch(/reason 10$/m);
    expect(text).not.toMatch(/reason 9$/m);
    expect(text).not.toContain("noise");
  });

  it("reads a task's history through a seek on its task and kinds, never walking its other events", () => {
    const h = harness();
    admit(h, 5);
    const statements = watchHistoryReads(h);
    const hermes = fakeHermes();

    leadRuns(h, hermes.run).tick();

    expect(statements).toHaveLength(1);
    const searches = h.db.prepare(`EXPLAIN QUERY PLAN ${statements[0]?.sql ?? ""}`).all() as {
      detail: string;
    }[];
    const reads = searches.filter((row) => /\btask_events\b/.test(row.detail));
    expect(reads.length).toBeGreaterThan(0);
    for (const row of reads) expect(row.detail).toMatch(/^SEARCH .*\(task_id=\? AND kind=\?\)$/);
  });

  // Older Node builds, such as Node 22, give no statement VM step counts. The skip sits in the
  // test body so a run that selects the test by its line skips it too.
  it("does the same query work for a task's history whatever the number of its other events", (context) => {
    if (!STEP_COUNTS) context.skip();
    const steps = (noise: number): number => {
      const h = harness();
      const id = admit(h, 5);
      for (let i = 0; i < 40; i += 1) h.tasks.event(id, "deferred", `reason ${String(i)}`);
      for (let i = 0; i < noise; i += 1) h.tasks.event(id, "thread:followed", "noise");
      const statements = watchHistoryReads(h);
      leadRuns(h, fakeHermes().run).tick();
      return vmSteps(statements);
    };

    expect(steps(10_000)).toBe(steps(10));
  });
});

describe("Lead run lookups", () => {
  it("seeks a task's failed and decided runs by their outcome, never walking its other runs", async () => {
    const h = harness();
    const id = withRunHistory(h, 3);
    const statements = watchOutcomeReads(h);
    const hermes = fakeHermes();
    const runs = leadRuns(h, hermes.run);

    runs.tick();
    hermes.calls[0]?.end();
    await settle();

    expect(prompt(hermes.calls[0])).toContain("the old error");
    expect(h.tasks.get(id).stage).toBe("Admitted");
    expect(statements.length).toBeGreaterThanOrEqual(2);
    for (const { sql } of statements) {
      const plan = h.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      const reads = plan.filter((row) => /\blead_runs\b/.test(row.detail));
      expect(reads.length).toBeGreaterThan(0);
      for (const row of reads) expect(row.detail).toMatch(/^SEARCH .*\(task_id=\? AND outcome=\?/);
    }
  });

  // Older Node builds, such as Node 22, give no statement VM step counts. The skip sits in the
  // test body so a run that selects the test by its line skips it too.
  it("does the same work to count a task's failures and find its last error whatever its other runs", async (context) => {
    if (!STEP_COUNTS) context.skip();
    const steps = async (other: number): Promise<number> => {
      const h = harness();
      withRunHistory(h, other);
      const statements = watchOutcomeReads(h);
      const hermes = fakeHermes();
      leadRuns(h, hermes.run).tick();
      hermes.calls[0]?.end();
      await settle();
      return vmSteps(statements);
    };

    expect(await steps(10_000)).toBe(await steps(10));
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
