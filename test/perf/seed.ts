import type { Harness } from "../factory/harness.js";
import { NOW, setUp, startDashboard, type Dashboard } from "../web/dashboard.js";
import { dashboardPages, type Get, type Visit } from "./measure.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** The size of the data set the dashboard measurement runs on; docs/performance.md states it. */
const SEED: Readonly<
  Record<
    | "days"
    | "finishedPerDay"
    | "abandonedEvery"
    | "implementing"
    | "reviewing"
    | "escalated"
    | "queued"
    | "itemsPerRunningThread"
    | "triageIssues",
    number
  >
> = {
  days: 30,
  finishedPerDay: 8,
  /** Every tenth finished task is abandoned instead of merged. */
  abandonedEvery: 10,
  implementing: 4,
  reviewing: 4,
  escalated: 2,
  queued: 2,
  itemsPerRunningThread: 40,
  triageIssues: 25,
};

const REPO = "octo/app";

function thread(h: Harness, id: number, threadId: string, kind: string, status: string): void {
  h.events.recordThread({
    environmentId: "w1",
    threadId,
    title: `Hephaestus: ${kind} task`,
    providerInstanceId: kind === "implement" ? "hephaestus-codex" : "hephaestus-claude",
    model: kind === "implement" ? "gpt-5.5" : "claude-opus-5",
    configVersion: 1,
    taskId: String(id),
    kind,
  });
  h.events.setStatus("w1", threadId, status);
}

function started(h: Harness, issue: number, at: number): number {
  h.setClock(at);
  const id = h.tasks.create({
    repo: REPO,
    issueNumber: issue,
    title: `Work item ${String(issue)}`,
  }).id;
  h.tasks.transition(id, "Queued", "the lead queued the work");
  h.tasks.transition(id, "Implementing", "work started", {
    workerEnv: "w1",
    implementer: "codex",
    implementThread: `t-impl-${String(id)}`,
    startedAt: new Date(at).toISOString(),
  });
  return id;
}

/**
 * A month of factory history on one project: finished tasks every day with their
 * implement and review threads, a set of active tasks in each stage the owner
 * watches, running threads with long item lists, and issues waiting in Triage.
 * It is fixed, so two runs measure the same pages. Gives one task with a
 * running thread, for its task page.
 */
export async function seedFactory(h: Harness): Promise<{ runningTask: number }> {
  let issue = 1000;
  let runningTask = 0;
  for (let day = SEED.days; day >= 1; day -= 1) {
    for (let n = 0; n < SEED.finishedPerDay; n += 1) {
      issue += 1;
      const at = NOW - day * DAY + n * HOUR;
      const id = started(h, issue, at);
      thread(h, id, `t-impl-${String(id)}`, "implement", "completed");
      if (issue % SEED.abandonedEvery === 0) {
        h.setClock(at + 2 * HOUR);
        h.tasks.transition(id, "Abandoned", "the lead abandoned the work");
        continue;
      }
      h.tasks.update(id, { prNumber: issue });
      h.tasks.transition(id, "Reviewing", `PR #${String(issue)} at abc`);
      thread(h, id, `t-review-${String(id)}`, "review", "completed");
      h.setClock(at + 3 * HOUR);
      h.tasks.transition(id, "Merging", "approved");
      h.tasks.recordMerge(REPO, issue, "m", id, false);
      h.tasks.transition(id, "Validating", "merged");
      h.setClock(at + (4 + (n % 5)) * HOUR);
      h.tasks.transition(id, "Done", "checks passed");
    }
  }

  const recent = NOW - 6 * HOUR;
  for (let n = 0; n < SEED.implementing; n += 1) {
    issue += 1;
    const id = started(h, issue, recent + n * 600_000);
    runningTask = id;
    const threadId = `t-impl-${String(id)}`;
    thread(h, id, threadId, "implement", "running");
    h.events.upsertItems(
      "w1",
      threadId,
      Array.from({ length: SEED.itemsPerRunningThread }, (_, position) => ({
        itemId: `i${String(position)}`,
        position,
        type: position % 3 === 0 ? "assistant_message" : "command",
        status: "completed",
        text: `Step ${String(position)}: npm test -- test/web/work.test.ts`,
      })),
    );
  }
  for (let n = 0; n < SEED.reviewing; n += 1) {
    issue += 1;
    const id = started(h, issue, recent + n * 600_000);
    thread(h, id, `t-impl-${String(id)}`, "implement", "completed");
    h.tasks.update(id, { prNumber: issue });
    h.tasks.transition(id, "Reviewing", `PR #${String(issue)} at abc`);
    thread(h, id, `t-review-${String(id)}`, "review", "running");
  }
  for (let n = 0; n < SEED.escalated; n += 1) {
    issue += 1;
    const id = started(h, issue, recent);
    h.tasks.transition(id, "Escalated", "to the owner: the brief needs a decision", {
      escalatedTo: "owner",
      reason: "the brief needs a decision",
    });
  }
  for (let n = 0; n < SEED.queued; n += 1) {
    issue += 1;
    h.setClock(recent);
    const id = h.tasks.create({
      repo: REPO,
      issueNumber: issue,
      title: `Queued ${String(issue)}`,
    }).id;
    h.tasks.transition(id, "Queued", "the lead queued the work");
  }

  for (let n = 0; n < SEED.triageIssues; n += 1) {
    issue += 1;
    h.github.issues.set(issue, {
      number: issue,
      title: `Outside report ${String(issue)}`,
      body: "Steps to reproduce:\n\n1. Open the page\n2. Wait",
      author: "stranger",
      state: "OPEN",
    });
  }
  h.setClock(NOW);
  await h.intake.poll();
  return { runningTask };
}

/** A set-up dashboard on the seeded data, with the pages to measure and a signed-in read of any path. */
export async function seededDashboard(): Promise<{
  dashboard: Dashboard;
  pages: Visit[];
  get: Get;
}> {
  const dashboard = await startDashboard(setUp());
  const { runningTask } = await seedFactory(dashboard.h);
  const get: Get = async (path) => {
    const response = await fetch(`${dashboard.base}${path}`, {
      headers: { cookie: dashboard.cookie },
    });
    return { status: response.status, body: await response.text() };
  };
  return { dashboard, pages: dashboardPages(runningTask), get };
}
