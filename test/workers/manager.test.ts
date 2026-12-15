import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { type Database, openStore } from "../../src/store.js";
import type { LaunchOptions, T3Adapter } from "../../src/t3/adapter.js";
import { T3ToolError } from "../../src/t3/connection.js";
import { ThreadEvents } from "../../src/t3/events.js";
import { FactoryThreads } from "../../src/t3/threads.js";
import type { ConfigRepo } from "../../src/workers/config-repo.js";
import {
  FACTORY_CLAUDE,
  FACTORY_CODEX,
  WorkerManager,
  type InstanceReport,
} from "../../src/workers/manager.js";
import { codingModelsFields, unavailableProviders } from "../../src/web/factory-settings.js";
import { sampleConfig, saveSettingsOf } from "../config/fixtures.js";
import { FactoryPause } from "../../src/factory/pause.js";
import { TaskStore } from "../../src/factory/tasks.js";
import type { Stage } from "../../src/hermes/board.js";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

/**
 * A job T3 ran: a launch, or with `turn`, a message to a thread it started earlier. `job` names
 * the job by its message, as the thread title a job of its own would have.
 */
type Run = LaunchOptions & { threadId: string; job: string; turn?: boolean };

function jobOf(message: string, providerInstanceId: string): string {
  if (message.startsWith("Hephaestus deploy thread")) return "Hephaestus: deploy config";
  if (message.startsWith("Hephaestus sign-in thread for the factory's Claude"))
    return "Hephaestus: sign in Claude";
  if (message.startsWith("Hephaestus sign-in thread for the factory's Codex"))
    return "Hephaestus: sign in Codex";
  if (message.startsWith("Hephaestus sign-in check"))
    return providerInstanceId === FACTORY_CODEX
      ? "Hephaestus: check Codex"
      : "Hephaestus: check Claude";
  if (message.startsWith("Hephaestus usage read thread")) return "Hephaestus: read usage";
  if (message.startsWith("Hephaestus cleanup thread")) return "Hephaestus: remove factory setup";
  if (message.startsWith("Hephaestus worktree cleanup thread"))
    return "Hephaestus: remove finished worktrees";
  return message;
}

class FakeT3 {
  /** Every job run, in order: launches, and turns sent to their threads. */
  launches: Run[] = [];
  /** The instance and model each thread was moved to, by thread id. */
  selections: Record<string, Pick<LaunchOptions, "providerInstanceId" | "model" | "options">> = {};
  refuse = false;
  hang = false;
  refuseSend = false;
  hangSend = false;
  /** Refuses a turn on a settled thread, as a T3 that cannot take one would. */
  refuseSettled = false;
  /** Threads out of T3's active list. */
  settled = new Set<string>();
  /** Every thread settled, in order, once per settle call. */
  settles: string[] = [];
  /** Answers a settle call T3 has carried out; replaced to hold the reply back. */
  settleReply: () => Promise<void> = () => Promise.resolve();
  async settle(_environmentId: string, threadId: string): Promise<void> {
    this.settled.add(threadId);
    this.settles.push(threadId);
    await this.settleReply();
  }
  /** The threads this fake started with exactly `title` on the environment, newest first. */
  threadsTitled(environmentId: string, title: string): Promise<string[]> {
    return Promise.resolve(
      this.launches
        .flatMap((launch) =>
          launch.environmentId === environmentId && launch.title === title && launch.turn !== true
            ? [launch.threadId]
            : [],
        )
        .reverse(),
    );
  }
  send(
    environmentId: string,
    threadId: string,
    message: string,
    clientRequestId: string,
  ): Promise<void> {
    if (this.refuseSend) {
      return Promise.reject(new T3ToolError("t3_thread_send", "invalid_request", "refused"));
    }
    if (this.hangSend) return Promise.reject(new Error("socket hang up"));
    if (this.refuseSettled && this.settled.has(threadId)) {
      return Promise.reject(new T3ToolError("t3_thread_send", "invalid_request", "settled"));
    }
    // T3 takes a turn on a settled thread and brings it back to the active list for the run.
    this.settled.delete(threadId);
    const first = this.launches.find(
      (launch) => launch.threadId === threadId && launch.turn !== true,
    );
    if (first === undefined) throw new Error(`no thread ${threadId}`);
    // A thread moved to another model runs with that selection's options alone.
    const base: Run = { ...first };
    delete base.options;
    const selection = this.selections[threadId] ?? first;
    this.launches.push({
      ...base,
      ...selection,
      environmentId,
      message,
      clientRequestId,
      threadId,
      job: jobOf(message, selection.providerInstanceId),
      turn: true,
    });
    return Promise.resolve();
  }
  configure(
    _environmentId: string,
    threadId: string,
    selection: Pick<LaunchOptions, "providerInstanceId" | "model" | "options">,
  ): Promise<void> {
    this.selections[threadId] = selection;
    return Promise.resolve();
  }
  /** When T3 wakes each snoozed thread, by thread id. */
  snoozes: Record<string, string> = {};
  /** The run T3 reports each thread on, by thread id; none when unset. */
  runs: Record<string, string> = {};
  /** Threads T3 no longer has. */
  gone = new Set<string>();
  threadState(
    _environmentId: string,
    threadId: string,
  ): Promise<{ status: string; latestRunId: string | null; snoozedUntil: string | null }> {
    if (this.gone.has(threadId)) {
      return Promise.reject(new T3ToolError("t3_thread_read", "thread_not_found", "gone"));
    }
    return Promise.resolve({
      status: "failed",
      latestRunId: this.runs[threadId] ?? null,
      snoozedUntil: this.snoozes[threadId] ?? null,
    });
  }
  launchThread(
    options: LaunchOptions,
  ): Promise<{ threadId: string; runId: null; projectId: string }> {
    if (this.refuse) {
      return Promise.reject(new T3ToolError("t3_thread_launch", "invalid_request", "refused"));
    }
    if (this.hang) return Promise.reject(new Error("socket hang up"));
    const threadId = `t${String(this.launches.length + 1)}`;
    this.launches.push({
      ...options,
      threadId,
      job: jobOf(options.message, options.providerInstanceId),
    });
    return Promise.resolve({ threadId, runId: null, projectId: "p" });
  }
}

class FakeRepo {
  published: number[] = [];
  url = "https://github.com/octo/config.git";
  shas = [SHA, SHA2];
  ensureRemote(): Promise<void> {
    return Promise.resolve();
  }
  tagFor(version: number): string {
    return `p-v${String(version)}`;
  }
  publish(version: number): Promise<string> {
    this.published.push(version);
    return Promise.resolve(this.shas[version - 1] ?? SHA);
  }
}

let db: Database;
let store: ConfigStore;
let events: ThreadEvents;
let t3: FakeT3;
let repo: FakeRepo;
let manager: WorkerManager;
let synced: number;
let clock: number;
let reports: InstanceReport[] | undefined;
/** Answers the next provider list check in place of `reports`, such as one T3 answers late. */
let probe: (() => Promise<InstanceReport[] | undefined>) | undefined;
let active: string[];
/** The titles each check of T3's running threads asked for. */
let asked: string[];

/** Passes every test turn whose thread has not ended, so the setup threads take the next job. */
function passOpenTests(): void {
  const latest = new Map<string, number>();
  t3.launches.forEach((launch, index) => latest.set(launch.threadId, index));
  for (const index of latest.values()) {
    const launch = t3.launches[index];
    if (launch === undefined || !launch.job.startsWith("Hephaestus: check ")) continue;
    const status = events.thread(launch.environmentId, launch.threadId)?.status;
    if (status === "starting") finishThread(`t${String(index + 1)}`, "FACTORY-READY");
  }
}

/** Passes test turns until none runs, as when a test that began before a sign-in runs again. */
async function passTests(): Promise<void> {
  while (manager.runningTasks().some((task) => task.kind.startsWith("test-"))) {
    passOpenTests();
    await manager.tick();
  }
}

/** Ends job run `run`, as `t<n>` for the nth launch or turn, with its reply in its thread. */
function finishThread(run: string, text: string, status = "completed"): void {
  const launch = t3.launches[Number(run.slice(1)) - 1];
  if (launch === undefined) throw new Error(`no run ${run}`);
  const { environmentId, threadId } = launch;
  const last = events.items(environmentId, threadId).at(-1)?.position ?? 0;
  events.upsertItems(environmentId, threadId, [
    {
      itemId: `final-${run}`,
      position: last + 1,
      type: "assistant_message",
      status: "completed",
      text,
    },
  ]);
  events.setStatus(environmentId, threadId, status);
}

function deployed(version: number, sha: string): string {
  return `DEPLOYED version=${String(version)} head=${sha} home=/home/w instances=wrote`;
}

function viewOf(environmentId: string): ReturnType<WorkerManager["view"]> {
  const worker = manager.worker(environmentId);
  if (worker === undefined) throw new Error(`no worker ${environmentId}`);
  return manager.view(worker);
}

/** Deploys version 1 to env-1 and passes both test turns. */
async function makeReady(): Promise<void> {
  await manager.deployVersion(1);
  finishThread("t1", deployed(1, SHA));
  await manager.tick();
  finishThread("t2", "FACTORY-READY");
  finishThread("t3", "FACTORY-READY");
  await manager.tick();
}

/** Finishes the repair deploy the next tick starts, and both test turns after it. */
async function finishRepair(): Promise<void> {
  await manager.tick();
  const deploy = t3.launches.length;
  expect(t3.launches[deploy - 1]?.job).toBe("Hephaestus: deploy config");
  finishThread(`t${String(deploy)}`, deployed(1, SHA));
  await manager.tick();
  finishThread(`t${String(deploy + 1)}`, "FACTORY-READY");
  finishThread(`t${String(deploy + 2)}`, "FACTORY-READY");
}

beforeEach(() => {
  clock = Date.parse("2026-11-25T12:00:00Z");
  const now = (): Date => new Date(clock);
  db = openStore(":memory:");
  store = new ConfigStore(db, now);
  const first = store.createVersion({ document: sampleConfig(), author: "test", message: "first" });
  store.approve(first.id);
  events = new ThreadEvents(db, now);
  t3 = new FakeT3();
  repo = new FakeRepo();
  synced = 0;
  reports = undefined;
  probe = undefined;
  active = [];
  asked = [];
  manager = new WorkerManager({
    db,
    store,
    t3: t3 as unknown as T3Adapter,
    threads: new FactoryThreads(t3 as unknown as T3Adapter, events),
    events,
    configRepo: () => repo as unknown as ConfigRepo,
    syncHermes: () => {
      synced += 1;
      return Promise.resolve();
    },
    instances: () => probe?.() ?? Promise.resolve(reports),
    activeThreads: (_environmentId, title) => {
      asked.push(title);
      return Promise.resolve(active);
    },
    pause: new FactoryPause({ db, projects: () => sampleConfig().projects }),
    now,
  });
  manager.setEnabled("env-1", "worker-1", true);
  manager.setEnabled("env-2", "worker-2", false);
});

describe("WorkerManager", () => {
  it("publishes an approved version, marks it deployed, syncs Hermes, and deploys to enabled workers only", async () => {
    await manager.deployVersion(1);

    expect(repo.published).toEqual([1]);
    expect(store.get(1).state).toBe("deployed");
    expect(manager.desired()).toEqual({
      version: 1,
      sha: SHA,
      tag: "p-v1",
      url: "https://github.com/octo/config.git",
    });
    expect(synced).toBe(1);
    expect(t3.launches.map((launch) => launch.environmentId)).toEqual(["env-1"]);
    expect(t3.launches[0]?.providerInstanceId).toBe("claudeAgent");
    expect(t3.launches[0]?.message).toContain(
      `bash deploy.sh 1 ${SHA} https://github.com/octo/config.git p-v1`,
    );
    expect(events.thread("env-1", "t1")?.kind).toBe("setup");
  });

  it("starts housekeeping threads at the configured effort after a deploy, and records it", async () => {
    const document = sampleConfig();
    document.factory.setup = { instanceId: "codex", model: "gpt-6.2-sol", effort: "max" };
    const second = store.createVersion({
      document,
      author: "test",
      message: "effort",
      parentId: 1,
    });
    saveSettingsOf(store, document);
    store.approve(second.id);

    await manager.deployVersion(second.id);

    expect(t3.launches[0]).toMatchObject({
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "max" }],
    });
    expect(events.thread("env-1", "t1")).toMatchObject({ kind: "setup", effort: "max" });
  });

  it("sends no effort for housekeeping when none is set", async () => {
    await manager.deployVersion(1);

    expect(t3.launches[0]).not.toHaveProperty("options");
    expect(events.thread("env-1", "t1")?.effort).toBeNull();
  });

  it("stays ready while a provider's check is on its usage limit when the jobs on it have a signed-in backup", async () => {
    const document = sampleConfig();
    document.factory.models.codex = {
      model: "gpt-6.2-sol",
      backup: { provider: "claude", model: "claude-sonnet-5-5" },
    };
    const second = store.createVersion({
      document,
      author: "test",
      message: "backup",
      parentId: 1,
    });
    saveSettingsOf(store, document);
    store.approve(second.id);
    await manager.deployVersion(second.id);
    finishThread("t1", deployed(second.id, SHA2));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    events.upsertItems("env-1", "t3", [
      {
        itemId: "limit",
        position: 5,
        type: "error",
        status: "failed",
        text: "You've hit your usage limit. Try again at 8:02 AM.",
      },
    ]);
    events.setStatus("env-1", "t3", "failed");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-in", codex: "limited", ready: true });
  });

  it("tells a usage limit from a lost sign-in, and checks again once the limit may have reset", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    // The Codex check ends on the provider's usage limit, with no reply.
    events.upsertItems("env-1", "t3", [
      {
        itemId: "limit",
        position: 5,
        type: "error",
        status: "failed",
        text: "You've hit your usage limit. Try again at 8:02 AM.",
      },
    ]);
    events.setStatus("env-1", "t3", "failed");
    await manager.tick();
    const view = viewOf("env-1");
    expect(view).toMatchObject({
      claude: "signed-in",
      codex: "limited",
      ready: false,
      ownerStep: false,
    });
    expect(view.blocker).toMatch(/Codex reached its provider's usage limit/);
    expect(view.blocker).toMatch(/Try again at 8:02 AM/);

    // Before 30 minutes nothing reruns; after them the check runs again.
    const launches = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(launches);
    clock += 31 * 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(launches + 1);
    expect(t3.launches.at(-1)?.providerInstanceId).toBe(FACTORY_CODEX);
    finishThread(`t${String(launches + 1)}`, "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ codex: "signed-in", ready: true });
  });

  it("checks again just after the usage limit resets when T3 says when", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    t3.snoozes.t3 = new Date(clock + 10 * 60_000).toISOString();
    finishThread("t3", "You've hit your usage limit. Try again at 12:10 PM.", "failed");
    events.upsertItems("env-1", "t3", [
      {
        itemId: "limit",
        position: 5,
        type: "error",
        status: "failed",
        text: "You've hit your usage limit. Try again at 12:10 PM.",
      },
    ]);
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("limited");
    expect(viewOf("env-1").blocker).toMatch(
      /Codex reached its provider's usage limit, so its check could not run\. Hephaestus checks again at 2026-11-25 12:11 UTC\./,
    );

    const launches = t3.launches.length;
    clock += 10 * 60_000 + 30_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(launches);
    clock += 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(launches + 1);
    expect(t3.launches.at(-1)?.providerInstanceId).toBe(FACTORY_CODEX);
  });

  it("checks again at once when the reset T3 reports has already passed", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    t3.snoozes.t3 = new Date(clock - 2 * 60_000).toISOString();
    events.upsertItems("env-1", "t3", [
      {
        itemId: "limit",
        position: 5,
        type: "error",
        status: "failed",
        text: "You've hit your usage limit.",
      },
    ]);
    events.setStatus("env-1", "t3", "failed");
    const launches = t3.launches.length;
    await manager.tick();

    expect(t3.launches).toHaveLength(launches + 1);
    expect(t3.launches.at(-1)?.providerInstanceId).toBe(FACTORY_CODEX);
  });

  it("still asks for a sign-in when the other provider's check hit a limit", async () => {
    // Review names Codex, so Claude alone cannot run it.
    const document = sampleConfig();
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    const named = store.createVersion({ document, author: "t", message: "named", parentId: 1 });
    saveSettingsOf(store, document);
    store.approve(named.id);
    await manager.deployVersion(named.id);
    finishThread("t1", deployed(named.id, SHA2));
    await manager.tick();
    // Claude reports its limit as a reply; Codex is really signed out.
    finishThread("t2", "You've hit your limit · resets 8pm (Africa/Cairo)");
    finishThread("t3", "Not logged in");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({
      claude: "limited",
      codex: "signed-out",
      blocker: "Sign in Codex.",
      ownerStep: true,
    });
  });

  it("does not recheck a limited instance while a deploy runs", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "You've hit your usage limit.");
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("limited");
    // A new version starts deploying; the recheck waits for it.
    const next = store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "next",
      parentId: 1,
    });
    store.approve(next.id);
    await manager.deployVersion(next.id);
    expect(viewOf("env-1").tasks.deploy?.status).toBe("running");
    // T3 runs the deploy, which hangs.
    events.setStatus("env-1", t3.launches.at(-1)?.threadId ?? "", "running");
    clock += 31 * 60_000;
    const launches = t3.launches.length;
    await manager.tick();
    expect(t3.launches.slice(launches).map((launch) => launch.providerInstanceId)).not.toContain(
      FACTORY_CODEX,
    );
  });

  it("refuses a draft version and pushes nothing", async () => {
    const draft = store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "d",
      parentId: 1,
    });
    await expect(manager.deployVersion(draft.id)).rejects.toThrow(/draft/);
    expect(repo.published).toEqual([]);
  });

  it("makes a worker ready once it runs the desired version and a test turn passes, and moves Review to Codex once Codex signs in", async () => {
    await manager.deployVersion(1);
    expect(viewOf("env-1").blocker).toBe("A deploy is running.");
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    expect(t3.launches.slice(1).map((launch) => launch.providerInstanceId)).toEqual([
      FACTORY_CLAUDE,
      FACTORY_CODEX,
    ]);
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "Not logged in");
    await manager.tick();
    // Claude alone runs both jobs, which are left on their defaults.
    expect(viewOf("env-1")).toMatchObject({
      claude: "signed-in",
      codex: "signed-out",
      jobs: { implement: "claude", review: "claude" },
      ready: true,
      blocker: undefined,
    });

    await manager.startCodexSignIn("env-1");
    // Signing in Codex keeps the worker on Claude until Codex's sign-in is done.
    expect(viewOf("env-1")).toMatchObject({
      jobs: { implement: "claude", review: "claude" },
      ready: true,
    });
    events.upsertItems("env-1", "t4", [
      {
        itemId: "cmd",
        position: 3,
        type: "command_execution",
        status: "completed",
        text: "$ sed ...\n   https://auth.openai.com/codex/device\n   2UY4-4HUKL",
      },
    ]);
    await manager.tick();
    expect(manager.latestTask("env-1", "codex-sign-in")?.detail).toMatchObject({
      url: "https://auth.openai.com/codex/device",
      code: "2UY4-4HUKL",
    });
    finishThread("t4", "```\nCODEX-SIGNED-IN\n```");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({
      jobs: { implement: "claude", review: "codex" },
      blocker: "Checking Codex's sign-in.",
    });
    finishThread("t5", "FACTORY-READY");
    await manager.tick();

    expect(manager.readyWorkers().map((worker) => worker.environmentId)).toEqual(["env-1"]);
    expect(viewOf("env-1").jobs).toEqual({ implement: "claude", review: "codex" });
  });

  it("fails a deploy whose reported commit is not the one published", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA2));
    await manager.tick();

    expect(String(manager.latestTask("env-1", "deploy")?.detail.reason)).toMatch(/not version 1/);
    expect(manager.worker("env-1")?.deployedVersion).toBeNull();
  });

  it("is not ready after a failed redeploy of the version it already runs", async () => {
    await makeReady();
    expect(viewOf("env-1").ready).toBe(true);

    await manager.deploy("env-1");
    finishThread("t4", "DEPLOY-FAILED tag p-v1 is x, expected y");
    await manager.tick();

    expect(viewOf("env-1")).toMatchObject({ ready: false });
    expect(viewOf("env-1").blocker).toMatch(/last deploy failed: tag p-v1/);
  });

  it("rolls a newer version out after the worker's running deploy ends", async () => {
    await makeReady();
    await manager.deploy("env-1");
    const running = t3.launches.length;
    const second = store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "two",
      parentId: 1,
    });
    store.approve(second.id);
    await manager.deployVersion(second.id);
    expect(t3.launches).toHaveLength(running);
    expect(manager.desired()?.version).toBe(2);

    finishThread(`t${String(running)}`, deployed(1, SHA));
    await manager.tick();
    // The new deploy waits for the test turn the finished deploy started on the same instance.
    await passTests();

    const deploys = t3.launches.filter((launch) => launch.job === "Hephaestus: deploy config");
    expect(deploys.at(-1)?.message).toContain(`bash deploy.sh 2 ${SHA2}`);
    expect(viewOf("env-1").blocker).toBe("A deploy is running.");
  });

  it("waits for a worker's factory threads to finish before deploying to it", async () => {
    await makeReady();
    events.recordThread({
      environmentId: "env-1",
      threadId: "work",
      title: "Implement",
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: "1",
      kind: "implement",
    });
    const second = store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "two",
      parentId: 1,
    });
    store.approve(second.id);
    const launches = t3.launches.length;

    await manager.deployVersion(second.id);
    expect(t3.launches).toHaveLength(launches);
    expect(viewOf("env-1").blocker).toMatch(/Waiting for running factory threads/);
    await expect(manager.deploy("env-1")).rejects.toThrow(/1 factory threads are running/);

    events.setStatus("env-1", "work", "completed");
    await manager.tick();
    expect(t3.launches.at(-1)?.message).toContain(`bash deploy.sh 2 ${SHA2}`);
  });

  it("retries a failed deploy after a pause", async () => {
    await manager.deployVersion(1);
    finishThread("t1", "DEPLOY-FAILED network");
    await manager.tick();
    expect(t3.launches).toHaveLength(1);

    clock += 31 * 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(2);
  });

  it("replays a lost launch with the same request id, and gives up after three tries", async () => {
    await manager.deployVersion(1);
    t3.hang = true;
    const task = await manager.startClaudeSignIn("env-1");
    expect(task).toMatchObject({ status: "running", threadId: null });
    clock += 3 * 60_000;
    t3.hang = false;
    await manager.tick();
    expect(t3.launches.at(-1)?.clientRequestId).toBe(task.clientRequestId);
    expect(manager.task(task.id)?.threadId).toBe(`t${String(t3.launches.length)}`);

    t3.hang = true;
    const other = await manager.startCodexSignIn("env-1");
    for (let i = 0; i < 3; i++) {
      clock += 3 * 60_000;
      await manager.tick();
    }
    expect(manager.task(other.id)).toMatchObject({ status: "failed" });
    expect(String(manager.task(other.id)?.detail.reason)).toMatch(/did not answer/);
  });

  it("counts a factory launch T3 has not answered as a running thread", () => {
    events.recordLaunch("x", {
      environmentId: "env-1",
      title: "Implement",
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: "1",
      kind: "implement",
    });
    expect(manager.runningFactoryThreads("env-1")).toBe(1);
  });

  it("does not accept a test turn that started before the latest sign-in", async () => {
    await makeReady();
    expect(viewOf("env-1").claude).toBe("signed-in");
    await manager.startClaudeSignIn("env-1");
    finishThread("t4", "TOKEN-SET length=108");
    await manager.tick();
    expect(viewOf("env-1").claude).toBe("checking");
    finishThread("t5", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1").claude).toBe("signed-in");
  });

  it("asks for the periodic redeploy, and blocks new threads until it ran", async () => {
    await makeReady();
    events.recordThread({
      environmentId: "env-1",
      threadId: "busy",
      title: "Implement",
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: "1",
      kind: "implement",
    });
    clock += 7 * 60 * 60_000;
    expect(viewOf("env-1").blocker).toMatch(/periodic redeploy/);
  });

  it("deploys again when a project with skills was cloned since the last deploy", async () => {
    await makeReady();
    expect(viewOf("env-1").ready).toBe(true);
    clock += 60_000;
    db.prepare(
      "INSERT INTO worker_projects (environment_id, repo, project_id, skills_cloned_at) VALUES ('env-1', 'octo/app', 'p', ?)",
    ).run(new Date(clock).toISOString());
    expect(viewOf("env-1").ready).toBe(false);
    expect(viewOf("env-1").blocker).toMatch(/cloned .* since its last deploy/);

    clock += 60_000;
    await manager.tick();
    const deploy = t3.launches.length;
    expect(t3.launches[deploy - 1]?.job).toBe("Hephaestus: deploy config");
    finishThread(`t${String(deploy)}`, deployed(1, SHA));
    await manager.tick();
    expect(viewOf("env-1").blocker ?? "").not.toMatch(/cloned/);
  });

  it("deploys again to repair a factory instance T3 reports broken", async () => {
    await makeReady();
    const broken =
      'CODEX_HOME points to "/tmp/gone/.hephaestus/codex", but that path does not exist.';
    const report = (codex: string[]): InstanceReport[] => [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: codex },
    ];
    reports = report([broken]);
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ ready: false, ownerStep: false });
    expect(viewOf("env-1").blocker).toMatch(/deploys again to repair/);

    await finishRepair();
    reports = report([]);
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1").ready).toBe(true);
  });

  it("leaves a factory instance problem that a deploy did not repair to the owner", async () => {
    await makeReady();
    const broken = "Codex App Server process exited with code 1";
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: [broken] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    await finishRepair();
    clock += 11 * 60_000;
    await manager.tick();
    const launched = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(launched);
    expect(viewOf("env-1")).toMatchObject({ blocker: `Codex: ${broken}`, ownerStep: true });
  });

  it("repairs an instance again when it breaks after a repair made it work", async () => {
    await makeReady();
    const codex = (constraints: string[]): InstanceReport[] => [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints },
    ];
    reports = codex(["Provider instance is disabled."]);
    clock += 11 * 60_000;
    await manager.tick();
    await finishRepair();
    reports = codex([]);
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1").ready).toBe(true);

    reports = codex(["Provider instance is disabled."]);
    clock += 11 * 60_000;
    await manager.tick();
    const launched = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(launched + 1);
    expect(t3.launches.at(-1)?.job).toBe("Hephaestus: deploy config");
  });

  it("does not repair again when T3 words or orders the same broken instance's problems differently", async () => {
    await makeReady();
    const codex = (constraints: string[]): InstanceReport[] => [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints },
    ];
    reports = codex(["first problem", "second problem"]);
    clock += 11 * 60_000;
    await manager.tick();
    await finishRepair();
    const launched = t3.launches.length;
    for (const order of [
      ["second problem", "first problem"],
      ["first problem", "second problem"],
    ]) {
      reports = codex(order);
      clock += 11 * 60_000;
      await manager.tick();
      await manager.tick();
    }
    expect(t3.launches).toHaveLength(launched);
  });

  it("repairs an instance whose missing home folder has login in its path", async () => {
    await makeReady();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      {
        providerInstanceId: FACTORY_CODEX,
        constraints: [
          'CODEX_HOME points to "/tmp/login-test/.hephaestus/codex", but that path does not exist.',
        ],
      },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1").codex).not.toBe("signed-out");
    await finishRepair();
  });

  it("drops a provider list answer that a deploy started meanwhile made stale", async () => {
    await makeReady();
    let answer: (reports: InstanceReport[]) => void = () => undefined;
    const probed = { asked: false };
    probe = () => {
      probed.asked = true;
      probe = undefined;
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    clock += 11 * 60_000;
    const tick = manager.tick();
    while (!probed.asked) await new Promise((resolve) => setImmediate(resolve));
    await manager.deploy("env-1");
    answer([
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: ["Provider instance is disabled."] },
    ]);
    await tick;

    expect(manager.worker("env-1")?.instances).toEqual({});
  });

  it("drops a provider list answer that a later check overtook", async () => {
    await makeReady();
    let answer: (reports: InstanceReport[]) => void = () => undefined;
    const probed = { asked: false };
    probe = () => {
      probed.asked = true;
      probe = undefined;
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    clock += 11 * 60_000;
    const slow = manager.tick();
    while (!probed.asked) await new Promise((resolve) => setImmediate(resolve));
    reports = [{ providerInstanceId: FACTORY_CLAUDE, constraints: [] }];
    await manager.tick();
    // A passed test turn clears the check time so the list is read again soon.
    db.prepare("UPDATE workers SET checked_at = NULL WHERE environment_id = 'env-1'").run();
    answer([
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ]);
    await slow;

    expect(viewOf("env-1").codex).toBe("missing");
  });

  it("does not count a signed-out instance as working when deciding to repair again", async () => {
    await makeReady();
    const codex = (constraints: string[]): InstanceReport[] => [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints },
    ];
    const broken = "Codex App Server process exited with code 1";
    reports = codex([broken]);
    clock += 11 * 60_000;
    await manager.tick();
    await finishRepair();
    reports = codex(["Provider is not authenticated."]);
    clock += 11 * 60_000;
    await manager.tick();
    reports = codex([broken]);
    clock += 11 * 60_000;
    await manager.tick();
    const launched = t3.launches.length;
    await manager.tick();

    expect(t3.launches).toHaveLength(launched);
  });

  it("times out a task whose thread never ends", async () => {
    const task = await manager.startCodexSignIn("env-1");
    clock += 31 * 60_000;
    await manager.tick();
    expect(manager.task(task.id)?.status).toBe("failed");
  });

  it("marks a task failed when T3 refuses the launch", async () => {
    await manager.deployVersion(1);
    t3.refuse = true;
    const task = await manager.startCodexSignIn("env-1");
    expect(task.status).toBe("failed");
    expect(String(task.detail.reason)).toMatch(/would not start/);
  });

  it("starts a Claude test turn after the token is stored, and reports a rejected token", async () => {
    await manager.deployVersion(1);
    await manager.startClaudeSignIn("env-1");
    finishThread("t2", "TOKEN-FAILED the pasted value is not a Claude setup token");
    await manager.tick();
    expect(manager.latestTask("env-1", "claude-sign-in")?.detail.reason).toBe(
      "the pasted value is not a Claude setup token",
    );

    await manager.startClaudeSignIn("env-1");
    finishThread("t3", "TOKEN-SET length=108");
    await manager.tick();
    expect(t3.launches.at(-1)?.providerInstanceId).toBe(FACTORY_CLAUDE);
  });

  it("keeps a task's script while it runs, replays it, and clears it once the task settles", async () => {
    const script = (id: number): string =>
      (db.prepare("SELECT message FROM worker_tasks WHERE id = ?").get(id) as { message: string })
        .message;
    await manager.deployVersion(1);
    const deploy = manager.latestTask("env-1", "deploy");
    if (deploy === undefined) throw new Error("no deploy");
    expect(script(deploy.id)).not.toBe("");
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    // Succeeded.
    expect(script(deploy.id)).toBe("");

    // Failed on the thread's reply.
    const rejected = await manager.startClaudeSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "TOKEN-FAILED nope");
    await manager.tick();
    expect(manager.task(rejected.id)?.status).toBe("failed");
    expect(script(rejected.id)).toBe("");

    // Refused by T3.
    t3.refuse = true;
    const refused = await manager.startCodexSignIn("env-1");
    expect(refused.status).toBe("failed");
    expect(script(refused.id)).toBe("");
    t3.refuse = false;

    // A lost launch is replayed with its script, which then stays until the task times out.
    t3.hang = true;
    const lost = await manager.startCodexSignIn("env-1");
    const sent = script(lost.id);
    expect(sent).not.toBe("");
    clock += 3 * 60_000;
    t3.hang = false;
    await manager.tick();
    expect(t3.launches.at(-1)?.message).toBe(sent);
    expect(script(lost.id)).toBe(sent);
    clock += 31 * 60_000;
    await manager.tick();
    expect(manager.task(lost.id)?.status).toBe("failed");
    expect(script(lost.id)).toBe("");
  });

  it("selects a task's script only in the read that launches it", async () => {
    const reads: string[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (/^\s*SELECT/i.test(sql) && /FROM worker_tasks/.test(sql)) reads.push(sql);
      return prepare(sql);
    });
    await makeReady();
    await manager.startUsageRead("env-1");
    manager.usageRead("env-1");
    manager.views();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((sql) => /SELECT \*/.test(sql))).toEqual([]);
    expect(new Set(reads.filter((sql) => /\bmessage\b/.test(sql)))).toEqual(
      new Set([
        "SELECT environment_id, kind, client_request_id, message, version FROM worker_tasks WHERE id = ?",
      ]),
    );
  });

  it("rechecks a limited instance without building worker views", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "You've hit your usage limit.");
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("limited");
    const view = vi.spyOn(manager, "view");
    clock += 31 * 60_000;
    const launches = t3.launches.length;
    await manager.tick();
    expect(view).not.toHaveBeenCalled();
    expect(t3.launches.slice(launches).map((launch) => launch.providerInstanceId)).toContain(
      FACTORY_CODEX,
    );
  });

  it("does not start a second task of the same kind while one runs", async () => {
    await manager.deployVersion(1);
    await manager.startClaudeSignIn("env-1");
    await manager.startClaudeSignIn("env-1");
    expect(t3.launches).toHaveLength(2);
  });

  it.each([
    ["Claude", "claude", "codex", "FACTORY-READY", "Not logged in"],
    ["Codex", "codex", "claude", "Not logged in", "FACTORY-READY"],
  ] as const)(
    "is ready on %s alone when both coding jobs use it",
    async (_name, provider, unused, claudeTest, codexTest) => {
      const document = sampleConfig();
      document.factory.models.claude = { ...document.factory.models[provider], provider };
      document.factory.models.codex = { ...document.factory.models[provider], provider };
      const only = store.createVersion({ document, author: "t", message: "one", parentId: 1 });
      store.approve(only.id);
      await manager.deployVersion(only.id);
      finishThread("t1", deployed(only.id, SHA2));
      await manager.tick();
      finishThread("t2", claudeTest);
      finishThread("t3", codexTest);
      await manager.tick();

      expect(viewOf("env-1")).toMatchObject({
        [provider]: "signed-in",
        [unused]: "signed-out",
        ready: true,
        blocker: undefined,
        ownerStep: false,
      });
      expect(manager.readyWorkers().map((view) => view.environmentId)).toEqual(["env-1"]);

      // T3 not offering the unused instance at all is no fault and starts no repair.
      reports = [
        {
          providerInstanceId: provider === "claude" ? FACTORY_CLAUDE : FACTORY_CODEX,
          constraints: [],
        },
      ];
      clock += 11 * 60_000;
      await manager.tick();
      const launched = t3.launches.length;
      await manager.tick();
      expect(viewOf("env-1")).toMatchObject({ [unused]: "missing", ready: true });
      expect(t3.launches).toHaveLength(launched);
    },
  );

  it.each([
    ["Claude", "claude", "codex", "FACTORY-READY", "Not logged in"],
    ["Codex", "codex", "claude", "Not logged in", "FACTORY-READY"],
  ] as const)(
    "is ready on %s alone with the coding jobs left on their defaults, and runs both jobs on it",
    async (_name, provider, unused, claudeTest, codexTest) => {
      await manager.deployVersion(1);
      finishThread("t1", deployed(1, SHA));
      await manager.tick();
      finishThread("t2", claudeTest);
      finishThread("t3", codexTest);
      await manager.tick();

      expect(viewOf("env-1")).toMatchObject({
        [provider]: "signed-in",
        [unused]: "signed-out",
        jobs: { implement: provider, review: provider },
        ready: true,
        blocker: undefined,
        ownerStep: false,
      });
      expect(manager.readyWorkers().map((view) => view.environmentId)).toEqual(["env-1"]);

      // The unused instance going missing is no fault and starts no repair.
      reports = [
        {
          providerInstanceId: provider === "claude" ? FACTORY_CLAUDE : FACTORY_CODEX,
          constraints: [],
        },
      ];
      clock += 11 * 60_000;
      await manager.tick();
      const launched = t3.launches.length;
      await manager.tick();
      expect(viewOf("env-1")).toMatchObject({ [unused]: "missing", ready: true });
      expect(t3.launches).toHaveLength(launched);
    },
  );

  it("is not ready with no provider signed in, and says one is needed", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "Not logged in");
    finishThread("t3", "Not logged in");
    await manager.tick();

    expect(viewOf("env-1")).toMatchObject({
      claude: "signed-out",
      codex: "signed-out",
      ready: false,
      blocker: "Sign in Claude or Codex. The factory needs at least one provider.",
      ownerStep: true,
    });
  });

  it("still needs both providers signed in while the jobs name both", async () => {
    const document = sampleConfig();
    document.factory.models.claude = { ...document.factory.models.claude, provider: "claude" };
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    const named = store.createVersion({ document, author: "t", message: "both", parentId: 1 });
    saveSettingsOf(store, document);
    store.approve(named.id);
    await manager.deployVersion(named.id);
    finishThread("t1", deployed(named.id, SHA2));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "Not logged in");
    await manager.tick();

    expect(viewOf("env-1")).toMatchObject({
      claude: "signed-in",
      codex: "signed-out",
      jobs: { implement: "claude", review: "codex" },
      ready: false,
      blocker: "Sign in Codex.",
    });
  });

  it("asks only for Codex when Review names it and nothing is signed in", async () => {
    const document = sampleConfig();
    document.factory.models.codex = { ...document.factory.models.codex, provider: "codex" };
    const named = store.createVersion({ document, author: "t", message: "named", parentId: 1 });
    saveSettingsOf(store, document);
    store.approve(named.id);
    await manager.deployVersion(named.id);
    finishThread("t1", deployed(named.id, SHA2));
    await manager.tick();
    finishThread("t2", "Not logged in");
    finishThread("t3", "Not logged in");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ ready: false, blocker: "Sign in Codex." });

    // Codex alone makes the worker ready: Implement, left on its default, follows it.
    await manager.startCodexSignIn("env-1");
    finishThread("t4", "CODEX-SIGNED-IN");
    await manager.tick();
    finishThread("t5", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({
      jobs: { implement: "codex", review: "codex" },
      ready: true,
    });
  });

  it("keeps Review on Codex after Codex loses its sign-in, and the Models page shows it there", async () => {
    await makeReady();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: ["Provider is not authenticated."] },
    ];
    clock += 11 * 60_000;
    await manager.tick();

    const view = viewOf("env-1");
    expect(view).toMatchObject({
      claude: "signed-in",
      codex: "signed-out",
      runnable: ["claude", "codex"],
      jobs: { implement: "claude", review: "codex" },
      ready: false,
    });
    // The Models page reads the same providers, so Review shows Codex, which stays selectable.
    const unavailable = unavailableProviders([view]);
    expect(unavailable).toEqual([]);
    const html = codingModelsFields(sampleConfig(), undefined, unavailable);
    const review = /<select[^>]*aria-label="Review provider"[^>]*>(.*?)<\/select>/s.exec(html)?.[1];
    expect(review).toContain('<option value="codex" selected>Codex</option>');
  });

  it("keeps the default jobs on a worker with both providers signed in", async () => {
    await makeReady();
    expect(viewOf("env-1")).toMatchObject({
      jobs: { implement: "claude", review: "codex" },
      ready: true,
    });
  });

  it("is not ready when T3 reports a factory instance missing, disabled, or signed out", async () => {
    await makeReady();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: ["Provider instance is disabled."] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-in", codex: "disabled" });
    expect(viewOf("env-1").blocker).toBe(
      "Codex is disabled on this worker. Hephaestus deploys again to repair it.",
    );
    await finishRepair();

    reports = [];
    clock += 11 * 60_000;
    const launches = t3.launches.length;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "missing", codex: "missing" });
    // With both instances gone, the repair deploy has nothing to run on and fails instead.
    await manager.tick();
    expect(t3.launches).toHaveLength(launches);
    expect(viewOf("env-1").tasks.deploy?.status).toBe("failed");

    // A T3 that stops offering the list keeps the last finding.
    reports = undefined;
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("missing");

    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: ["Provider is not authenticated."] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({
      claude: "signed-out",
      codex: "signed-in",
      ready: false,
    });
  });

  it("does not accept a test that started before the new token was stored", async () => {
    await makeReady();
    await manager.startClaudeSignIn("env-1");
    clock += 1000;
    // A manual check starts while the sign-in waits for the token.
    db.prepare("UPDATE worker_tasks SET status = 'succeeded' WHERE kind = 'test-claude'").run();
    await manager.startTests("env-1");
    clock += 1000;
    finishThread("t4", "TOKEN-SET length=108");
    finishThread("t5", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1").claude).not.toBe("signed-in");
  });

  it("orders a test against a sign-in that finished in the same millisecond", async () => {
    await makeReady();
    await manager.startClaudeSignIn("env-1");
    db.prepare("UPDATE worker_tasks SET status = 'succeeded' WHERE kind = 'test-claude'").run();
    await manager.startTests("env-1");
    // The token is stored after the manual test began, at the same clock reading.
    finishThread("t4", "TOKEN-SET length=108");
    finishThread("t5", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1").claude).toBe("checking");
    const fresh = t3.launches.at(-1);
    expect(fresh?.providerInstanceId).toBe(FACTORY_CLAUDE);
    finishThread(`t${String(t3.launches.length)}`, "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1").claude).toBe("signed-in");
  });

  it("starts no deploy while T3 lists a deploy thread still running there", async () => {
    active = ["lost-reply-thread"];
    await manager.deployVersion(1);
    expect(t3.launches).toHaveLength(0);
    await expect(manager.deploy("env-1")).rejects.toThrow(/still running/);
    active = [];
    await manager.tick();
    expect(t3.launches).toHaveLength(1);
  });

  it("deploys the current version again from its saved target without publishing", async () => {
    await manager.deployVersion(1);
    finishThread("t1", "DEPLOY-FAILED network");
    await manager.tick();
    await manager.deployVersion(1);
    expect(repo.published).toEqual([1]);
    expect(t3.launches.at(-1)?.message).toContain(`bash deploy.sh 1 ${SHA}`);
  });

  it("holds new deploys while an earlier deploy thread still runs on T3", async () => {
    await manager.deployVersion(1);
    clock += 31 * 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "deploy")?.status).toBe("failed");
    expect(viewOf("env-1").blocker).toMatch(/earlier deploy thread is still running/);
    clock += 31 * 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(1);
    await expect(manager.deploy("env-1")).rejects.toThrow(/still running/);

    events.setStatus("env-1", "t1", "completed");
    await manager.tick();
    expect(t3.launches).toHaveLength(2);
  });

  it("accepts a cleanup only when the thread completed and reported removal", async () => {
    await makeReady();
    const task = await manager.startCleanup("env-1");
    await manager.finish(task, "failed", "CLEANED instances=none hephaestus=removed");
    expect(manager.task(task.id)?.status).toBe("failed");

    const again = await manager.startCleanup("env-1");
    await manager.finish(again, "completed", "CLEANUP-FAILED ~/.hephaestus could not be removed");
    expect(manager.task(again.id)?.detail.reason).toBe("~/.hephaestus could not be removed");

    const third = await manager.startCleanup("env-1");
    await manager.finish(
      third,
      "completed",
      "CLEANED instances=hephaestus-claude hephaestus=removed",
    );
    expect(manager.task(third.id)?.status).toBe("succeeded");
  });

  it("says whether the worker's next step is the owner's", async () => {
    expect(viewOf("env-2").ownerStep).toBe(false);
    expect(viewOf("env-1").ownerStep).toBe(true);
    await manager.deployVersion(1);
    expect(viewOf("env-1")).toMatchObject({ blocker: "A deploy is running.", ownerStep: false });
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    // Hephaestus's own check of the sign-in is its step, not the owner's.
    expect(viewOf("env-1")).toMatchObject({
      claude: "checking",
      blocker: "Checking Claude's sign-in.",
      ownerStep: false,
    });
    finishThread("t2", "Not logged in");
    finishThread("t3", "Not logged in");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({
      blocker: "Sign in Claude or Codex. The factory needs at least one provider.",
      ownerStep: true,
    });
    // A sign-in the owner started stays the owner's step while it runs.
    await manager.startClaudeSignIn("env-1");
    expect(viewOf("env-1")).toMatchObject({
      claude: "checking",
      blocker: "Sign in Claude.",
      ownerStep: true,
    });
  });

  it("names the next step for a worker that has not been set up", () => {
    expect(viewOf("env-2").blocker).toBe("Not marked as a worker.");
    expect(viewOf("env-1").blocker).toBe("No config version is deployed yet.");
  });
});

describe("WorkerManager setup threads", () => {
  const FACTORY = [FACTORY_CLAUDE, FACTORY_CODEX];
  const setupLaunches = (from: number): Run[] =>
    t3.launches.slice(from).filter((launch) => !launch.job.startsWith("Hephaestus: check "));

  /** Deploys version 1 to env-1 and finishes the test turns with the given replies. */
  async function deployWith(claude: string, codex: string): Promise<void> {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", claude);
    finishThread("t3", codex);
    await manager.tick();
  }

  it("starts every setup thread on a factory instance once the worker has one signed in", async () => {
    await makeReady();
    const from = t3.launches.length;

    await manager.deploy("env-1");
    finishThread(`t${String(t3.launches.length)}`, deployed(1, SHA));
    await manager.tick();
    await manager.startClaudeSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "TOKEN-SET");
    await manager.startCodexSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "CODEX-SIGNED-IN");
    await manager.tick();
    await passTests();
    await manager.startUsageRead("env-1");
    await manager.startCleanup("env-1");

    const setup = setupLaunches(from);
    expect(new Set(setup.map((launch) => launch.job))).toEqual(
      new Set([
        "Hephaestus: deploy config",
        "Hephaestus: sign in Claude",
        "Hephaestus: sign in Codex",
        "Hephaestus: read usage",
        "Hephaestus: remove factory setup",
      ]),
    );
    for (const launch of setup) expect(FACTORY).toContain(launch.providerInstanceId);
    // A sign-in runs on the other provider, which it does not sign out, and so does a cleanup.
    expect(setup.find((launch) => launch.job === "Hephaestus: sign in Claude")).toMatchObject({
      providerInstanceId: FACTORY_CODEX,
    });
    expect(setup.find((launch) => launch.job === "Hephaestus: sign in Codex")).toMatchObject({
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(setup.find((launch) => launch.job === "Hephaestus: remove factory setup")).toMatchObject(
      { providerInstanceId: FACTORY_CLAUDE },
    );
  });

  it("reads both providers' usage on the factory Claude when the owner's own Claude is signed out", async () => {
    reports = [
      { providerInstanceId: "claudeAgent", constraints: ["Claude Code is not authenticated."] },
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ];
    await makeReady();
    const from = t3.launches.length;
    await manager.startUsageRead("env-1");

    const read = t3.launches.at(-1);
    expect(t3.launches).toHaveLength(from + 1);
    expect(read).toMatchObject({
      job: "Hephaestus: read usage",
      providerInstanceId: FACTORY_CLAUDE,
      model: "claude-sonnet-5-5",
    });
    const window = { utilization: 30, resets_at: "2026-11-25T15:00:00Z" };
    finishThread(
      `t${String(from + 1)}`,
      [
        `USAGE claude-usage ${JSON.stringify({ five_hour: window })}`,
        `USAGE codex ${JSON.stringify({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1795705200 } } })}`,
      ].join("\n"),
    );
    await manager.tick();
    const usage = manager.usageRead("env-1");
    expect(usage?.claude).toMatchObject({ windows: [{ kind: "five-hour", usedPercent: 30 }] });
    expect(usage?.codex).toMatchObject({ windows: [{ kind: "five-hour", usedPercent: 20 }] });
  });

  it("runs setup threads on the one factory provider a worker has signed in, on that provider's model", async () => {
    await deployWith("Not logged in", "FACTORY-READY");
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-out", codex: "signed-in" });
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");
    await manager.startClaudeSignIn("env-1");
    await manager.startCleanup("env-1");

    const setup = setupLaunches(from);
    expect(setup).toHaveLength(3);
    for (const launch of setup) {
      expect(launch).toMatchObject({ providerInstanceId: FACTORY_CODEX, model: "gpt-6.2-sol" });
    }
  });

  it("runs setup threads on the Claude-only worker's factory Claude, the Housekeeping model included", async () => {
    const document = sampleConfig();
    document.factory.setup = {
      instanceId: "claudeAgent",
      model: "claude-haiku-5-5",
      effort: "low",
    };
    const second = store.createVersion({ document, author: "t", message: "hk", parentId: 1 });
    saveSettingsOf(store, document);
    store.approve(second.id);
    await manager.deployVersion(second.id);
    finishThread("t1", deployed(second.id, SHA2));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "Not logged in");
    await manager.tick();
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");
    await manager.startCodexSignIn("env-1");

    const setup = setupLaunches(from);
    expect(setup).toHaveLength(2);
    for (const launch of setup) {
      expect(launch).toMatchObject({
        providerInstanceId: FACTORY_CLAUDE,
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "low" }],
      });
    }
  });

  it("passes over a signed-in instance T3 reports broken after its test turn passed", async () => {
    await makeReady();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: ["Provider executable not found."] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(manager.worker("env-1")?.instances.claude?.problem).toBe(
      "Provider executable not found.",
    );

    await manager.startCodexSignIn("env-1");

    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: sign in Codex",
      providerInstanceId: FACTORY_CODEX,
    });
  });

  /** A Claude-only worker deployed again, whose Claude test turn after that deploy failed with no reply. */
  async function claudeTestFailed(): Promise<void> {
    await deployWith("FACTORY-READY", "Not logged in");
    await manager.deploy("env-1");
    const deploy = t3.launches.length;
    finishThread(`t${String(deploy)}`, deployed(1, SHA));
    await manager.tick();
    finishThread(`t${String(deploy + 1)}`, "", "failed");
    finishThread(`t${String(deploy + 2)}`, "Not logged in");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-out", codex: "signed-out" });
  }

  it("runs no setup thread on an instance whose last test turn failed, a sign-in of it included", async () => {
    await claudeTestFailed();
    const launches = t3.launches.length;

    const signIn = await manager.startClaudeSignIn("env-1");
    const deploy = await manager.deploy("env-1");

    expect(t3.launches).toHaveLength(launches);
    for (const task of [signIn, deploy]) {
      expect(manager.task(task.id)?.status).toBe("failed");
    }
  });

  it("runs every setup thread on an instance whose test failed once T3 reports it working since", async () => {
    await claudeTestFailed();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    const from = t3.launches.length;

    await manager.deploy("env-1");
    finishThread(`t${String(t3.launches.length)}`, "DEPLOY-FAILED boom");
    await manager.tick();
    await manager.startClaudeSignIn("env-1");

    expect(setupLaunches(from).map((launch) => [launch.job, launch.providerInstanceId])).toEqual([
      ["Hephaestus: deploy config", FACTORY_CLAUDE],
      ["Hephaestus: sign in Claude", FACTORY_CLAUDE],
    ]);
  });

  it("puts a provider on its usage limit after one signed in, even when Housekeeping names it", async () => {
    await makeReady();
    await manager.deploy("env-1");
    const deploy = t3.launches.length;
    finishThread(`t${String(deploy)}`, deployed(1, SHA));
    await manager.tick();
    finishThread(`t${String(deploy + 1)}`, "You've hit your usage limit.");
    finishThread(`t${String(deploy + 2)}`, "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "limited", codex: "signed-in" });

    await manager.startUsageRead("env-1");

    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      providerInstanceId: FACTORY_CODEX,
    });
  });

  it("breaks a tie for Housekeeping's provider, except that a cleanup runs on Claude", async () => {
    const document = sampleConfig();
    document.factory.setup = { instanceId: "codex", model: "gpt-6.2-sol" };
    const second = store.createVersion({ document, author: "t", message: "hk", parentId: 1 });
    saveSettingsOf(store, document);
    store.approve(second.id);
    await manager.deployVersion(second.id);
    finishThread("t1", deployed(second.id, SHA2));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-in", codex: "signed-in" });
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");
    await manager.startCleanup("env-1");

    expect(setupLaunches(from).map((launch) => [launch.job, launch.providerInstanceId])).toEqual([
      ["Hephaestus: read usage", FACTORY_CODEX],
      ["Hephaestus: remove factory setup", FACTORY_CLAUDE],
    ]);
  });

  it("puts an instance whose test failed, even one T3 reports working since, after one with no known fault", async () => {
    await makeReady();
    await manager.deploy("env-1");
    const deploy = t3.launches.length;
    finishThread(`t${String(deploy)}`, deployed(1, SHA));
    await manager.tick();
    // Claude's check fails; Codex's is still under way.
    finishThread(`t${String(deploy + 1)}`, "", "failed");
    await manager.tick();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: [] },
      { providerInstanceId: FACTORY_CODEX, constraints: [] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-out", codex: "checking" });
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");

    // The read waits for Codex's setup thread to end its check, though Claude's thread is free.
    expect(setupLaunches(from)).toEqual([]);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });
    finishThread(`t${String(deploy + 2)}`, "FACTORY-READY");
    await manager.tick();
    expect(setupLaunches(from).map((launch) => launch.providerInstanceId)).toEqual([FACTORY_CODEX]);
  });

  it("uses the Housekeeping instance only for a worker's first deploy and first sign-in", async () => {
    await manager.deployVersion(1);
    expect(t3.launches[0]).toMatchObject({
      job: "Hephaestus: deploy config",
      providerInstanceId: "claudeAgent",
    });
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "Not logged in");
    finishThread("t3", "Not logged in");
    await manager.tick();
    await manager.startClaudeSignIn("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: sign in Claude",
      providerInstanceId: "claudeAgent",
    });
    finishThread(`t${String(t3.launches.length)}`, "TOKEN-FAILED no token was given");
    await manager.tick();
    // Nothing else falls back: with no factory instance signed in, the thread fails at once.
    const launches = t3.launches.length;
    await manager.startUsageRead("env-1");
    const deploy = await manager.deploy("env-1");
    expect(t3.launches).toHaveLength(launches);
    for (const task of [viewOf("env-1").tasks.usage, deploy]) {
      expect(manager.task(task?.id ?? 0)).toMatchObject({ status: "failed" });
      expect(String(manager.task(task?.id ?? 0)?.detail.reason)).toMatch(
        /neither Factory Claude nor Factory Codex on this worker is signed in to run it, and Hephaestus runs your own T3 instance only for a worker's first deploy and first sign-in/,
      );
    }
    expect(viewOf("env-1").blocker).toMatch(/^The last deploy failed: neither Factory Claude/);
  });

  it("never falls back to the owner's instance once a factory provider was signed in, even after both lose it", async () => {
    await makeReady();
    reports = [
      { providerInstanceId: FACTORY_CLAUDE, constraints: ["Provider is not authenticated."] },
      { providerInstanceId: FACTORY_CODEX, constraints: ["Provider is not authenticated."] },
    ];
    clock += 11 * 60_000;
    await manager.tick();
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-out", codex: "signed-out" });
    const launches = t3.launches.length;

    const signIn = await manager.startClaudeSignIn("env-1");

    expect(t3.launches).toHaveLength(launches);
    expect(manager.task(signIn.id)?.status).toBe("failed");
  });

  it("starts no setup thread on the owner's instance while the factory instances exist", async () => {
    await makeReady();
    const from = t3.launches.length;
    await manager.deploy("env-1");
    await manager.startClaudeSignIn("env-1");
    await manager.startCodexSignIn("env-1");
    await manager.startUsageRead("env-1");
    await manager.startCleanup("env-1");

    expect(t3.launches.length).toBeGreaterThan(from);
    for (const launch of t3.launches.slice(from)) {
      expect([FACTORY_CLAUDE, FACTORY_CODEX]).toContain(launch.providerInstanceId);
    }
  });
});

describe("WorkerManager usage reads", () => {
  const usageLine = (percent: number): string =>
    `USAGE claude-usage ${JSON.stringify({ five_hour: { utilization: percent, resets_at: "2026-11-25T15:00:00Z" } })}`;

  it("reads a signed-in worker's usage on the worker, and again once the read is due", async () => {
    // Not deployed: nothing to read yet.
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(0);

    await makeReady();
    const before = t3.launches.length;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(before + 1);
    const read = t3.launches.at(-1);
    expect(read).toMatchObject({
      job: "Hephaestus: read usage",
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(read?.message).toContain("bash read-usage.sh '");
    expect(events.thread("env-1", read?.threadId ?? "")?.kind).toBe("setup");

    // A read under way is not started twice, and the disabled worker is never read.
    await manager.startUsageRead("env-1");
    await manager.startUsageRead("env-2");
    expect(t3.launches).toHaveLength(before + 1);

    finishThread(
      `t${String(before + 1)}`,
      `\`\`\`\n${usageLine(61)}\nUSAGE-FAILED codex Codex is not signed in on this worker\n\`\`\``,
    );
    await manager.tick();
    expect(manager.usageRead("env-1")).toEqual({
      claude: {
        at: "2026-11-25T12:00:00.000Z",
        windows: [
          {
            kind: "five-hour",
            name: "5-hour",
            usedPercent: 61,
            resetsAt: "2026-11-25T15:00:00.000Z",
          },
        ],
      },
      codex: { at: "2026-11-25T12:00:00.000Z", error: "Codex is not signed in on this worker" },
    });

    // Fresh: no new read until it is 30 minutes old.
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(before + 1);
    clock += 30 * 60_000;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(before + 2);
  });

  it("reads again right after a sign-in finishes, since the last read predates it", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    const readThread = `t${String(t3.launches.length)}`;
    finishThread(readThread, "USAGE-FAILED claude Claude is not signed in on this worker");
    await manager.tick();

    await manager.startCodexSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "CODEX-SIGNED-IN");
    await manager.tick();
    const launches = t3.launches.length;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(launches + 1);
    expect(t3.launches.at(-1)?.job).toBe("Hephaestus: read usage");
  });

  it("names the failed read as the reason both providers' usage is unknown", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    finishThread(`t${String(t3.launches.length)}`, "", "failed");
    await manager.tick();
    const failed = {
      at: "2026-11-25T12:00:00.000Z",
      error: "the usage read on the worker failed: the thread ended failed",
    };
    expect(manager.usageRead("env-1")).toEqual({ claude: failed, codex: failed });
  });
});

describe("WorkerManager worktree cleanup", () => {
  const TITLE = "Hephaestus: remove finished worktrees";
  const HEAD = "d".repeat(40);
  let tasks: TaskStore;

  beforeEach(() => {
    tasks = new TaskStore(db, () => new Date(clock));
  });

  /** A task that ran on env-1 in `stage`, with one implement thread, settled or not. */
  function task(stage: Stage, settled = true): number {
    const { id } = tasks.create({ repo: "octo/app", issueNumber: null, title: "a finished task" });
    db.prepare("UPDATE tasks SET stage = ? WHERE id = ?").run(stage, id);
    tasks.update(id, {
      workerEnv: "env-1",
      branch: `factory/x-task-${String(id)}`,
      headSha: HEAD,
    });
    const threadId = `impl-${String(id)}`;
    events.recordThread({
      environmentId: "env-1",
      threadId,
      title: `Task ${String(id)}`,
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: String(id),
      kind: "implement",
    });
    events.setStatus("env-1", threadId, "completed");
    if (settled) events.markSettled("env-1", threadId, 0);
    return id;
  }

  const cleanups = (): LaunchOptions[] => t3.launches.filter((launch) => launch.job === TITLE);
  const arg = (id: number): string =>
    `'/home/w/.hephaestus/projects/octo__app' 'x-task-${String(id)}' '${HEAD}'`;
  const lastThread = (): string => `t${String(t3.launches.length)}`;

  it("removes the worktrees of done and abandoned tasks whose threads are settled, and only theirs", async () => {
    await makeReady();
    const done = task("Done");
    const abandoned = task("Abandoned");
    const escalated = task("Escalated");
    const parked = task("Parked");
    const unsettled = task("Done", false);

    await manager.tick();

    expect(cleanups()).toHaveLength(1);
    expect(cleanups()[0]?.providerInstanceId).toBe(FACTORY_CLAUDE);
    const message = cleanups()[0]?.message ?? "";
    expect(message).toContain(`bash remove-worktrees.sh ${arg(done)} ${arg(abandoned)}\``);
    for (const id of [escalated, parked, unsettled]) {
      expect(message).not.toContain(`x-task-${String(id)}'`);
    }
    expect(events.thread("env-1", t3.launches.at(-1)?.threadId ?? "")?.kind).toBe("setup");

    finishThread(
      lastThread(),
      `WORKTREE-REMOVED x-task-${String(done)}\nWORKTREE-REMOVED x-task-${String(abandoned)}\nWORKTREES-DONE`,
    );
    await manager.tick();
    expect(viewOf("env-1").tasks.worktrees?.status).toBe("succeeded");

    // Removed worktrees are not removed again; the escalated task keeps its worktree for a restart.
    clock += 24 * 60 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(1);
  });

  it("keeps a worktree with work not pushed, warns the owner, and does not try it again", async () => {
    await makeReady();
    const id = task("Done");
    await manager.tick();
    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      finishThread(
        lastThread(),
        `WORKTREE-KEPT x-task-${String(id)} uncommitted changes in /w/x\nWORKTREES-DONE`,
      );
      await manager.tick();
    } finally {
      console.warn = warn;
    }

    expect(tasks.notifications().map((note) => note.text)).toEqual([
      `Kept the worktree of task ${String(id)} on worker-1: uncommitted changes in /w/x. Remove it by hand once nothing in it is needed.`,
    ]);
    expect(warnings.flat().join(" ")).toContain("uncommitted changes in /w/x");
    clock += 24 * 60 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(1);
  });

  it("waits for a launch the task still has pending before it removes the task's worktrees", async () => {
    await makeReady();
    const id = task("Done");
    events.recordLaunch(`hephaestus-implement-${String(id)}-1`, {
      environmentId: "env-1",
      title: `Task ${String(id)}`,
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: String(id),
      kind: "implement",
    });

    await manager.tick();
    expect(cleanups()).toHaveLength(0);

    events.finishLaunch(`hephaestus-implement-${String(id)}-1`, { error: "refused" });
    await manager.tick();
    expect(cleanups()).toHaveLength(1);
    expect(cleanups()[0]?.message).toContain(arg(id));
  });

  it("keeps a worktree git failed on five times in a row, and warns the owner", async () => {
    await makeReady();
    const id = task("Done");
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await manager.tick();
        expect(cleanups()).toHaveLength(attempt);
        finishThread(
          lastThread(),
          `WORKTREE-RETRY x-task-${String(id)} git could not remove /w/x: locked\nWORKTREES-DONE`,
        );
        await manager.tick();
        expect(tasks.notifications()).toHaveLength(attempt === 5 ? 1 : 0);
        clock += 30 * 60_000;
      }
    } finally {
      console.warn = warn;
    }

    expect(tasks.notifications()[0]?.text).toBe(
      `Kept the worktree of task ${String(id)} on worker-1: git failed 5 times, last with: git could not remove /w/x: locked. Remove it by hand once nothing in it is needed.`,
    );
    clock += 24 * 60 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(5);
  });

  it("puts tasks that git failed on behind the tasks not tried yet", async () => {
    await makeReady();
    const ids = Array.from({ length: 21 }, () => task("Done"));
    await manager.tick();
    expect(cleanups()[0]?.message).not.toContain(arg(ids[20] ?? 0));
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      finishThread(
        lastThread(),
        `${ids
          .slice(0, 20)
          .map((id) => `WORKTREE-RETRY x-task-${String(id)} git could not remove /w/x: locked`)
          .join("\n")}\nWORKTREES-DONE`,
      );
      await manager.tick();
    } finally {
      console.warn = warn;
    }

    clock += 30 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(2);
    const next = cleanups()[1]?.message ?? "";
    expect(next).toContain(`bash remove-worktrees.sh ${arg(ids[20] ?? 0)} ${arg(ids[0] ?? 0)}`);
    expect(next).not.toContain(arg(ids[19] ?? 0));
  });

  it("tries a worktree again later, without a warning to the owner, when git failed on it", async () => {
    await makeReady();
    const id = task("Done");
    await manager.tick();
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      finishThread(
        lastThread(),
        `WORKTREE-RETRY x-task-${String(id)} git could not remove /w/x: locked\nWORKTREES-DONE`,
      );
      await manager.tick();
    } finally {
      console.warn = warn;
    }

    expect(tasks.notifications()).toEqual([]);
    clock += 30 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(2);
    expect(cleanups()[1]?.message).toContain(arg(id));
  });

  it("tries again later, without an error, when the worker cannot be reached or the cleanup fails", async () => {
    await makeReady();
    const id = task("Done");
    t3.hangSend = true;
    await expect(manager.tick()).resolves.toBeUndefined();
    // The lost turn is replayed, and once T3 gives up on it the cleanup waits for its next turn.
    for (let i = 0; i < 3; i += 1) {
      clock += 3 * 60_000;
      await manager.tick();
    }
    t3.hangSend = false;
    expect(viewOf("env-1").tasks.worktrees?.status).toBe("failed");
    expect(cleanups()).toHaveLength(0);

    clock += 30 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(1);
    finishThread(lastThread(), "", "failed");
    await manager.tick();
    await manager.tick();
    expect(cleanups()).toHaveLength(1);

    clock += 30 * 60_000;
    await manager.tick();
    expect(cleanups()).toHaveLength(2);
    expect(cleanups()[1]?.message).toContain(arg(id));
  });
});

describe("WorkerManager machine facts and labels", () => {
  const linuxFacts = (docker: string | null): string =>
    `FACTS ${JSON.stringify({
      system: "Linux",
      release: "6.8.0",
      machine: "x86_64",
      linux: 'NAME="Ubuntu"\nVERSION_ID="24.04"\n',
      tools: {
        xcode: null,
        msvc: null,
        docker,
        node: "v22.11.0",
        python: "Python 3.12.3",
        git: null,
      },
    })}`;

  it("has no facts before the worker reports any, and a deploy without them still makes it ready", async () => {
    await makeReady();
    expect(viewOf("env-1")).toMatchObject({ facts: null, ownerLabels: [], ready: true });
  });

  it("stores the facts each deploy reports, and keeps the last ones when a deploy reports none", async () => {
    await manager.deployVersion(1);
    finishThread(
      "t1",
      `\`\`\`\n${linuxFacts("Docker version 27.3.1, build ce12230")}\n${deployed(1, SHA)}\n\`\`\``,
    );
    await manager.tick();
    expect(manager.worker("env-1")?.facts).toMatchObject({
      at: "2026-11-25T12:00:00.000Z",
      os: { name: "Ubuntu", version: "24.04" },
      arch: "x86_64",
      tools: { docker: { present: true, version: "27.3.1" }, git: { present: false } },
    });
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "FACTORY-READY");
    await manager.tick();
    expect(viewOf("env-1").ready).toBe(true);

    clock += 60_000;
    await manager.deploy("env-1");
    finishThread("t4", `${linuxFacts(null)}\n${deployed(1, SHA)}`);
    await manager.tick();
    expect(manager.worker("env-1")?.facts).toMatchObject({
      at: "2026-11-25T12:01:00.000Z",
      tools: { docker: { present: false } },
    });

    clock += 60_000;
    finishThread("t5", "FACTORY-READY");
    finishThread("t6", "FACTORY-READY");
    await manager.tick();
    await manager.deploy("env-1");
    finishThread("t7", `FACTS {broken\n${deployed(1, SHA)}`);
    await manager.tick();
    expect(manager.latestTask("env-1", "deploy")?.status).toBe("succeeded");
    expect(manager.worker("env-1")?.facts?.at).toBe("2026-11-25T12:01:00.000Z");
  });

  it("stores the facts a usage read reports", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    const read = `t${String(t3.launches.length)}`;
    finishThread(read, `${linuxFacts(null)}\nUSAGE-FAILED claude x\nUSAGE-FAILED codex y`);
    await manager.tick();
    expect(manager.worker("env-1")?.facts?.os).toEqual({ name: "Ubuntu", version: "24.04" });
  });

  it("adds and removes the owner's labels, which a deploy keeps", async () => {
    manager.addLabel("env-1", " gpu ");
    manager.addLabel("env-1", "GPU");
    manager.addLabel("env-1", "big disk");
    expect(manager.worker("env-1")?.ownerLabels).toEqual(["gpu", "big disk"]);
    manager.removeLabel("env-1", "GPU");
    expect(manager.worker("env-1")?.ownerLabels).toEqual(["big disk"]);
    manager.addLabel("env-1", "gpu");

    await makeReady();
    manager.setEnabled("env-1", "worker-1", true);
    expect(manager.worker("env-1")?.ownerLabels).toEqual(["big disk", "gpu"]);
  });

  it("refuses a label for a machine that is not a worker", () => {
    expect(() => {
      manager.addLabel("env-9", "gpu");
    }).toThrow("Use the machine as a worker first.");
  });
});

describe("WorkerManager setup thread reuse", () => {
  const usageReply = (percent: number): string =>
    `\`\`\`\nUSAGE claude-usage ${JSON.stringify({ five_hour: { utilization: percent, resets_at: "2026-11-25T15:00:00Z" } })}\n\`\`\``;
  const lastRun = (): string => `t${String(t3.launches.length)}`;
  /** Settles the ended threads the manager does not hold, as the pipeline's settle pass does. */
  const settleIdle = async (): Promise<void> => {
    const threads = new FactoryThreads(t3 as unknown as T3Adapter, events);
    for (;;) {
      const held = manager.heldThreads();
      const next = events.unsettledEnded().find((thread) => !held.has(thread.threadId));
      if (next === undefined) return;
      await threads.settle(next.environmentId, next.threadId);
    }
  };

  it("settles a setup thread once its turn ends, and brings it back for the next job's turn", async () => {
    await makeReady();
    await settleIdle();
    expect([...t3.settled].sort()).toEqual(["t1", "t2", "t3"]);

    const runs = t3.launches.length;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(runs + 1);
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: "t2",
      turn: true,
    });
    // The thread is active again while the turn runs, and nothing settles it meanwhile.
    expect(t3.settled.has("t2")).toBe(false);
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(false);

    finishThread(lastRun(), usageReply(42));
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "succeeded",
      threadId: "t2",
    });
    expect(manager.usageRead("env-1")?.claude).toMatchObject({ windows: [{ usedPercent: 42 }] });
    await settleIdle();
    expect(t3.settles.filter((thread) => thread === "t2")).toHaveLength(2);
    expect(t3.settled.has("t2")).toBe(true);
  });

  it("does not settle a setup thread while a job waits to send its turn there", async () => {
    await makeReady();
    await settleIdle();
    t3.hangSend = true;
    await manager.startUsageRead("env-1");
    t3.hangSend = false;
    // T3 shows the thread still ended on its earlier run, so the turn is still to be sent.
    events.setStatus("env-1", "t2", "completed");
    await settleIdle();
    expect(t3.settles.filter((thread) => thread === "t2")).toHaveLength(1);

    clock += 3 * 60_000;
    await manager.tick();
    const reads = t3.launches.filter((launch) => launch.job === "Hephaestus: read usage");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ threadId: "t2", turn: true });
    finishThread(lastRun(), usageReply(7));
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")?.status).toBe("succeeded");
    await settleIdle();
    expect(t3.settles.filter((thread) => thread === "t2")).toHaveLength(2);
  });

  it("does not settle a setup thread a job waits on after another run there ends", async () => {
    await makeReady();
    // T3 runs the thread on its own, as after waking it from a snooze, so the read waits.
    events.setStatus("env-1", "t2", "running");
    await manager.startUsageRead("env-1");
    expect(manager.latestTask("env-1", "usage")).toMatchObject({ threadId: null });
    events.setStatus("env-1", "t2", "completed");
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(false);
    // The job waits only on Claude, so the idle Codex thread is settled.
    expect(t3.settled.has("t3")).toBe(true);

    await manager.tick();
    expect(t3.launches.at(-1)).toMatchObject({ job: "Hephaestus: read usage", threadId: "t2" });
    finishThread(lastRun(), usageReply(9));
    await manager.tick();
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(true);
  });

  it("settles a setup thread again after a turn sent while T3's reply to settling it was out", async () => {
    await makeReady();
    let answer = (): void => undefined;
    t3.settleReply = () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      });
    const settling = new FactoryThreads(t3 as unknown as T3Adapter, events).settle("env-1", "t2");
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ threadId: "t2", turn: true });
    answer();
    t3.settleReply = () => Promise.resolve();
    await settling;
    finishThread(lastRun(), usageReply(3));
    await manager.tick();
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(true);
  });

  it("settles a setup thread again after a turn that ended before T3's reply to settling it came", async () => {
    await makeReady();
    let answer = (): void => undefined;
    t3.settleReply = () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      });
    const settling = new FactoryThreads(t3 as unknown as T3Adapter, events).settle("env-1", "t2");
    await manager.startUsageRead("env-1");
    finishThread(lastRun(), usageReply(3));
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")?.status).toBe("succeeded");
    // The reply settles the run before the turn; T3 brought the thread back for the turn.
    answer();
    t3.settleReply = () => Promise.resolve();
    await settling;
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(true);
  });

  it("starts a new thread when T3 refuses a turn on a settled setup thread, which stays settled", async () => {
    await makeReady();
    await settleIdle();
    t3.refuseSettled = true;
    await manager.startUsageRead("env-1");
    const fresh = t3.launches.at(-1);
    expect(fresh).toMatchObject({
      job: "Hephaestus: read usage",
      title: "Hephaestus: setup (Claude)",
    });
    expect(fresh?.turn).toBeUndefined();
    expect(fresh?.threadId).not.toBe("t2");
    expect(t3.settled.has("t2")).toBe(true);
    await settleIdle();
    expect(t3.settles.filter((thread) => thread === "t2")).toHaveLength(1);
  });

  it("starts one setup thread per factory instance and runs later setup jobs as turns in it", async () => {
    await makeReady();
    // The test turns each started their instance's setup thread.
    expect(t3.launches[1]).toMatchObject({
      threadId: "t2",
      title: "Hephaestus: setup (Claude)",
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(t3.launches[2]).toMatchObject({
      threadId: "t3",
      title: "Hephaestus: setup (Codex)",
      providerInstanceId: FACTORY_CODEX,
    });

    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: "t2",
      turn: true,
    });
    finishThread(lastRun(), usageReply(42));
    await manager.tick();
    // Only the turn's own reply counts, not the test turn's FACTORY-READY before it.
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "succeeded",
      threadId: "t2",
    });
    expect(manager.usageRead("env-1")?.claude).toMatchObject({
      windows: [{ usedPercent: 42 }],
    });

    await manager.deploy("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ job: "Hephaestus: deploy config", turn: true });
    finishThread(lastRun(), deployed(1, SHA));
    await manager.tick();
    await passTests();
    clock += 30 * 60_000;
    await manager.startUsageRead("env-1");
    finishThread(lastRun(), usageReply(43));
    await manager.tick();

    // New threads started only for the first checks and the checks after the deploy; every
    // other job ran as a turn, and the worker has one setup thread per instance.
    const started = t3.launches.filter((launch) => launch.turn !== true);
    expect(started.map((launch) => [launch.job, launch.providerInstanceId])).toEqual([
      ["Hephaestus: deploy config", "claudeAgent"],
      ["Hephaestus: check Claude", FACTORY_CLAUDE],
      ["Hephaestus: check Codex", FACTORY_CODEX],
      ["Hephaestus: check Claude", FACTORY_CLAUDE],
      ["Hephaestus: check Codex", FACTORY_CODEX],
    ]);
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: started[3]?.threadId,
      turn: true,
    });
    // Both setup threads are idle, so neither is held back from settling.
    expect(manager.heldThreads()).toEqual(new Set());
    const instances = new Map(
      started.map((launch) => [launch.threadId, launch.providerInstanceId]),
    );
    for (const launch of t3.launches.slice(1)) {
      expect(launch.providerInstanceId).toBe(instances.get(launch.threadId));
    }
  });

  it("runs each job in a thread on the provider it chose, and moves the thread to the job's model", async () => {
    const document = sampleConfig();
    document.factory.setup = { instanceId: "codex", model: "gpt-6.2-sol", effort: "max" };
    const second = store.createVersion({
      document,
      author: "t",
      message: "housekeeping on codex",
      parentId: 1,
    });
    saveSettingsOf(store, document);
    store.approve(second.id);
    await manager.deployVersion(second.id);
    finishThread("t1", deployed(second.id, SHA2));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "FACTORY-READY");
    await manager.tick();

    // Housekeeping names Codex, so the read runs in Codex's setup thread on the Housekeeping model.
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: "t3",
      providerInstanceId: FACTORY_CODEX,
      model: "gpt-6.2-sol",
    });
    expect(t3.selections.t3).toMatchObject({
      providerInstanceId: FACTORY_CODEX,
      model: "gpt-6.2-sol",
    });
    expect(events.thread("env-1", "t3")).toMatchObject({ model: "gpt-6.2-sol", effort: "max" });
    finishThread(lastRun(), usageReply(10));
    await manager.tick();

    // The next test turn on Codex goes back to the model a coding job runs, in the same thread.
    await manager.startTests("env-1");
    const tests = t3.launches.slice(-2);
    expect(tests.map((launch) => [launch.job, launch.threadId, launch.providerInstanceId])).toEqual(
      [
        ["Hephaestus: check Claude", "t2", FACTORY_CLAUDE],
        ["Hephaestus: check Codex", "t3", FACTORY_CODEX],
      ],
    );
    // The coding job's model is the same here, at no effort, so the thread drops Housekeeping's.
    expect(events.thread("env-1", "t3")).toMatchObject({ effort: null });
    expect(t3.selections.t3?.options).toBeUndefined();
  });

  it("runs the next setup thread on a Housekeeping model saved as a setting, with no new version", async () => {
    await makeReady();
    const versions = store.list().length;

    store.settings.save({
      key: "factory.setup",
      value: { instanceId: "codex", model: "gpt-6.2-sol", effort: "max" },
      author: "dashboard",
    });
    await manager.startUsageRead("env-1");

    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: "t3",
      providerInstanceId: FACTORY_CODEX,
      model: "gpt-6.2-sol",
    });
    expect(events.thread("env-1", "t3")).toMatchObject({ model: "gpt-6.2-sol", effort: "max" });
    expect(store.list()).toHaveLength(versions);
    expect(store.deployed()?.id).toBe(1);
  });

  it("holds a job while its instance's setup thread runs another turn, then sends it", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    const runs = t3.launches.length;
    const { id } = new TaskStore(db, () => new Date(clock)).create({
      repo: "octo/app",
      issueNumber: null,
      title: "done",
    });
    db.prepare(
      "UPDATE tasks SET stage = 'Done', worker_env = 'env-1', branch = ?, head_sha = ? WHERE id = ?",
    ).run(`factory/x-task-${String(id)}`, SHA, id);

    await manager.tick();
    // The worktree cleanup runs on Claude too, whose thread is reading usage.
    expect(t3.launches).toHaveLength(runs);
    expect(manager.latestTask("env-1", "worktrees")).toMatchObject({
      status: "running",
      threadId: null,
    });
    expect(manager.heldThreads()).toEqual(new Set(["t2"]));

    finishThread(lastRun(), usageReply(5));
    await manager.tick();
    await manager.tick();
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: remove finished worktrees",
      threadId: "t2",
      turn: true,
    });
  });

  it("gives a held job up with a reason once it waited longer than the job may run", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    const { id } = new TaskStore(db, () => new Date(clock)).create({
      repo: "octo/app",
      issueNumber: null,
      title: "done",
    });
    db.prepare(
      "UPDATE tasks SET stage = 'Done', worker_env = 'env-1', branch = ?, head_sha = ? WHERE id = ?",
    ).run(`factory/x-task-${String(id)}`, SHA, id);
    await manager.tick();
    // The worktree cleanup waits for the read in Claude's setup thread, which T3 keeps running.
    expect(manager.latestTask("env-1", "worktrees")).toMatchObject({ threadId: null });
    events.setStatus("env-1", "t2", "running");
    clock += 16 * 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "worktrees")).toMatchObject({
      status: "failed",
      detail: { reason: "its setup thread stayed busy with other jobs; try again" },
    });
  });

  it("times a check from when its turn was sent, so waiting behind a hung read does not fail it", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    events.setStatus("env-1", "t2", "running");
    clock += 60_000;
    await manager.startTests("env-1");
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({ threadId: null });
    // Codex's setup thread is free, so its check runs and passes at once.
    passOpenTests();
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("signed-in");
    // The read hangs until its 15-minute timeout, which frees Claude's setup for the check.
    clock += 14 * 60_000 + 30_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")?.status).toBe("failed");
    const check = t3.launches.at(-1);
    expect(check).toMatchObject({ job: "Hephaestus: check Claude" });
    expect(viewOf("env-1").claude).toBe("checking");
    // A pass a minute after the send, past 15 minutes from the check's creation, keeps it running.
    clock += 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "test-claude")?.status).toBe("running");
    // The check replies 90 seconds after it was sent.
    clock += 30_000;
    finishThread(`t${String(t3.launches.length)}`, "FACTORY-READY");
    await passTests();
    expect(manager.latestTask("env-1", "test-claude")?.status).toBe("succeeded");
    expect(viewOf("env-1")).toMatchObject({ claude: "signed-in", ready: true });
  });

  it("keeps a check waiting for its setup thread instead of failing it, since it never ran", async () => {
    await makeReady();
    await manager.deploy("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ job: "Hephaestus: deploy config", threadId: "t2" });
    events.setStatus("env-1", "t2", "running");
    await manager.startTests("env-1");
    // The deploy may run 30 minutes, past the check's own run time.
    clock += 16 * 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({
      status: "running",
      threadId: null,
    });
    expect(viewOf("env-1").claude).toBe("checking");
  });

  it("starts a fresh setup thread once the current one is four hours old", async () => {
    await makeReady();
    clock += 4 * 60 * 60_000 - 60_000;
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ threadId: "t2", turn: true });
    finishThread(lastRun(), usageReply(1));
    await manager.tick();

    clock += 60_000;
    await manager.deploy("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: deploy config",
      threadId: lastRun(),
      title: "Hephaestus: setup (Claude)",
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(t3.launches.at(-1)?.turn).toBeUndefined();
    const fresh = lastRun();
    // Threads four hours old, the Codex one included, are no longer held, so they are settled.
    expect(manager.heldThreads()).toEqual(new Set([fresh]));
  });

  it("starts a new thread for the next job after a turn that failed, and shows why the turn failed", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    finishThread(lastRun(), "", "failed");
    await manager.tick();
    expect(viewOf("env-1").tasks.usage).toMatchObject({
      status: "failed",
      detail: { reason: "the thread ended failed" },
    });

    clock += 30 * 60_000;
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: lastRun(),
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(t3.launches.at(-1)?.turn).toBeUndefined();
    expect(manager.heldThreads()).toEqual(new Set([lastRun()]));
  });

  it("keeps the thread after a turn whose script reported a failure, since the thread still works", async () => {
    await makeReady();
    await manager.deploy("env-1");
    finishThread(lastRun(), "DEPLOY-FAILED network");
    await manager.tick();
    expect(viewOf("env-1").blocker).toBe("The last deploy failed: network");

    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ threadId: "t2", turn: true });
  });

  it("starts a new thread after a turn that hung, and the hung thread no longer takes turns", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    events.setStatus("env-1", "t2", "running");
    clock += 16 * 60_000;
    await manager.tick();
    expect(viewOf("env-1").tasks.usage).toMatchObject({
      status: "failed",
      detail: { reason: "it took too long; try again" },
    });
    // T3 still runs the hung turn, so its thread is left alone and a new one takes the next job.
    expect(events.thread("env-1", "t2")?.status).toBe("running");

    clock += 30 * 60_000;
    // T3 still reports the hung turn's run, so only its retirement keeps the next job out of it.
    events.setStatus("env-1", "t2", "running");
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      title: "Hephaestus: setup (Claude)",
      threadId: lastRun(),
    });
    expect(t3.launches.at(-1)?.turn).toBeUndefined();
  });

  it("starts a new thread after a test turn that hit a usage limit, which T3 may run again later", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "You've hit your usage limit.");
    await manager.tick();
    expect(viewOf("env-1").tasks["test-codex"]?.detail).toMatchObject({ limited: true });
    await manager.startTests("env-1");
    const codex = t3.launches.find(
      (launch, index) => index > 2 && launch.job === "Hephaestus: check Codex",
    );
    expect(codex).toMatchObject({ title: "Hephaestus: setup (Codex)" });
    expect(codex?.turn).toBeUndefined();
  });

  it("starts a new thread with the job when T3 refuses a turn to the current one", async () => {
    await makeReady();
    t3.refuseSend = true;
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      title: "Hephaestus: setup (Claude)",
      threadId: lastRun(),
    });
    expect(t3.launches.at(-1)?.turn).toBeUndefined();
    expect(manager.latestTask("env-1", "usage")).toMatchObject({ threadId: lastRun() });
    expect(manager.heldThreads()).toEqual(new Set([lastRun()]));
    // The refused thread was active in T3, so it is still settled once idle.
    await settleIdle();
    expect(t3.settled.has("t2")).toBe(true);
  });

  it("does not send a turn again when T3 ran it but its reply was lost", async () => {
    await makeReady();
    t3.hangSend = true;
    await manager.startUsageRead("env-1");
    t3.hangSend = false;
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });
    // T3 ran the message under a session the request id no longer reaches: a new run shows it.
    t3.runs.t2 = "run-after";
    const runs = t3.launches.length;
    clock += 3 * 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(runs);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: "t2",
    });
  });

  it("stops following a thread whose turn T3 never answered once the job gives up", async () => {
    await makeReady();
    t3.hangSend = true;
    await manager.deploy("env-1");
    for (let i = 0; i < 3; i += 1) {
      clock += 3 * 60_000;
      await manager.tick();
    }
    t3.hangSend = false;
    expect(manager.latestTask("env-1", "deploy")).toMatchObject({
      status: "failed",
      detail: { reason: "T3 did not answer the launch; check the worker's link" },
    });
    expect(events.thread("env-1", "t2")?.status).toBe("completed");
    expect(viewOf("env-1").blocker).toBe(
      "The last deploy failed: T3 did not answer the launch; check the worker's link",
    );
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      title: "Hephaestus: setup (Claude)",
    });
    expect(t3.launches.at(-1)?.turn).toBeUndefined();
  });

  it("fails a turn at once, and replaces its thread, when T3 no longer has the thread", async () => {
    await makeReady();
    events.setStatusIf("env-1", "t2", "completed", "completed", "run-1");
    await manager.startUsageRead("env-1");
    // The follower finds the thread gone while the turn runs; no new run was seen.
    events.setStatus("env-1", "t2", "unavailable");
    clock += 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "failed",
      detail: { reason: "the thread ended unavailable" },
    });
    await manager.startTests("env-1");
    const check = t3.launches.at(-2);
    expect(check).toMatchObject({
      job: "Hephaestus: check Claude",
      title: "Hephaestus: setup (Claude)",
    });
    expect(check?.turn).toBeUndefined();
    expect(check?.threadId).not.toBe("t2");
  });

  it("does not end a turn on the run its thread had before the turn", async () => {
    await makeReady();
    events.setStatusIf("env-1", "t2", "completed", "completed", "run-1");
    await manager.startUsageRead("env-1");
    // A status written on the earlier run, before T3 started the turn's run.
    events.setStatus("env-1", "t2", "completed");
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")?.status).toBe("running");
    events.setStatusIf("env-1", "t2", "completed", "completed", "run-2");
    finishThread(`t${String(t3.launches.length)}`, "USAGE-FAILED claude not signed in");
    await manager.tick();
    expect(manager.latestTask("env-1", "usage")?.status).toBe("succeeded");
  });

  it("asks T3 only for the threads a deploy runs in before it deploys", async () => {
    await makeReady();
    asked = [];
    await manager.deploy("env-1");
    expect(asked.sort()).toEqual([
      "Hephaestus: deploy config",
      "Hephaestus: setup (Claude)",
      "Hephaestus: setup (Codex)",
    ]);
  });

  it("checks each instance in a fresh setup thread after a deploy, whose session predates it", async () => {
    await makeReady();
    await manager.deploy("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ job: "Hephaestus: deploy config", threadId: "t2" });
    finishThread(`t${String(t3.launches.length)}`, deployed(1, SHA));
    await manager.tick();
    const checks = t3.launches.slice(-2);
    expect(checks.map((launch) => [launch.job, launch.title, launch.turn])).toEqual([
      ["Hephaestus: check Claude", "Hephaestus: setup (Claude)", undefined],
      ["Hephaestus: check Codex", "Hephaestus: setup (Codex)", undefined],
    ]);
    expect(checks.map((launch) => launch.threadId)).not.toContain("t2");
    expect(checks.map((launch) => launch.threadId)).not.toContain("t3");
    expect(manager.heldThreads()).toEqual(new Set(checks.map((launch) => launch.threadId)));
  });

  it("checks Claude in a fresh setup thread after its sign-in, and keeps Codex's thread", async () => {
    await makeReady();
    await manager.startClaudeSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "TOKEN-SET length=108");
    await manager.tick();
    const check = t3.launches.at(-1);
    expect(check).toMatchObject({
      job: "Hephaestus: check Claude",
      title: "Hephaestus: setup (Claude)",
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(check?.turn).toBeUndefined();
    expect(check?.threadId).not.toBe("t2");
    await passTests();
    await manager.startTests("env-1");
    expect(
      t3.launches.slice(-2).map((launch) => [launch.job, launch.threadId, launch.turn]),
    ).toEqual([
      ["Hephaestus: check Claude", check?.threadId, true],
      ["Hephaestus: check Codex", "t3", true],
    ]);
  });

  it("checks Codex in a fresh setup thread after its sign-in, and keeps Claude's thread", async () => {
    await makeReady();
    await manager.startCodexSignIn("env-1");
    finishThread(`t${String(t3.launches.length)}`, "CODEX-SIGNED-IN");
    await manager.tick();
    const check = t3.launches.at(-1);
    expect(check).toMatchObject({
      job: "Hephaestus: check Codex",
      title: "Hephaestus: setup (Codex)",
      providerInstanceId: FACTORY_CODEX,
    });
    expect(check?.turn).toBeUndefined();
    await passTests();
    await manager.startTests("env-1");
    expect(
      t3.launches.slice(-2).map((launch) => [launch.job, launch.threadId, launch.turn]),
    ).toEqual([
      ["Hephaestus: check Claude", "t2", true],
      ["Hephaestus: check Codex", check?.threadId, true],
    ]);
  });

  it("counts only a turn's own reply, not one an earlier turn left in the thread", async () => {
    await makeReady();
    await manager.startTests("env-1");
    expect(t3.launches.slice(-2).map((launch) => launch.threadId)).toEqual(["t2", "t3"]);
    // Both turns end with no reply of their own; the threads still hold the earlier FACTORY-READY.
    events.setStatus("env-1", "t2", "completed");
    events.setStatus("env-1", "t3", "completed");
    await manager.tick();
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({
      status: "failed",
      detail: { reason: "no reply" },
    });
    expect(viewOf("env-1").claude).toBe("signed-out");
  });

  it("holds a job while T3 runs its setup thread with no turn of Hephaestus's under way", async () => {
    await makeReady();
    // T3 runs the thread on its own, as after waking it from a snooze.
    events.setStatus("env-1", "t2", "running");
    const runs = t3.launches.length;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(runs);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });
    expect(manager.heldThreads()).toEqual(new Set(["t2"]));

    events.setStatus("env-1", "t2", "completed");
    await manager.tick();
    expect(t3.launches.at(-1)).toMatchObject({ job: "Hephaestus: read usage", threadId: "t2" });
  });

  it("starts a new thread with a turn whose reply was lost when T3 no longer has the thread", async () => {
    await makeReady();
    t3.hangSend = true;
    await manager.startUsageRead("env-1");
    t3.hangSend = false;
    t3.gone.add("t2");
    clock += 3 * 60_000;
    await manager.tick();
    const fresh = t3.launches.at(-1);
    expect(fresh).toMatchObject({
      job: "Hephaestus: read usage",
      title: "Hephaestus: setup (Claude)",
      providerInstanceId: FACTORY_CLAUDE,
    });
    expect(fresh?.turn).toBeUndefined();
    expect(manager.latestTask("env-1", "usage")).toMatchObject({ threadId: fresh?.threadId });
    expect(manager.heldThreads()).toEqual(new Set([fresh?.threadId]));
  });

  it("sends a turn again, with the same request id, when T3 shows no run for it", async () => {
    await makeReady();
    t3.hangSend = true;
    await manager.startUsageRead("env-1");
    t3.hangSend = false;
    const task = manager.latestTask("env-1", "usage");
    clock += 3 * 60_000;
    await manager.tick();
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: read usage",
      threadId: "t2",
      clientRequestId: task?.clientRequestId,
    });
    expect(t3.launches.filter((launch) => launch.job === "Hephaestus: read usage")).toHaveLength(1);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({ threadId: "t2" });
  });

  it("adopts a setup thread whose launch reply was lost instead of starting another", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    // The tests' launches reach T3, but their replies are lost.
    const launchThread = t3.launchThread.bind(t3);
    t3.launchThread = async (options) => {
      await launchThread(options);
      throw new Error("socket hang up");
    };
    await manager.tick();
    t3.launchThread = launchThread;
    expect(t3.launches).toHaveLength(3);
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({ threadId: null });

    clock += 3 * 60_000;
    await manager.tick();
    expect(t3.launches).toHaveLength(3);
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({ threadId: "t2" });
    expect(manager.latestTask("env-1", "test-codex")).toMatchObject({ threadId: "t3" });
    expect(manager.heldThreads()).toEqual(new Set(["t2", "t3"]));
  });

  it("takes up a setup thread the startup reconcile adopted without launching it again", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    const launchThread = t3.launchThread.bind(t3);
    t3.launchThread = async (options) => {
      await launchThread(options);
      throw new Error("socket hang up");
    };
    await manager.tick();
    t3.launchThread = launchThread;

    // A restart settles the unanswered launches before the next pass.
    clock += 3 * 60_000;
    await new FactoryThreads(t3 as unknown as T3Adapter, events).reconcile();
    await manager.tick();
    expect(t3.launches).toHaveLength(3);
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({ threadId: "t2" });
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "FACTORY-READY");
    await manager.tick();
    await manager.startUsageRead("env-1");
    expect(t3.launches.at(-1)).toMatchObject({ threadId: "t2", turn: true });
  });

  it("keeps running a sign-in, with its secret prompt, in a thread of its own", async () => {
    await makeReady();
    await manager.startClaudeSignIn("env-1");
    const signIn = t3.launches.at(-1);
    expect(signIn).toMatchObject({
      title: "Hephaestus: sign in Claude",
      providerInstanceId: FACTORY_CODEX,
      threadId: lastRun(),
    });
    expect(signIn?.turn).toBeUndefined();
    expect(signIn?.message).toContain("request_secret");
    // Waiting on the owner's token is not an end, and holds no setup thread back from settling.
    events.setStatus("env-1", signIn?.threadId ?? "", "waiting");
    await manager.tick();
    expect(manager.latestTask("env-1", "claude-sign-in")?.status).toBe("running");
    expect(manager.heldThreads()).toEqual(new Set());
    finishThread(lastRun(), "TOKEN-SET length=108");
    await manager.tick();
    expect(manager.latestTask("env-1", "claude-sign-in")?.status).toBe("succeeded");
    expect(t3.launches.at(-1)).toMatchObject({
      job: "Hephaestus: check Claude",
      title: "Hephaestus: setup (Claude)",
    });
  });

  it("cleans up in a thread of its own when the worker's only threads are its setup threads", async () => {
    await makeReady();
    await manager.startUsageRead("env-1");
    finishThread(lastRun(), usageReply(3));
    await manager.tick();

    const task = await manager.startCleanup("env-1");
    expect(t3.launches.at(-1)).toMatchObject({
      title: "Hephaestus: remove factory setup",
      providerInstanceId: FACTORY_CLAUDE,
      threadId: lastRun(),
    });
    expect(task.threadId).toBe(lastRun());
    // Uninstall reads the cleanup thread's own items and finishes the task with them.
    await manager.finish(task, "completed", "CLEANED instances=removed hephaestus=removed");
    expect(manager.task(task.id)?.status).toBe("succeeded");
  });

  it("waits to deploy while T3 runs a setup thread whose last job was a deploy, but not another job", async () => {
    await makeReady();
    await manager.deploy("env-1");
    events.setStatus("env-1", "t2", "running");
    clock += 31 * 60_000;
    await manager.tick();
    expect(manager.latestTask("env-1", "deploy")?.status).toBe("failed");
    // The timed-out deploy still runs in T3 in the retired Claude thread.
    expect(viewOf("env-1").blocker).toBe(
      "An earlier deploy thread is still running; waiting for it to end.",
    );
    active = ["t2"];
    await expect(manager.deploy("env-1")).rejects.toThrow("earlier deploy thread");

    events.setStatus("env-1", "t2", "completed");
    // A running read in a setup thread does not hold a deploy back.
    await manager.startUsageRead("env-1");
    const read = t3.launches.at(-1)?.threadId ?? "";
    active = [read];
    clock += 31 * 60_000;
    await expect(manager.deploy("env-1")).resolves.toMatchObject({ kind: "deploy" });
  });
});

describe("WorkerManager while the factory is paused", () => {
  const pause = (): FactoryPause =>
    new FactoryPause({ db, projects: () => sampleConfig().projects });
  const jobsSince = (from: number): string[] => t3.launches.slice(from).map((launch) => launch.job);
  const usageReply = (percent: number): string =>
    `\`\`\`\nUSAGE claude-usage ${JSON.stringify({ five_hour: { utilization: percent, resets_at: "2026-11-25T15:00:00Z" } })}\n\`\`\``;

  it("starts no usage read until the factory is resumed", async () => {
    await makeReady();
    pause().setPaused(true);
    const from = t3.launches.length;
    await manager.startUsageRead("env-1");
    expect(t3.launches).toHaveLength(from);

    pause().setPaused(false);
    await manager.startUsageRead("env-1");
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
  });

  it("keeps a usage read queued behind a busy setup thread unsent through a pause, and sends it after resume", async () => {
    await makeReady();
    // The owner's check runs in Claude's setup thread, so the read waits for it, unsent.
    await manager.startTests("env-1");
    await manager.startUsageRead("env-1");
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });
    pause().setPaused(true);
    const from = t3.launches.length;

    // The check ends, which frees the setup thread, and the pause outlasts the read's timeout.
    passOpenTests();
    await manager.tick();
    clock += 20 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });

    pause().setPaused(false);
    await manager.tick();
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(manager.latestTask("env-1", "usage")?.status).toBe("running");
  });

  it("holds the check of a limited instance until the factory is resumed", async () => {
    await manager.deployVersion(1);
    finishThread("t1", deployed(1, SHA));
    await manager.tick();
    finishThread("t2", "FACTORY-READY");
    finishThread("t3", "You've hit your usage limit.");
    await manager.tick();
    expect(viewOf("env-1").codex).toBe("limited");
    clock += 31 * 60_000;
    pause().setPaused(true);
    const from = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(from);

    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: check Codex"]);
  });

  it("holds the periodic redeploy until the factory is resumed", async () => {
    await makeReady();
    clock += 7 * 60 * 60_000;
    pause().setPaused(true);
    const from = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(from);

    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: deploy config"]);
  });

  it("sends no usage read when the factory pauses while T3 moves the setup thread to its model", async () => {
    await makeReady();
    // Each setup thread is on another model, so the read's send first moves it, and the owner
    // pauses during that call.
    for (const launch of t3.launches) {
      const thread = events.thread(launch.environmentId, launch.threadId);
      if (thread === undefined) continue;
      events.setModel(launch.environmentId, launch.threadId, {
        providerInstanceId: thread.providerInstanceId,
        model: "an-older-model",
        effort: thread.effort ?? null,
      });
    }
    const configure = t3.configure.bind(t3);
    let pauseOnMove = true;
    t3.configure = async (environmentId, threadId, selection) => {
      await configure(environmentId, threadId, selection);
      if (pauseOnMove) pause().setPaused(true);
    };
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });
    clock += 20 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);

    pauseOnMove = false;
    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(manager.latestTask("env-1", "usage")?.status).toBe("running");
  });

  it("starts no new thread for a usage read when the move to its model fails as the factory pauses", async () => {
    await makeReady();
    for (const launch of t3.launches) {
      const thread = events.thread(launch.environmentId, launch.threadId);
      if (thread === undefined) continue;
      events.setModel(launch.environmentId, launch.threadId, {
        providerInstanceId: thread.providerInstanceId,
        model: "an-older-model",
        effort: thread.effort ?? null,
      });
    }
    const configure = t3.configure.bind(t3);
    let failMove = true;
    t3.configure = (environmentId, threadId, selection) => {
      if (!failMove) return configure(environmentId, threadId, selection);
      // The owner pauses while the call is out, and T3 then refuses the move.
      pause().setPaused(true);
      return Promise.reject(new Error("T3 could not move the thread"));
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const from = t3.launches.length;

    await manager.startUsageRead("env-1");
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.latestTask("env-1", "usage")).toMatchObject({
      status: "running",
      threadId: null,
    });

    failMove = false;
    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(manager.latestTask("env-1", "usage")?.status).toBe("running");
  });

  it("does not send a usage read again while paused after its send got no reply, and sends it after resume", async () => {
    await makeReady();
    t3.hangSend = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await manager.startUsageRead("env-1");
    const read = manager.latestTask("env-1", "usage");
    expect(read).toMatchObject({ status: "running", threadId: null });
    pause().setPaused(true);
    t3.hangSend = false;
    const from = t3.launches.length;

    for (let i = 0; i < 4; i += 1) {
      clock += 3 * 60_000;
      await manager.tick();
    }
    expect(jobsSince(from)).toEqual([]);
    expect(manager.task(read?.id ?? 0)).toMatchObject({ status: "running", threadId: null });

    pause().setPaused(false);
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(t3.launches.at(-1)?.clientRequestId).toBe(read?.clientRequestId);
    expect(manager.task(read?.id ?? 0)?.status).toBe("running");
  });

  it("does not send a usage read again when the factory pauses while T3 is read before the retry", async () => {
    await makeReady();
    t3.hangSend = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await manager.startUsageRead("env-1");
    const read = manager.latestTask("env-1", "usage");
    t3.hangSend = false;
    const threadState = t3.threadState.bind(t3);
    let pauseOnRead = true;
    t3.threadState = async (environmentId, threadId) => {
      const state = await threadState(environmentId, threadId);
      if (pauseOnRead) pause().setPaused(true);
      return state;
    };
    const from = t3.launches.length;

    // Past the grace, the retry first reads the thread, and the owner pauses during that read.
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.task(read?.id ?? 0)).toMatchObject({ status: "running", threadId: null });

    pauseOnRead = false;
    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(t3.launches.at(-1)?.clientRequestId).toBe(read?.clientRequestId);
  });

  it("does not replay a usage read's lost thread launch while paused, and replays it after resume", async () => {
    await makeReady();
    // The setup threads are past their age, so the read starts a new thread, whose launch is lost.
    clock += 5 * 60 * 60_000;
    t3.hang = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await manager.startUsageRead("env-1");
    const read = manager.latestTask("env-1", "usage");
    expect(read).toMatchObject({ status: "running", threadId: null });
    expect(events.launch(read?.clientRequestId ?? "")?.status).toBe("pending");
    pause().setPaused(true);
    t3.hang = false;
    const from = t3.launches.length;

    for (let i = 0; i < 4; i += 1) {
      clock += 3 * 60_000;
      await manager.tick();
    }
    expect(jobsSince(from)).toEqual([]);
    expect(manager.task(read?.id ?? 0)).toMatchObject({ status: "running", threadId: null });

    pause().setPaused(false);
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(t3.launches.at(-1)?.clientRequestId).toBe(read?.clientRequestId);
    expect(manager.task(read?.id ?? 0)?.threadId).toBe(t3.launches.at(-1)?.threadId);
  });

  it("review: holds a replay of a lost launch when the factory pauses during its thread lookup", async () => {
    await makeReady();
    // The setup threads are past their age, so the read starts a new thread, whose launch is lost.
    clock += 5 * 60 * 60_000;
    t3.hang = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await manager.startUsageRead("env-1");
    const read = manager.latestTask("env-1", "usage");
    t3.hang = false;
    const threadsTitled = t3.threadsTitled.bind(t3);
    let pauseOnLookup = true;
    t3.threadsTitled = async (environmentId, title) => {
      const found = await threadsTitled(environmentId, title);
      if (pauseOnLookup) pause().setPaused(true);
      return found;
    };
    const from = t3.launches.length;

    // Past the grace, the replay looks for the thread T3 may have started, and the owner pauses
    // during that lookup.
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.task(read?.id ?? 0)).toMatchObject({ status: "running", threadId: null });
    expect(events.launch(read?.clientRequestId ?? "")?.status).toBe("pending");

    pauseOnLookup = false;
    pause().setPaused(false);
    clock += 3 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: read usage"]);
    expect(t3.launches.at(-1)?.clientRequestId).toBe(read?.clientRequestId);
    expect(manager.task(read?.id ?? 0)?.threadId).toBe(t3.launches.at(-1)?.threadId);
  });

  it("review: holds a scheduled redeploy queued behind a check until resume", async () => {
    await makeReady();
    // A usage read holds the setup thread when the timed redeploy falls due.
    clock += 7 * 60 * 60_000;
    await manager.startUsageRead("env-1");
    await manager.tick();
    expect(manager.latestTask("env-1", "deploy")).toMatchObject({
      status: "running",
      threadId: null,
      detail: { scheduled: true },
    });
    pause().setPaused(true);
    const from = t3.launches.length;
    const usageRun = `t${String(from)}`;

    // The read ends, and the pause outlasts the deploy's own timeout.
    finishThread(usageRun, usageReply(5));
    await manager.tick();
    clock += 40 * 60_000;
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.latestTask("env-1", "deploy")).toMatchObject({
      status: "running",
      threadId: null,
    });

    pause().setPaused(false);
    await manager.tick();
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: deploy config"]);
    expect(manager.latestTask("env-1", "deploy")?.status).toBe("running");
  });

  it("runs the owner's deploy in place of a timed redeploy a pause holds", async () => {
    await makeReady();
    clock += 7 * 60 * 60_000;
    await manager.startUsageRead("env-1");
    const usageRun = `t${String(t3.launches.length)}`;
    await manager.tick();
    const held = manager.latestTask("env-1", "deploy");
    expect(held).toMatchObject({ threadId: null, detail: { scheduled: true } });
    pause().setPaused(true);
    finishThread(usageRun, usageReply(5));
    await manager.tick();
    const from = t3.launches.length;

    const task = await manager.deploy("env-1");
    expect(task.id).not.toBe(held?.id);
    expect(task.detail.scheduled).toBeUndefined();
    expect(jobsSince(from)).toEqual(["Hephaestus: deploy config"]);
    expect(manager.task(held?.id ?? 0)).toMatchObject({
      status: "failed",
      detail: { reason: "a deploy the owner started took its place" },
    });
  });

  it("holds the checks that follow a timed redeploy which ends during a pause", async () => {
    await makeReady();
    clock += 7 * 60 * 60_000;
    await manager.tick();
    const deploy = t3.launches.length;
    expect(jobsSince(deploy - 1)).toEqual(["Hephaestus: deploy config"]);
    pause().setPaused(true);
    const from = t3.launches.length;

    finishThread(`t${String(deploy)}`, deployed(1, SHA));
    await manager.tick();
    await manager.tick();
    expect(jobsSince(from)).toEqual([]);
    expect(manager.latestTask("env-1", "test-claude")).toMatchObject({
      status: "running",
      threadId: null,
      detail: { scheduled: true },
    });

    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from).sort()).toEqual(["Hephaestus: check Claude", "Hephaestus: check Codex"]);
  });

  it("still rolls out a version the owner deploys while paused", async () => {
    await makeReady();
    pause().setPaused(true);
    events.recordThread({
      environmentId: "env-1",
      threadId: "busy",
      title: "Implement",
      providerInstanceId: FACTORY_CLAUDE,
      model: "m",
      configVersion: 1,
      taskId: "1",
      kind: "implement",
    });
    const next = store.createVersion({
      document: sampleConfig(),
      author: "t",
      message: "next",
      parentId: 1,
    });
    store.approve(next.id);
    const from = t3.launches.length;
    await manager.deployVersion(next.id);
    // The worker's running thread holds the rollout, which the tick after it ends starts.
    expect(t3.launches).toHaveLength(from);
    events.setStatus("env-1", "busy", "completed");
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: deploy config"]);
  });

  it("starts no worktree cleanup until the factory is resumed", async () => {
    await makeReady();
    const tasks = new TaskStore(db, () => new Date(clock));
    const { id } = tasks.create({ repo: "octo/app", issueNumber: null, title: "a finished task" });
    db.prepare("UPDATE tasks SET stage = 'Done' WHERE id = ?").run(id);
    tasks.update(id, { workerEnv: "env-1", branch: `factory/x-task-${String(id)}`, headSha: SHA });
    pause().setPaused(true);
    const from = t3.launches.length;
    await manager.tick();
    expect(t3.launches).toHaveLength(from);

    pause().setPaused(false);
    await manager.tick();
    expect(jobsSince(from)).toEqual(["Hephaestus: remove finished worktrees"]);
  });
});
