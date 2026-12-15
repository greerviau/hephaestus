import { randomUUID } from "node:crypto";
import { type Database, transaction } from "../store.js";
import { DEFAULT_FACTORY, type FactoryConfig, type ModelChoice } from "../config/document.js";
import { PROVIDERS, PROVIDER_LABELS, launchModel, providerOfInstance } from "../config/effort.js";
import {
  jobBackup,
  jobProvider,
  modelFor,
  namedProviders,
  type FactoryJob,
} from "../config/jobs.js";
import type { ConfigStore } from "../config/store.js";
import { getMeta, setMeta } from "../meta.js";
import type { T3Adapter } from "../t3/adapter.js";
import type { FactoryPause } from "../factory/pause.js";
import { TaskStore } from "../factory/tasks.js";
import { parseUsageRead, type WorkerUsage } from "../factory/usage.js";
import { utcMinute } from "../time.js";
import type { ThreadEvents } from "../t3/events.js";
import type { FactoryThreads } from "../t3/threads.js";
import type { ConfigRepo } from "./config-repo.js";
import { normalizeLabels, parseFacts, type WorkerFacts } from "./facts.js";
import { SetupThreads } from "./setup-threads.js";
import {
  TEST_REPLY,
  claudeSignInMessage,
  cleanupMessage,
  codexSignInMessage,
  deployMessage,
  finalMessage,
  limitText,
  usageLimit,
  usageReadMessage,
  parseDeploy,
  parseDeviceCode,
  parseWorktrees,
  testTurnMessage,
  worktreesMessage,
  type WorktreeCleanup,
} from "./scripts.js";

export const FACTORY_CLAUDE = "hephaestus-claude";
export const FACTORY_CODEX = "hephaestus-codex";
/** Why a setup thread that is not a worker's first deploy or first sign-in did not start. */
const NO_SETUP_INSTANCE =
  "neither Factory Claude nor Factory Codex on this worker is signed in to run it, and Hephaestus runs your own T3 instance only for a worker's first deploy and first sign-in";
/** Each provider's factory instance on a worker, which runs every factory thread and every setup thread after first setup. */
export const FACTORY_INSTANCES: Record<Provider, string> = {
  claude: FACTORY_CLAUDE,
  codex: FACTORY_CODEX,
};

/**
 * The model a test turn on a provider's factory instance runs: the one a coding job on that
 * provider uses, so the test proves what factory threads run, or the provider's default.
 */
function testModel(config: FactoryConfig, provider: Provider): ModelChoice {
  return modelFor(config.factory, "implement", provider);
}

type TaskKind =
  | "deploy"
  | "claude-sign-in"
  | "codex-sign-in"
  | "test-claude"
  | "test-codex"
  | "usage"
  | "cleanup"
  | "worktrees";
type TaskStatus = "running" | "succeeded" | "failed";

export interface WorkerTask {
  id: number;
  environmentId: string;
  kind: TaskKind;
  clientRequestId: string;
  threadId: string | null;
  version: number | null;
  sha: string | null;
  status: TaskStatus;
  /** Positions in one sequence shared by tasks and checks, which orders events within a millisecond. */
  createdSeq: number;
  doneSeq: number | null;
  /** Free-form facts about the task: a failure reason, a device code, a deploy result. */
  detail: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface Worker {
  environmentId: string;
  label: string;
  enabled: boolean;
  home: string | null;
  deployedVersion: number | null;
  deployedSha: string | null;
  /** What the last check of T3's provider list found for each factory instance. */
  instances: Partial<Record<Provider, InstanceCheck>>;
  /** What the worker last reported about its machine, or null before its first report. */
  facts: WorkerFacts | null;
  /** The owner's own labels for the worker, such as gpu. */
  ownerLabels: string[];
}

export type Provider = "claude" | "codex";

interface InstanceCheck {
  exists: boolean;
  enabled: boolean;
  /** False when T3 said the instance is not signed in. */
  authenticated: boolean;
  /** Anything else T3 reported that stops the instance from running. */
  problem: string | null;
  at: string;
  /** Where the check falls in the sequence tasks use. */
  seq: number;
  /** The seq of the latest check since the last deploy that found the instance present, enabled, signed in, and without a problem. */
  healthySeq?: number;
}

export type InstanceState =
  | "signed-in"
  | "signed-out"
  | "checking"
  | "missing"
  | "disabled"
  | "unknown"
  /** The check ran into the provider's usage limit, which says nothing about the sign-in. */
  | "limited";

export interface WorkerView extends Worker {
  /** The latest task of each kind. */
  tasks: Partial<Record<TaskKind, WorkerTask>>;
  claude: InstanceState;
  codex: InstanceState;
  /**
   * The providers this worker runs: signed in now, or ever signed in here. Jobs left on their
   * defaults follow them, and the Models page offers them.
   */
  runnable: Provider[];
  /** The provider each coding job runs on this worker. */
  jobs: Record<FactoryJob, Provider>;
  ready: boolean;
  /** Why the worker is not ready, as the next thing to do. */
  blocker: string | undefined;
  /** Whether that next thing is the owner's, as opposed to something Hephaestus does on its own. */
  ownerStep: boolean;
}

/** The version every worker should run, and the commit its tag points at. */
interface DesiredDeploy {
  version: number;
  sha: string;
  tag: string;
  /** The repo the tag was published to; a change of repo applies from the next publish. */
  url: string;
}

interface TaskRow {
  id: number;
  environment_id: string;
  kind: TaskKind;
  client_request_id: string;
  thread_id: string | null;
  version: number | null;
  sha: string | null;
  status: TaskStatus;
  detail: string;
  created_seq: number;
  done_seq: number | null;
  created_at: string;
  updated_at: string;
}

interface WorkerRow {
  environment_id: string;
  label: string;
  enabled: number;
  home: string | null;
  deployed_version: number | null;
  deployed_sha: string | null;
  instance_problem: string | null;
  checked_at: string | null;
  facts: string | null;
  owner_labels: string;
}

// The script a task sends is large and only its launch reads it, so the other reads leave it out.
const TASK_COLUMNS =
  "id, environment_id, kind, client_request_id, thread_id, version, sha, status, detail, created_seq, done_seq, created_at, updated_at";

function toTask(row: TaskRow): WorkerTask {
  return {
    id: row.id,
    environmentId: row.environment_id,
    kind: row.kind,
    clientRequestId: row.client_request_id,
    threadId: row.thread_id,
    version: row.version,
    sha: row.sha,
    status: row.status,
    createdSeq: row.created_seq,
    doneSeq: row.done_seq,
    detail: JSON.parse(row.detail) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorker(row: WorkerRow): Worker {
  return {
    environmentId: row.environment_id,
    label: row.label,
    enabled: row.enabled === 1,
    home: row.home,
    deployedVersion: row.deployed_version,
    deployedSha: row.deployed_sha,
    instances:
      row.instance_problem === null
        ? {}
        : (JSON.parse(row.instance_problem) as Partial<Record<Provider, InstanceCheck>>),
    facts: row.facts === null ? null : (JSON.parse(row.facts) as WorkerFacts),
    ownerLabels: JSON.parse(row.owner_labels) as string[],
  };
}

/** Every machine marked as a worker, enabled or not, by name. */
export function readWorkers(db: Database): Worker[] {
  return (db.prepare("SELECT * FROM workers ORDER BY label").all() as WorkerRow[]).map(toWorker);
}

/** The factory instances as T3's provider list on a worker reports them. */
export interface InstanceReport {
  providerInstanceId: string;
  constraints: string[];
}

interface WorkerManagerOptions {
  db: Database;
  store: ConfigStore;
  t3: T3Adapter;
  threads: FactoryThreads;
  events: ThreadEvents;
  /** The config repo, or undefined until the owner names one. */
  configRepo: () => ConfigRepo | undefined;
  /** Applies the deployed version to the factory Hermes root. */
  syncHermes?: () => Promise<void>;
  /** Threads T3 lists as running on a worker with a title containing `title`. */
  activeThreads?: (environmentId: string, title: string) => Promise<string[]>;
  /** T3's provider list on a worker, when T3 offers it to Hephaestus; undefined when it does not. */
  instances?: (environmentId: string) => Promise<InstanceReport[] | undefined>;
  /** The factory's pause, which holds the jobs Hephaestus starts on its own schedule. */
  pause?: Pick<FactoryPause, "paused">;
  now?: () => Date;
}

const TASK_KINDS: readonly TaskKind[] = [
  "deploy",
  "claude-sign-in",
  "codex-sign-in",
  "test-claude",
  "test-codex",
  "usage",
  "cleanup",
  "worktrees",
];
/** What every setup thread's title starts with. */
const SETUP_TITLE = "Hephaestus:";
/** The title of a deploy that runs in a thread of its own, on the owner's instance. */
const DEPLOY_THREAD_TITLE = `${SETUP_TITLE} deploy config`;
/** The threads of the jobs that run in a thread of their own, such as a sign-in with its secret prompt. */
const OWN_THREAD_TITLES: Partial<Record<TaskKind, string>> = {
  deploy: DEPLOY_THREAD_TITLE,
  "claude-sign-in": `${SETUP_TITLE} sign in Claude`,
  "codex-sign-in": `${SETUP_TITLE} sign in Codex`,
  cleanup: `${SETUP_TITLE} remove factory setup`,
};
/** The jobs that run as turns in the setup thread of the factory instance they run on. */
const TURN_KINDS: ReadonlySet<TaskKind> = new Set([
  "deploy",
  "test-claude",
  "test-codex",
  "usage",
  "worktrees",
]);
/** The title of each factory instance's setup thread. */
const SETUP_THREAD_TITLES: Record<Provider, string> = {
  claude: `${SETUP_TITLE} setup (Claude)`,
  codex: `${SETUP_TITLE} setup (Codex)`,
};

const MINUTE = 60_000;
/** How long a task may run before Hephaestus gives up on it. */
const TIMEOUTS: Record<TaskKind, number> = {
  deploy: 30 * MINUTE,
  "claude-sign-in": 60 * MINUTE,
  "codex-sign-in": 30 * MINUTE,
  "test-claude": 15 * MINUTE,
  "test-codex": 15 * MINUTE,
  usage: 15 * MINUTE,
  cleanup: 15 * MINUTE,
  worktrees: 15 * MINUTE,
};
/**
 * Jobs only Hephaestus's own schedule starts, which a pause holds even after they were queued.
 * Other kinds are held the same way when their detail says `scheduled`, such as a timed redeploy.
 */
const SCHEDULED_JOBS: ReadonlySet<TaskKind> = new Set(["usage", "worktrees"]);

/** Whether Hephaestus's own schedule queued this job, rather than the owner. */
function scheduledJob(kind: TaskKind, detail: Record<string, unknown>): boolean {
  return SCHEDULED_JOBS.has(kind) || detail.scheduled === true;
}
/** A launch whose reply never came is replayed, with the same request id, after this. */
const LAUNCH_GRACE_MS = 2 * MINUTE;
/** How long after a check hit a usage limit it runs again, when T3 does not say when the limit resets. */
const LIMIT_RECHECK_MS = 30 * MINUTE;
/** How long after the reset T3 reports a check runs again, for clocks a little apart. */
const LIMIT_GRACE_MS = MINUTE;
const LAUNCH_ATTEMPTS = 3;
/** A failed deploy is retried automatically after this. */
const DEPLOY_RETRY_MS = 30 * MINUTE;
/** Each worker is deployed again this often, so owner skills added since are disabled for Factory Codex. */
const REDEPLOY_MS = 6 * 60 * MINUTE;
/** Each worker's own sign-ins have their usage read this often, by a thread on the worker. */
export const WORKER_USAGE_MS = 30 * MINUTE;
/** T3's provider list on each worker is checked this often. */
const INSTANCE_CHECK_MS = 10 * MINUTE;
const DESIRED_KEY = "desired_deploy";
/**
 * A worktree cleanup starts on a worker at most this often, so finished tasks share one thread,
 * and one that failed, such as on a worker that was offline, runs again after it.
 */
const WORKTREES_MS = 30 * MINUTE;
const WORKTREES_PER_THREAD = 20;
/** Git failing this often on a task's worktrees is taken as lasting, so they are kept for the owner. */
const WORKTREE_ATTEMPTS = 5;

/**
 * Sets up workers and keeps them on the deployed config version. Each step on
 * a worker runs in T3: a deploy runs a fixed script that installs the version
 * and the two factory provider instances, sign-in threads take the owner's
 * credentials, and a test turn on each instance proves it is signed in. Jobs
 * on a factory instance run as turns in its setup thread, through SetupThreads.
 */
export class WorkerManager {
  private readonly now: () => Date;
  private readonly tasks: TaskStore;
  private readonly setup: SetupThreads;
  private deploying: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: WorkerManagerOptions) {
    this.now = options.now ?? (() => new Date());
    this.tasks = new TaskStore(options.db, this.now);
    this.setup = new SetupThreads(
      options.db,
      options.t3,
      options.threads,
      options.events,
      this.now,
    );
  }

  /** The setup threads a turn runs in or a setup job waits to send one to, which are not settled. */
  heldThreads(): Set<string> {
    return this.setup.held();
  }

  private get db(): Database {
    return this.options.db;
  }

  worker(environmentId: string): Worker | undefined {
    const row = this.db
      .prepare("SELECT * FROM workers WHERE environment_id = ?")
      .get(environmentId) as WorkerRow | undefined;
    return row === undefined ? undefined : toWorker(row);
  }

  workers(): Worker[] {
    return readWorkers(this.db);
  }

  /** Marks an environment as a worker, or stops using it for new factory threads. */
  setEnabled(environmentId: string, label: string, enabled: boolean): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO workers (environment_id, label, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (environment_id) DO UPDATE SET label = excluded.label,
           enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(environmentId, label, enabled ? 1 : 0, at, at);
  }

  /** Adds one of the owner's labels to a worker; a label it has already, in any case, is kept as it is. */
  addLabel(environmentId: string, label: string): void {
    const worker = this.worker(environmentId);
    if (worker === undefined) throw new Error("Use the machine as a worker first.");
    this.saveLabels(environmentId, normalizeLabels([...worker.ownerLabels, label]));
  }

  /** Removes one of the owner's labels from a worker, matching it in any case. */
  removeLabel(environmentId: string, label: string): void {
    const worker = this.worker(environmentId);
    if (worker === undefined) return;
    const name = label.trim().toLowerCase();
    this.saveLabels(
      environmentId,
      worker.ownerLabels.filter((each) => each.toLowerCase() !== name),
    );
  }

  private saveLabels(environmentId: string, labels: string[]): void {
    this.db
      .prepare("UPDATE workers SET owner_labels = ?, updated_at = ? WHERE environment_id = ?")
      .run(JSON.stringify(labels), this.now().toISOString(), environmentId);
  }

  /** Stores the machine facts a setup thread's output reports; output without them changes nothing. */
  private recordFacts(environmentId: string, output: string): void {
    const facts = parseFacts(output, this.now().toISOString());
    if (facts === undefined) return;
    this.db
      .prepare("UPDATE workers SET facts = ? WHERE environment_id = ?")
      .run(JSON.stringify(facts), environmentId);
  }

  desired(): DesiredDeploy | undefined {
    const value = getMeta(this.db, DESIRED_KEY);
    return value === undefined ? undefined : (JSON.parse(value) as DesiredDeploy);
  }

  task(id: number): WorkerTask | undefined {
    const row = this.db.prepare(`SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE id = ?`).get(id) as
      TaskRow | undefined;
    return row === undefined ? undefined : toTask(row);
  }

  latestTask(environmentId: string, kind: TaskKind, status?: TaskStatus): WorkerTask | undefined {
    const row = (
      status === undefined
        ? this.db
            .prepare(
              `SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE environment_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`,
            )
            .get(environmentId, kind)
        : this.db
            .prepare(
              `SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE environment_id = ? AND kind = ? AND status = ? ORDER BY id DESC LIMIT 1`,
            )
            .get(environmentId, kind, status)
    ) as TaskRow | undefined;
    return row === undefined ? undefined : toTask(row);
  }

  /** The latest task of a kind that was created before task `before`. */
  private latestTaskBefore(
    environmentId: string,
    kind: TaskKind,
    before: number,
  ): WorkerTask | undefined {
    const row = this.db
      .prepare(
        `SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE environment_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1`,
      )
      .get(environmentId, kind, before) as TaskRow | undefined;
    return row === undefined ? undefined : toTask(row);
  }

  runningTasks(): WorkerTask[] {
    return (
      this.db
        .prepare(`SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE status = 'running' ORDER BY id`)
        .all() as TaskRow[]
    ).map(toTask);
  }

  /** Factory threads, not setup threads, running on a worker or with a launch T3 has not answered. */
  runningFactoryThreads(environmentId: string): number {
    return this.options.events
      .busy()
      .filter((busy) => busy.environmentId === environmentId && busy.kind !== "setup").length;
  }

  /** Each worker with its latest tasks and whether it can take factory threads. */
  views(): WorkerView[] {
    return this.workers().map((worker) => this.view(worker));
  }

  view(worker: Worker): WorkerView {
    const id = worker.environmentId;
    const tasks = this.latestTasks(id);
    const states = this.instanceStates(worker, tasks);
    const { claude, codex } = states;
    const runnable = this.runnableProviders(id, states);
    const jobs = this.jobProviders(runnable);
    // Only the providers the coding jobs use hold a worker back. A job the owner left on its
    // default follows the one provider a worker runs, so the factory runs on one alone.
    const needed = PROVIDERS.filter((provider) => Object.values(jobs).includes(provider));
    // Each problem as the owner reads it, and as it reads while Hephaestus repairs it.
    const faults = needed.flatMap((provider) => {
      const check = worker.instances[provider];
      const name = PROVIDER_LABELS[provider];
      if (check === undefined) return [];
      const state = !check.exists ? "missing" : !check.enabled ? "disabled" : undefined;
      if (state !== undefined) {
        const text = `${name} is ${state} on this worker`;
        return [{ owner: `${text}; deploy again.`, repairing: `${text}.` }];
      }
      if (check.problem === null) return [];
      const text = `${name}: ${check.problem}`;
      return [{ owner: text, repairing: text }];
    });
    const problems = faults.map((fault) => fault.owner);
    const desired = this.desired();
    let blocker: string | undefined;
    // Steps Hephaestus takes on its own; everything else waits for the owner.
    let automatic = false;
    if (!worker.enabled) blocker = "Not marked as a worker.";
    else if (desired === undefined) blocker = "No config version is deployed yet.";
    else if (tasks.deploy?.status === "running") {
      blocker = "A deploy is running.";
      automatic = true;
    } else if (this.deployThreadRunning(id)) {
      blocker = "An earlier deploy thread is still running; waiting for it to end.";
      automatic = true;
    } else if (tasks.deploy?.status === "failed") {
      blocker = `The last deploy failed: ${taskReason(tasks.deploy)}`;
    } else if (worker.deployedVersion !== desired.version || worker.deployedSha !== desired.sha) {
      blocker =
        this.runningFactoryThreads(id) > 0
          ? `Waiting for running factory threads to finish before deploying version ${String(desired.version)}.`
          : `Deploy version ${String(desired.version)}.`;
      automatic = true;
    } else if (this.redeployDue(worker)) {
      blocker = "Due for its periodic redeploy, which refreshes the factory skill settings.";
      automatic = true;
    } else if (this.clonedSinceDeploy(id)) {
      blocker =
        "A project with skills of its own was cloned here since its last deploy; deploying again installs them.";
      automatic = true;
    } else if (this.repairDue(worker, needed)) {
      blocker = `${faults.map((fault) => fault.repairing).join(" ")} Hephaestus deploys again to repair it.`;
      automatic = true;
    } else if (problems.length > 0) blocker = problems.join(" ");
    else {
      const unsignedAll = needed.filter(
        (provider) => states[provider] !== "signed-in" && states[provider] !== "limited",
      );
      // A provider a job names comes first: once it signs in, a job left on its default
      // follows it, so it may be the only one needed.
      const named = this.namedProviders();
      const unsigned = unsignedAll.find((provider) => named.includes(provider)) ?? unsignedAll[0];
      // A limited provider whose jobs all have a backup signed in here holds nothing back,
      // since the jobs' threads start on or move to that backup.
      const factory = this.options.store.settings.current()?.document.factory ?? DEFAULT_FACTORY;
      const covered = (provider: Provider): boolean =>
        (Object.keys(jobs) as FactoryJob[])
          .filter((job) => jobs[job] === provider)
          .every((job) => {
            const backup = jobBackup(factory, job);
            return (
              backup !== undefined &&
              backup.provider !== provider &&
              states[backup.provider] === "signed-in"
            );
          });
      const limited = needed.find(
        (provider) => states[provider] === "limited" && !covered(provider),
      );
      if (unsigned !== undefined) {
        const name = PROVIDER_LABELS[unsigned];
        automatic =
          states[unsigned] === "checking" && tasks[`${unsigned}-sign-in`]?.status !== "running";
        // With nothing signed in, no sign-in under way, and no job tied to a provider, either
        // provider makes the worker ready.
        const either =
          runnable.length === 0 &&
          named.length === 0 &&
          !PROVIDERS.some((provider) => tasks[`${provider}-sign-in`]?.status === "running");
        blocker = automatic
          ? `Checking ${name}'s sign-in.`
          : either
            ? "Sign in Claude or Codex. The factory needs at least one provider."
            : `Sign in ${name}.`;
      } else if (limited !== undefined) {
        const task = tasks[`test-${limited}`];
        const when = task === undefined ? "soon" : `at ${utcMinute(limitRecheckAt(task))}`;
        blocker =
          `${PROVIDER_LABELS[limited]} reached its provider's usage limit, so its check could not run. Hephaestus checks again ${when}. ${typeof task?.detail.reason === "string" ? task.detail.reason : ""}`.trim();
        automatic = true;
      }
    }
    // A sign-in waiting on the owner's token or device code is theirs even while it runs.
    const signingIn = needed.some((provider) => tasks[`${provider}-sign-in`]?.status === "running");
    const ownerStep = worker.enabled && (signingIn || (blocker !== undefined && !automatic));
    return {
      ...worker,
      tasks,
      claude,
      codex,
      runnable,
      jobs,
      ready: blocker === undefined,
      blocker,
      ownerStep,
    };
  }

  /** The latest task of each kind on a worker. */
  private latestTasks(
    environmentId: string,
    before?: number,
  ): Partial<Record<TaskKind, WorkerTask>> {
    const tasks: Partial<Record<TaskKind, WorkerTask>> = {};
    for (const kind of TASK_KINDS) {
      const task =
        before === undefined
          ? this.latestTask(environmentId, kind)
          : this.latestTaskBefore(environmentId, kind, before);
      if (task !== undefined) tasks[kind] = task;
    }
    return tasks;
  }

  /** What each factory instance on a worker is known to be. */
  private instanceStates(
    worker: Worker,
    tasks: Partial<Record<TaskKind, WorkerTask>>,
  ): Record<Provider, InstanceState> {
    const id = worker.environmentId;
    // A test proves a sign-in only if it started after the deploy and the sign-in now in place.
    const deployed = this.latestTask(id, "deploy", "succeeded");
    const state = (provider: Provider): InstanceState => {
      const [signIn, test]: [TaskKind, TaskKind] =
        provider === "claude" ? ["claude-sign-in", "test-claude"] : ["codex-sign-in", "test-codex"];
      const check = worker.instances[provider];
      if (check?.exists === false) return "missing";
      if (check?.enabled === false) return "disabled";
      if (tasks[signIn]?.status === "running" || tasks[test]?.status === "running") {
        return "checking";
      }
      const signedIn = this.latestTask(id, signIn, "succeeded");
      const result = tasks[test];
      if (result === undefined) return "unknown";
      if (!certifies(result, [deployed, signedIn])) return "unknown";
      if (result.status !== "succeeded") {
        return result.detail.limited === true ? "limited" : "signed-out";
      }
      // T3 saying the instance lost its sign-in after the test outranks the test.
      if (check?.authenticated === false && check.seq > (result.doneSeq ?? 0)) return "signed-out";
      return "signed-in";
    };
    return { claude: state("claude"), codex: state("codex") };
  }

  /** Workers that may take a new factory thread. */
  readyWorkers(): WorkerView[] {
    return this.views().filter((view) => view.ready);
  }

  /**
   * Publishes a version to the config repo, marks it deployed, applies it to
   * the factory Hermes root, and deploys it to every worker that is not
   * running factory threads; the others follow when their threads finish.
   */
  deployVersion(id: number): Promise<{ sha: string; hermesError?: string }> {
    return this.serialized(async () => {
      const repo = this.options.configRepo();
      if (repo === undefined) throw new Error("Name the private config repo first.");
      const version = this.options.store.get(id);
      if (version.state === "approved") {
        // Checked before pushing anything, so a stale version publishes nothing.
        this.options.store.assertDeployable(id);
      } else if (version.state !== "deployed") {
        throw new Error(`Version ${String(id)} is ${version.state}; approve it first.`);
      }
      const desired = this.desired();
      if (version.state === "deployed" && desired?.version === id) {
        // Deploying the current version again sends its saved target, even if the repo setting
        // changed, and retries applying it to the factory Hermes root.
        const hermesError = await this.syncHermes();
        await this.reconcileNow(true);
        return hermesError === undefined ? { sha: desired.sha } : { sha: desired.sha, hermesError };
      }
      await repo.ensureRemote();
      const sha = await repo.publish(id, version.document);
      // The version's state and the rollout target change together, so a crash cannot split them.
      transaction(this.db, () => {
        if (this.options.store.get(id).state === "approved") this.options.store.markDeployed(id);
        const current = this.desired();
        if (current === undefined || id >= current.version) {
          const target: DesiredDeploy = { version: id, sha, tag: repo.tagFor(id), url: repo.url };
          setMeta(this.db, DESIRED_KEY, JSON.stringify(target));
        }
      });
      const hermesError = await this.syncHermes();
      await this.reconcileNow(true);
      return hermesError === undefined ? { sha } : { sha, hermesError };
    });
  }

  /** Applies the current version to the factory Hermes root again, after any deploy under way. */
  resyncHermes(): Promise<string | undefined> {
    return this.serialized(() => this.syncHermes());
  }

  private async syncHermes(): Promise<string | undefined> {
    try {
      await this.options.syncHermes?.();
      return undefined;
    } catch (error) {
      console.error("Applying the version to the factory Hermes root failed", error);
      return errorText(error);
    }
  }

  /** Publishing, rollouts, and reconciliation run one at a time, so none acts on a stale target. */
  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.deploying.then(work, work);
    this.deploying = next.catch(() => undefined);
    return next;
  }

  /**
   * Whether a thread T3 is still running on the worker last ran a deploy, such as a deploy that
   * timed out here.
   */
  private deployThreadRunning(environmentId: string): boolean {
    const running = this.options.events.running(environmentId, "setup");
    const kinds = this.lastKinds(environmentId, running);
    return running.some((threadId) => kinds.get(threadId) === "deploy");
  }

  /** The kind of the latest task that ran in each of the threads; a thread no task names has none. */
  private lastKinds(environmentId: string, threadIds: readonly string[]): Map<string, TaskKind> {
    if (threadIds.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT w.thread_id AS threadId, w.kind FROM worker_tasks w
         WHERE w.environment_id = ? AND w.thread_id IN (SELECT value FROM json_each(?))
           AND w.id = (SELECT MAX(n.id) FROM worker_tasks n
             WHERE n.environment_id = w.environment_id AND n.thread_id = w.thread_id)`,
      )
      .all(environmentId, JSON.stringify(threadIds)) as { threadId: string; kind: TaskKind }[];
    return new Map(rows.map((row) => [row.threadId, row.kind]));
  }

  /**
   * Whether the worker cloned a project that loads skills of its own after its last successful
   * deploy started. The deploy puts the hook in each clone that links those skills into a
   * thread's worktree, so a later clone has none until the next deploy.
   */
  private clonedSinceDeploy(environmentId: string): boolean {
    const last = this.latestTask(environmentId, "deploy", "succeeded");
    return (
      this.db
        .prepare(
          "SELECT 1 FROM worker_projects WHERE environment_id = ? AND skills_cloned_at >= ? LIMIT 1",
        )
        .get(environmentId, last?.createdAt ?? "") !== undefined
    );
  }

  /**
   * Whether T3 reports a factory instance missing, disabled, or broken that no deploy has tried
   * to repair since the instance last worked. A deploy writes the instances again, which fixes
   * one whose settings were changed after it, such as a home folder that no longer exists. An
   * instance still broken after a deploy that saw it broken is left to the owner, so a problem a
   * deploy cannot fix starts no loop.
   */
  private repairDue(worker: Worker, needed: readonly Provider[]): boolean {
    const last = this.latestTask(worker.environmentId, "deploy");
    const tried = Array.isArray(last?.detail.repair) ? (last.detail.repair as unknown[]) : [];
    // An instance no coding job uses stops nothing, so it starts no repair either.
    return broken(worker).some(
      (provider) =>
        needed.includes(provider) &&
        (!tried.includes(provider) ||
          (last?.createdSeq ?? 0) < (worker.instances[provider]?.healthySeq ?? 0)),
    );
  }

  private redeployDue(worker: Worker): boolean {
    const last = this.latestTask(worker.environmentId, "deploy", "succeeded");
    return last !== undefined && this.now().getTime() - Date.parse(last.updatedAt) >= REDEPLOY_MS;
  }

  /** Starts a deploy of the desired version on one worker, at the owner's request. */
  deploy(environmentId: string): Promise<WorkerTask> {
    return this.serialized(async () => {
      const desired = this.desired();
      if (desired === undefined) throw new Error("Deploy a version from Config first.");
      const running = this.replaceHeldDeploy(this.latestTask(environmentId, "deploy"));
      if (running?.status === "running") return running;
      if (this.deployThreadRunning(environmentId)) {
        throw new Error(
          "An earlier deploy thread is still running on this worker; wait for it to end.",
        );
      }
      const threads = this.runningFactoryThreads(environmentId);
      if (threads > 0) {
        throw new Error(
          `${String(threads)} factory threads are running on this worker. It deploys when they finish, so they keep the version they started with.`,
        );
      }
      const task = await this.startDeploy(environmentId, desired);
      if (task === undefined) {
        throw new Error(
          "T3 lists a deploy thread still running on this worker; wait for it to end.",
        );
      }
      return task;
    });
  }

  /**
   * Starts a deploy unless T3 lists a thread running on the worker, under a title a deploy runs
   * under, whose latest task was a deploy, or that no task names, such as one whose launch reply
   * never reached Hephaestus.
   */
  private async startDeploy(
    environmentId: string,
    desired: DesiredDeploy,
    scheduled = false,
  ): Promise<WorkerTask | undefined> {
    // Only these titles, so an owner's own thread that names Hephaestus holds nothing back.
    const titles = [DEPLOY_THREAD_TITLE, ...Object.values(SETUP_THREAD_TITLES)];
    const list = this.options.activeThreads;
    const listed =
      list === undefined
        ? []
        : await Promise.all(titles.map((title) => list(environmentId, title)));
    const active = [...new Set(listed.flat())];
    const kinds = this.lastKinds(environmentId, active);
    const deploying = active.some((threadId) => (kinds.get(threadId) ?? "deploy") === "deploy");
    if (deploying) return undefined;
    const worker = this.worker(environmentId);
    const repair = worker === undefined ? [] : broken(worker);
    return this.start(
      environmentId,
      "deploy",
      deployMessage(desired.version, desired.sha, desired.url, desired.tag),
      { version: desired.version, sha: desired.sha },
      { ...(repair.length === 0 ? {} : { repair }), ...(scheduled ? { scheduled: true } : {}) },
    );
  }

  /**
   * Ends a timed redeploy a pause holds unsent, so a deploy the owner starts runs in its place
   * instead of waiting for resume behind it; any other deploy is given back as it is.
   */
  private replaceHeldDeploy(task: WorkerTask | undefined): WorkerTask | undefined {
    if (
      task?.status !== "running" ||
      task.threadId !== null ||
      task.detail.scheduled !== true ||
      !this.paused() ||
      this.setup.turnOf(task.clientRequestId) !== undefined ||
      this.options.events.launch(task.clientRequestId) !== undefined
    ) {
      return task;
    }
    this.fail(task, "a deploy the owner started took its place");
    return this.task(task.id);
  }

  /**
   * Deploys the desired version to each enabled worker that does not run it,
   * once its factory threads have finished. A failed deploy is retried after
   * a wait, and a worker is deployed again every few hours, except while the
   * factory is paused.
   */
  private reconcile(): Promise<void> {
    return this.serialized(() => this.reconcileNow(false));
  }

  private async reconcileNow(now: boolean): Promise<void> {
    const paused = !now && this.paused();
    for (const { environmentId } of this.workers()) {
      // The target and the worker are read again for each launch.
      const desired = this.desired();
      const worker = this.worker(environmentId);
      if (desired === undefined || worker === undefined || !worker.enabled) continue;
      const current =
        worker.deployedVersion === desired.version && worker.deployedSha === desired.sha;
      const queued = this.latestTask(environmentId, "deploy");
      // A version the owner deploys is not held, so it takes a held timed redeploy's place.
      const last = now || !current ? this.replaceHeldDeploy(queued) : queued;
      if (last?.status === "running" || this.deployThreadRunning(environmentId)) continue;
      if (this.runningFactoryThreads(environmentId) > 0) continue;
      // A version the owner deployed still rolls out; only the timed redeploys and repairs wait.
      if (current && paused) continue;
      const age = last === undefined ? Infinity : this.now().getTime() - Date.parse(last.updatedAt);
      if (
        current &&
        last?.status === "succeeded" &&
        age < REDEPLOY_MS &&
        !this.clonedSinceDeploy(environmentId) &&
        !this.repairDue(worker, this.neededProviders(worker))
      ) {
        continue;
      }
      // A held redeploy just replaced is no failed deploy to wait out.
      if (!now && last?.status === "failed" && last === queued && age < DEPLOY_RETRY_MS) continue;
      await this.startDeploy(environmentId, desired, current && !now);
    }
  }

  startClaudeSignIn(environmentId: string): Promise<WorkerTask> {
    return this.startOnce(environmentId, "claude-sign-in", claudeSignInMessage());
  }

  startCodexSignIn(environmentId: string): Promise<WorkerTask> {
    return this.startOnce(environmentId, "codex-sign-in", codexSignInMessage());
  }

  /**
   * Starts a test turn on both factory instances. One no coding job uses is tested too, so the
   * Models page can tell which providers the workers can run.
   */
  async startTests(environmentId: string, scheduled = false): Promise<void> {
    const detail = scheduled ? { scheduled: true } : {};
    await this.startOnce(environmentId, "test-claude", testTurnMessage(), detail);
    await this.startOnce(environmentId, "test-codex", testTurnMessage(), detail);
  }

  /**
   * Starts a thread that reads the usage of the worker's own Claude and Codex sign-ins, when the
   * last read is older than WORKER_USAGE_MS or came before a deploy or sign-in that finished
   * since. A worker not deployed, or with a deploy, sign-in, or read under way, waits, and so
   * does every worker while the factory is paused.
   */
  async startUsageRead(environmentId: string): Promise<void> {
    if (this.paused()) return;
    const worker = this.worker(environmentId);
    if (worker?.enabled !== true || worker.deployedVersion === null) return;
    const busy = (["deploy", "claude-sign-in", "codex-sign-in", "usage"] as const).some(
      (kind) => this.latestTask(environmentId, kind)?.status === "running",
    );
    if (busy || this.deployThreadRunning(environmentId)) return;
    const last = this.latestTask(environmentId, "usage");
    const since = (["deploy", "claude-sign-in", "codex-sign-in"] as const).map((kind) =>
      this.latestTask(environmentId, kind, "succeeded"),
    );
    if (
      last !== undefined &&
      this.now().getTime() - Date.parse(last.createdAt) < WORKER_USAGE_MS &&
      certifies(last, since)
    ) {
      return;
    }
    const model = launchModel(testModel(this.config(), "claude"), "claude").model;
    await this.start(environmentId, "usage", usageReadMessage(model), {});
  }

  /** The latest finished usage read of the worker's own sign-ins, or undefined before its first. */
  usageRead(environmentId: string): WorkerUsage | undefined {
    const row = this.db
      .prepare(
        `SELECT ${TASK_COLUMNS} FROM worker_tasks WHERE environment_id = ? AND kind = 'usage' AND status != 'running' ORDER BY id DESC LIMIT 1`,
      )
      .get(environmentId) as TaskRow | undefined;
    if (row === undefined) return undefined;
    const task = toTask(row);
    if (task.status === "succeeded") return task.detail.reads as WorkerUsage;
    const read = {
      at: task.updatedAt,
      error: `the usage read on the worker failed: ${taskReason(task)}`,
    };
    return { claude: read, codex: read };
  }

  /** Starts a cleanup thread on a worker; uninstall waits for it and calls {@link finish}. */
  startCleanup(environmentId: string): Promise<WorkerTask> {
    return this.start(environmentId, "cleanup", cleanupMessage(), {});
  }

  private async startOnce(
    environmentId: string,
    kind: TaskKind,
    message: string,
    detail: Record<string, unknown> = {},
  ): Promise<WorkerTask> {
    const running = this.latestTask(environmentId, kind);
    if (running?.status === "running") return running;
    return this.start(environmentId, kind, message, {}, detail);
  }

  private async start(
    environmentId: string,
    kind: TaskKind,
    message: string,
    extra: { version?: number; sha?: string },
    detail: Record<string, unknown> = {},
  ): Promise<WorkerTask> {
    const at = this.now().toISOString();
    // The task and its request id go in before T3 is called, so a lost reply can be replayed.
    const id = this.db
      .prepare(
        `INSERT INTO worker_tasks (environment_id, kind, client_request_id, message, version, sha,
             status, detail, created_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
      )
      .run(
        environmentId,
        kind,
        `hephaestus-${kind}-${randomUUID()}`,
        message,
        extra.version ?? null,
        extra.sha ?? null,
        JSON.stringify(detail),
        this.nextSeq(),
        at,
        at,
      ).lastInsertRowid;
    // Checked as the job would be sent, so one queued as a pause began waits for resume.
    if (!(this.paused() && scheduledJob(kind, detail))) await this.launch(id);
    const task = this.task(id);
    if (task === undefined) throw new Error(`Worker task ${String(id)} vanished.`);
    return task;
  }

  /**
   * Launches the task's thread. A replay uses the same request id, which T3
   * answers with the thread it already started, if any.
   */
  private async launch(id: number): Promise<void> {
    const row = this.db
      .prepare(
        "SELECT environment_id, kind, client_request_id, message, version FROM worker_tasks WHERE id = ?",
      )
      .get(id) as
      | (Pick<TaskRow, "environment_id" | "kind" | "client_request_id" | "version"> & {
          message: string;
        })
      | undefined;
    if (row === undefined) return;
    const { environment_id: environmentId, kind, client_request_id: clientRequestId } = row;
    const config = this.config();
    const choice =
      kind === "test-claude"
        ? {
            providerInstanceId: FACTORY_CLAUDE,
            ...launchModel(testModel(config, "claude"), "claude"),
          }
        : kind === "test-codex"
          ? {
              providerInstanceId: FACTORY_CODEX,
              ...launchModel(testModel(config, "codex"), "codex"),
            }
          : this.setupChoice(environmentId, kind, config, id);
    if (choice === undefined) {
      this.update(id, { status: "failed", detail: { reason: NO_SETUP_INSTANCE } });
      return;
    }
    const configVersion = row.version ?? this.desired()?.version ?? 0;
    const provider = PROVIDERS.find(
      (each) => FACTORY_INSTANCES[each] === choice.providerInstanceId,
    );
    if (TURN_KINDS.has(kind) && provider !== undefined) {
      let outcome;
      try {
        outcome = await this.setup.run({
          environmentId,
          providerInstanceId: choice.providerInstanceId,
          title: SETUP_THREAD_TITLES[provider],
          model: choice.model,
          ...(choice.options === undefined ? {} : { options: choice.options }),
          message: row.message,
          clientRequestId,
          configVersion,
          // Asked again as the message goes, since a pause can land while T3 moves the thread.
          held: () => this.paused() && scheduledJob(kind, this.task(id)?.detail ?? {}),
        });
      } catch (error) {
        console.error(`Running ${kind} on ${environmentId} got no reply from T3`, error);
        return;
      }
      if ("threadId" in outcome) this.update(id, { threadId: outcome.threadId });
      else if ("refused" in outcome) {
        this.update(id, {
          status: "failed",
          detail: { reason: `T3 would not start the thread: ${outcome.refused}` },
        });
      }
      return;
    }
    const title = OWN_THREAD_TITLES[kind] ?? SETUP_TITLE;
    try {
      const threadId = await this.options.threads.launch(
        {
          environmentId,
          title,
          providerInstanceId: choice.providerInstanceId,
          model: choice.model,
          ...(choice.options === undefined ? {} : { options: choice.options }),
          runtimeMode: "full-access",
          message: row.message,
          clientRequestId,
        },
        { configVersion, taskId: null, kind: "setup" },
      );
      this.update(id, { threadId });
    } catch (error) {
      // A refused launch is final; a lost reply is replayed on a later tick.
      if (this.options.events.launch(clientRequestId)?.status === "failed") {
        this.update(id, {
          status: "failed",
          detail: { reason: `T3 would not start the thread: ${errorText(error)}` },
        });
      } else {
        console.error(`Starting ${kind} on ${environmentId} got no reply from T3`, error);
      }
    }
  }

  /**
   * Where a setup thread runs: the worker's factory instance of `setupProvider`, on the
   * Housekeeping model when Housekeeping names that provider, or else the model its test turn
   * runs. With no factory instance to run on, only a bootstrap thread runs on the owner's
   * Housekeeping instance, and any other is undefined, so it fails instead.
   */
  private setupChoice(
    environmentId: string,
    kind: TaskKind,
    config: FactoryConfig,
    taskId: number,
  ):
    | {
        providerInstanceId: string;
        model: string;
        options?: { id: string; value: string | boolean }[];
      }
    | undefined {
    const housekeeping = config.factory.setup;
    const own = providerOfInstance(housekeeping.instanceId);
    const worker = this.worker(environmentId);
    const provider =
      worker === undefined ? undefined : this.setupProvider(worker, kind, own, taskId);
    if (provider === undefined) {
      return this.bootstrap(environmentId, kind)
        ? { providerInstanceId: housekeeping.instanceId, ...launchModel(housekeeping, own) }
        : undefined;
    }
    const choice = provider === own ? housekeeping : testModel(config, provider);
    return { providerInstanceId: FACTORY_INSTANCES[provider], ...launchModel(choice, provider) };
  }

  /**
   * Whether a setup thread is one of the two a worker runs before it has a factory instance that
   * can run anything: the first deploy, which writes the factory instances, and a sign-in before
   * either factory provider was ever signed in there. Only these may use the owner's instance.
   */
  private bootstrap(environmentId: string, kind: TaskKind): boolean {
    if (kind === "deploy")
      return this.latestTask(environmentId, "deploy", "succeeded") === undefined;
    if (kind !== "claude-sign-in" && kind !== "codex-sign-in") return false;
    return PROVIDERS.every((provider) => !this.everSignedIn(environmentId, provider));
  }

  /** Whether a provider's factory instance was ever signed in on the worker. */
  private everSignedIn(environmentId: string, provider: Provider): boolean {
    return (
      this.latestTask(environmentId, `${provider}-sign-in`, "succeeded") !== undefined ||
      this.latestTask(environmentId, `test-${provider}`, "succeeded") !== undefined
    );
  }

  /**
   * The factory provider a setup thread on the worker runs on, among those ever signed in there:
   * a passed test turn first, then one with no known fault, then one whose last test turn failed
   * but that T3 has reported present, signed in, and working since, then one on its usage limit.
   * A fault T3 reports after the last passed test rules a provider out. A sign-in thread prefers
   * the other provider, since it rewrites its own provider's login, and a cleanup prefers Claude,
   * since it signs Codex out. Ties go to Housekeeping's provider. The states leave out the task
   * being launched, so every setup kind sees the same ones. Undefined when no provider qualifies.
   */
  private setupProvider(
    worker: Worker,
    kind: TaskKind,
    preferred: Provider | undefined,
    taskId: number,
  ): Provider | undefined {
    const id = worker.environmentId;
    const tasks = this.latestTasks(id, taskId);
    const states = this.instanceStates(worker, tasks);
    const rank = (provider: Provider): number | undefined => {
      const state = states[provider];
      if (state !== "signed-in" && !this.everSignedIn(id, provider)) return undefined;
      const check = worker.instances[provider];
      const newer = check !== undefined && check.seq > (tasks[`test-${provider}`]?.doneSeq ?? 0);
      const fault = check !== undefined && (isBroken(check) || !check.authenticated);
      if (fault && (state !== "signed-in" || newer)) return undefined;
      if (state === "signed-out" && !newer) return undefined;
      const base =
        state === "signed-in" ? 0 : state === "signed-out" ? 2 : state === "limited" ? 3 : 1;
      const avoid =
        kind === `${provider}-sign-in` || (kind === "cleanup" && provider === "codex") ? 4 : 0;
      return base + avoid;
    };
    let best: { provider: Provider; rank: number } | undefined;
    for (const provider of preferred === undefined
      ? PROVIDERS
      : [preferred, ...PROVIDERS.filter((each) => each !== preferred)]) {
      const value = rank(provider);
      if (value !== undefined && (best === undefined || value < best.rank)) {
        best = { provider, rank: value };
      }
    }
    return best?.provider;
  }

  /**
   * The provider each coding job runs on a worker that runs `runnable`, as the deployed config
   * sets it. Before any config exists, the jobs keep their defaults.
   */
  private jobProviders(runnable: readonly Provider[]): Record<FactoryJob, Provider> {
    const factory = this.options.store.settings.current()?.document.factory ?? DEFAULT_FACTORY;
    return {
      implement: jobProvider(factory, "implement", runnable),
      review: jobProvider(factory, "review", runnable),
    };
  }

  /** The providers whose instances must work for a worker to be ready. */
  private neededProviders(worker: Worker): Provider[] {
    const tasks = this.latestTasks(worker.environmentId);
    const runnable = this.runnableProviders(
      worker.environmentId,
      this.instanceStates(worker, tasks),
    );
    const jobs = this.jobProviders(runnable);
    return PROVIDERS.filter((provider) => Object.values(jobs).includes(provider));
  }

  /**
   * The providers a worker runs, which the coding jobs left on their defaults follow: those
   * signed in now, counting a check stopped by a usage limit, and those ever signed in there. A
   * provider that was signed in and lost it is still one the owner uses, so the worker asks for
   * it again instead of moving its jobs to the other provider.
   */
  private runnableProviders(
    environmentId: string,
    states: Record<Provider, InstanceState>,
  ): Provider[] {
    return PROVIDERS.filter(
      (provider) =>
        states[provider] === "signed-in" ||
        states[provider] === "limited" ||
        this.everSignedIn(environmentId, provider),
    );
  }

  /** The providers the config ties a job to by name. */
  private namedProviders(): Provider[] {
    const version = this.options.store.settings.current();
    return version === undefined ? [] : namedProviders(version.document.factory);
  }

  private config(): FactoryConfig {
    const version = this.options.store.settings.current();
    if (version === undefined) throw new Error("There is no config version.");
    return version.document;
  }

  /**
   * Changes a task. A task that ends lets its setup thread take the next turn, or, with
   * `retire`, leaves the next job a fresh thread, as after a turn that hung or hit a limit.
   */
  private update(
    id: number,
    fields: {
      threadId?: string;
      status?: TaskStatus;
      detail?: Record<string, unknown>;
      retire?: boolean;
    },
  ): void {
    const task = this.task(id);
    if (task === undefined) return;
    const ends =
      fields.status !== undefined && fields.status !== "running" && task.status === "running";
    if (ends) this.setup.end(task.clientRequestId, fields.retire === true);
    const status = fields.status ?? task.status;
    // A settled task is never launched again, so its script is dropped.
    this.db
      .prepare(
        `UPDATE worker_tasks SET thread_id = ?, status = ?, detail = ?, done_seq = ?, updated_at = ?,
           message = CASE WHEN ? = 'running' THEN message ELSE '' END WHERE id = ?`,
      )
      .run(
        fields.threadId ?? task.threadId,
        status,
        JSON.stringify(fields.detail ?? task.detail),
        ends ? this.nextSeq() : task.doneSeq,
        this.now().toISOString(),
        status,
        id,
      );
  }

  /** The next position in the sequence that orders tasks and checks. */
  private nextSeq(): number {
    return transaction(this.db, () => {
      const next = Number(getMeta(this.db, "worker_seq") ?? "0") + 1;
      setMeta(this.db, "worker_seq", String(next));
      return next;
    });
  }

  private fail(task: WorkerTask, reason: string, retire = false): void {
    const current = this.task(task.id) ?? task;
    this.update(task.id, { status: "failed", detail: { ...current.detail, reason }, retire });
  }

  /** Moves running tasks forward, deploys where needed, and checks the factory instances. */
  async tick(): Promise<void> {
    for (const task of this.runningTasks()) {
      await this.advance(task);
    }
    await this.reconcile();
    await this.checkInstances();
    // Both start threads on Hephaestus's own schedule, which a pause holds until resume.
    if (this.paused()) return;
    await this.recheckLimited();
    await this.removeWorktrees();
  }

  private paused(): boolean {
    return this.options.pause?.paused() === true;
  }

  /**
   * Starts a thread on each worker that removes the worktrees and local branches of its done and
   * abandoned tasks whose threads are all settled. Escalated and parked tasks keep theirs.
   */
  private async removeWorktrees(): Promise<void> {
    for (const worker of this.workers()) {
      const { environmentId, home } = worker;
      if (!worker.enabled || home === null) continue;
      const last = this.latestTask(environmentId, "worktrees");
      if (last !== undefined && this.now().getTime() - Date.parse(last.createdAt) < WORKTREES_MS) {
        continue;
      }
      const cleanups: (WorktreeCleanup & { taskId: number })[] = [];
      for (const task of this.tasks.finishedWorktrees(environmentId, WORKTREES_PER_THREAD)) {
        const ref = /^factory\/([A-Za-z0-9._-]+?)(?:-retry-\d+)?$/.exec(task.branch)?.[1];
        if (ref === undefined) {
          this.tasks.worktreesRemoved(task.id, `its branch ${task.branch} is not a factory branch`);
          continue;
        }
        cleanups.push({
          taskId: task.id,
          clone: `${home}/.hephaestus/projects/${task.repo.replace("/", "__")}`,
          ref,
          head: task.headSha,
        });
      }
      if (cleanups.length === 0) continue;
      await this.start(
        environmentId,
        "worktrees",
        worktreesMessage(cleanups),
        {},
        { tasks: cleanups.map(({ taskId, ref }) => ({ taskId, ref })) },
      );
    }
  }

  /**
   * Records what a worktree cleanup did for each of its tasks. A task whose removal a git failure
   * stopped goes behind the tasks not tried yet, and one the cleanup did not report stays as it was;
   * both are left for a later cleanup, until git has failed WORKTREE_ATTEMPTS times.
   */
  private recordWorktrees(task: WorkerTask, text: string): boolean {
    const result = parseWorktrees(text);
    const label = this.worker(task.environmentId)?.label ?? task.environmentId;
    const entries = (task.detail.tasks ?? []) as { taskId: number; ref: string }[];
    for (const { taskId, ref } of entries) {
      let kept = result.kept[ref];
      const failure = result.retry[ref];
      if (kept === undefined && failure !== undefined) {
        const failures = this.tasks.worktreesFailed(taskId);
        if (failures >= WORKTREE_ATTEMPTS) {
          kept = `git failed ${String(failures)} times, last with: ${failure}`;
        } else {
          console.warn(
            `Removing the worktree of task ${String(taskId)} on ${label} failed, and runs again later: ${failure}`,
          );
        }
      }
      if (kept !== undefined) {
        this.tasks.worktreesRemoved(taskId, kept);
        console.warn(`Kept the worktree of task ${String(taskId)} on ${label}: ${kept}`);
        this.tasks.notify(
          `Kept the worktree of task ${String(taskId)} on ${label}: ${kept}. Remove it by hand once nothing in it is needed.`,
          taskId,
        );
      } else if (result.removed.includes(ref)) {
        this.tasks.worktreesRemoved(taskId, null);
      }
    }
    return result.done;
  }

  /**
   * Records a sign-in check that hit a usage limit, which says nothing about
   * the sign-in; it runs again once the limit may have reset. A check that
   * began before a deploy or sign-in finished certifies neither, so it runs
   * again now.
   */
  private async failLimited(task: WorkerTask, limit: string): Promise<void> {
    const now = this.now().getTime();
    const fallback = new Date(now + LIMIT_RECHECK_MS).toISOString();
    // Settled before T3 is read, so a pass that overlaps this one finds the check no longer running.
    // T3 may wake a thread snoozed on the limit and run the turn again, so it takes no more.
    this.update(task.id, {
      status: "failed",
      detail: {
        ...task.detail,
        reason: `the provider's usage limit: ${limit}`,
        limited: true,
        recheckAt: fallback,
      },
      retire: true,
    });
    const reset = await this.limitReset(task);
    const latest = this.task(task.id);
    if (reset !== undefined && latest?.detail.recheckAt === fallback) {
      this.update(task.id, {
        detail: {
          ...latest.detail,
          recheckAt: new Date(Math.max(reset + LIMIT_GRACE_MS, now)).toISOString(),
        },
      });
    }
    const signIn = task.kind === "test-claude" ? "claude-sign-in" : "codex-sign-in";
    const after = [
      this.latestTask(task.environmentId, "deploy", "succeeded"),
      this.latestTask(task.environmentId, signIn, "succeeded"),
    ];
    if (!certifies(task, after)) {
      const scheduled = task.detail.scheduled === true ? { scheduled: true } : {};
      await this.startOnce(task.environmentId, task.kind, testTurnMessage(), scheduled);
    }
  }

  /** When the usage limit a check hit resets, as the time T3 wakes the snoozed thread; undefined when T3 has none. */
  private async limitReset(task: WorkerTask): Promise<number | undefined> {
    if (task.threadId === null) return undefined;
    try {
      const state = await this.options.t3.threadState(task.environmentId, task.threadId);
      const reset = state.snoozedUntil === null ? Number.NaN : Date.parse(state.snoozedUntil);
      return Number.isFinite(reset) ? reset : undefined;
    } catch (error) {
      console.error(`Reading check thread ${task.threadId} after its usage limit failed`, error);
      return undefined;
    }
  }

  /** Runs a sign-in check again once a check that hit a usage limit is due. */
  private async recheckLimited(): Promise<void> {
    const at = this.now().getTime();
    const enabled = this.db
      .prepare("SELECT environment_id FROM workers WHERE enabled = 1 ORDER BY label")
      .all() as { environment_id: string }[];
    for (const { environment_id: environmentId } of enabled) {
      // Not over a deploy or sign-in, whose own checks follow when they finish.
      const busy = (["deploy", "claude-sign-in", "codex-sign-in"] as const).some(
        (kind) => this.latestTask(environmentId, kind)?.status === "running",
      );
      if (busy || this.deployThreadRunning(environmentId)) continue;
      for (const kind of ["test-claude", "test-codex"] as const) {
        const task = this.latestTask(environmentId, kind);
        if (task?.status !== "failed" || task.detail.limited !== true) continue;
        if (at < limitRecheckAt(task)) continue;
        await this.startOnce(environmentId, kind, testTurnMessage(), { scheduled: true });
      }
    }
  }

  private async advance(task: WorkerTask): Promise<void> {
    if (task.threadId === null) {
      const turn = this.setup.turnOf(task.clientRequestId);
      const launch = this.options.events.launch(task.clientRequestId);
      if (turn?.sent === true && turn.threadId !== null) {
        this.update(task.id, { threadId: turn.threadId });
      } else if (turn === undefined && launch === undefined) {
        // A job Hephaestus queued on its own schedule stays unsent through a pause, and its wait
        // for the setup thread counts again from resume, so resuming does not fail it.
        if (this.paused() && scheduledJob(task.kind, task.detail)) {
          this.update(task.id, { detail: { ...task.detail, waitFrom: this.now().toISOString() } });
          return;
        }
        const waitFrom =
          typeof task.detail.waitFrom === "string" ? task.detail.waitFrom : undefined;
        const waited = this.now().getTime() - Date.parse(waitFrom ?? task.createdAt);
        // Nothing was sent: the job waits for its setup thread to finish another turn. A check
        // that never ran says nothing about the sign-in, so it waits, as the turn ahead of it ends.
        const check = task.kind === "test-claude" || task.kind === "test-codex";
        if (!check && waited > TIMEOUTS[task.kind]) {
          this.fail(task, "its setup thread stayed busy with other jobs; try again");
        } else await this.launch(task.id);
      } else if (turn === undefined && launch?.status === "launched" && launch.threadId !== null) {
        this.update(task.id, { threadId: launch.threadId });
      } else if (turn === undefined && launch?.status === "failed") {
        this.fail(task, "T3 would not start the thread");
      } else if (this.paused() && scheduledJob(task.kind, task.detail)) {
        // A send or launch whose reply was lost is not tried again while paused; the touch keeps
        // its tries and its grace counting from resume.
        this.update(task.id, { detail: { ...task.detail, waitFrom: this.now().toISOString() } });
      } else if (this.now().getTime() - Date.parse(task.updatedAt) > LAUNCH_GRACE_MS) {
        const attempts = typeof task.detail.attempts === "number" ? task.detail.attempts : 1;
        if (attempts >= LAUNCH_ATTEMPTS) {
          this.fail(task, "T3 did not answer the launch; check the worker's link", true);
        } else {
          this.update(task.id, { detail: { ...task.detail, attempts: attempts + 1 } });
          await this.launch(task.id);
        }
      }
      return;
    }
    // A turn's run time counts from when it was sent, not from its wait for the setup thread.
    const sentAt = this.setup.turnOf(task.clientRequestId)?.sentAt ?? task.createdAt;
    const running = this.now().getTime() - Date.parse(sentAt);
    const thread = this.options.events.thread(task.environmentId, task.threadId);
    if (thread === undefined) {
      if (running > TIMEOUTS[task.kind]) this.fail(task, "it took too long; try again", true);
      return;
    }
    const items = this.setup.items(task.clientRequestId, task.environmentId, task.threadId);
    if (task.kind === "codex-sign-in" && task.detail.code === undefined) {
      const device = parseDeviceCode(items);
      if (device !== undefined) this.update(task.id, { detail: { ...task.detail, ...device } });
    }
    if (!this.setup.ended(task.clientRequestId, thread)) {
      if (running > TIMEOUTS[task.kind]) this.fail(task, "it took too long; try again", true);
      return;
    }
    await this.finish(task, thread.status, finalMessage(items) ?? "", usageLimit(items));
  }

  /** Records a task's outcome from its thread's final status and message. */
  async finish(task: WorkerTask, status: string, text: string, limit?: string): Promise<void> {
    const current = this.task(task.id) ?? task;
    if (current.status !== "running") return;
    const succeed = (detail: Record<string, unknown> = {}): void => {
      this.update(task.id, { status: "succeeded", detail: { ...current.detail, ...detail } });
    };
    if (status !== "completed") {
      if (limit !== undefined && (task.kind === "test-claude" || task.kind === "test-codex")) {
        await this.failLimited(current, limit);
        return;
      }
      this.fail(task, `the thread ended ${status}`, true);
      return;
    }
    if (task.kind === "deploy" || task.kind === "usage") this.recordFacts(task.environmentId, text);
    switch (task.kind) {
      case "deploy": {
        const result = parseDeploy(text);
        if ("failure" in result) {
          this.fail(task, result.failure);
          return;
        }
        if (result.version !== task.version || result.head !== task.sha) {
          this.fail(
            task,
            `the worker reported version ${String(result.version)} at ${result.head}, not version ${String(task.version)} at ${String(task.sha)}`,
          );
          return;
        }
        this.db
          .prepare(
            "UPDATE workers SET deployed_version = ?, deployed_sha = ?, home = ?, instance_problem = NULL, checked_at = NULL, updated_at = ? WHERE environment_id = ?",
          )
          .run(
            result.version,
            result.head,
            result.home,
            this.now().toISOString(),
            task.environmentId,
          );
        succeed({ instances: result.instances });
        // A provider session started before the deploy may not see the instances it wrote.
        this.setup.retireInstances(task.environmentId, [FACTORY_CLAUDE, FACTORY_CODEX]);
        // A deploy can add or repair the instances, so their sign-in is checked again.
        // The checks after a timed redeploy are part of it, so a pause holds them too.
        await this.startTests(task.environmentId, task.detail.scheduled === true);
        return;
      }
      case "claude-sign-in":
        if (!text.includes("TOKEN-SET")) {
          this.fail(task, /TOKEN-FAILED (.+)/.exec(text)?.[1] ?? "the token was not stored");
          return;
        }
        succeed();
        // A session started before the token was stored does not see it, so the check starts fresh.
        this.setup.retireInstances(task.environmentId, [FACTORY_CLAUDE]);
        await this.startOnce(task.environmentId, "test-claude", testTurnMessage());
        return;
      case "codex-sign-in":
        if (!text.includes("CODEX-SIGNED-IN")) {
          this.fail(task, "the device login was not approved in time");
          return;
        }
        succeed();
        this.setup.retireInstances(task.environmentId, [FACTORY_CODEX]);
        await this.startOnce(task.environmentId, "test-codex", testTurnMessage());
        return;
      case "test-claude":
      case "test-codex":
        if (text.includes(TEST_REPLY)) {
          succeed();
          this.db
            .prepare("UPDATE workers SET checked_at = NULL WHERE environment_id = ?")
            .run(task.environmentId);
          // A test that began before a deploy or sign-in finished certifies neither; run a fresh one.
          const signIn = task.kind === "test-claude" ? "claude-sign-in" : "codex-sign-in";
          const after = [
            this.latestTask(task.environmentId, "deploy", "succeeded"),
            this.latestTask(task.environmentId, signIn, "succeeded"),
          ];
          if (!certifies(current, after)) {
            await this.startOnce(task.environmentId, task.kind, testTurnMessage());
          }
        } else if (limitText(text) !== undefined) {
          // Some providers report their limit as a reply in a completed thread.
          await this.failLimited(current, limitText(text) ?? "");
        } else
          this.fail(
            task,
            text.trim() === "" ? "no reply" : `replied: ${text.trim().slice(0, 200)}`,
          );
        return;
      case "usage":
        succeed({ reads: parseUsageRead(text, this.now().toISOString()) });
        return;
      case "worktrees":
        if (this.recordWorktrees(current, text)) succeed();
        else this.fail(task, "the worktree cleanup did not report its end");
        return;
      case "cleanup": {
        const result = /CLEANED (instances=\S+ hephaestus=removed)/.exec(text)?.[1];
        if (result !== undefined) succeed({ result });
        else
          this.fail(
            task,
            /CLEANUP-FAILED (.+)/.exec(text)?.[1] ?? "the cleanup did not report success",
          );
        return;
      }
    }
  }

  /**
   * Asks T3 which provider instances each set-up worker has. A missing or
   * broken factory instance makes the worker not ready until a deploy or a
   * sign-in fixes it.
   */
  private async checkInstances(): Promise<void> {
    const probe = this.options.instances;
    if (probe === undefined) return;
    const at = this.now();
    for (const row of this.db
      .prepare("SELECT * FROM workers WHERE enabled = 1 AND deployed_version IS NOT NULL")
      .all() as WorkerRow[]) {
      if (row.checked_at !== null && at.getTime() - Date.parse(row.checked_at) < INSTANCE_CHECK_MS)
        continue;
      const deploy = this.latestTask(row.environment_id, "deploy");
      if (deploy?.status === "running") continue;
      let reports: InstanceReport[] | undefined;
      try {
        reports = await probe(row.environment_id);
      } catch (error) {
        console.error(`Checking the provider instances on ${row.label} failed`, error);
        continue;
      }
      // A worker whose T3 does not offer the provider list keeps what the last check found.
      if (reports === undefined) continue;
      // A deploy or another check while T3 answered makes this answer stale.
      const now = this.db
        .prepare("SELECT * FROM workers WHERE environment_id = ?")
        .get(row.environment_id) as WorkerRow | undefined;
      if (
        now === undefined ||
        now.checked_at !== row.checked_at ||
        // A passed test turn clears checked_at, but a newer check always writes new seqs here.
        now.instance_problem !== row.instance_problem ||
        this.latestTask(row.environment_id, "deploy")?.id !== deploy?.id
      ) {
        continue;
      }
      const previous = toWorker(now).instances;
      const checks: Partial<Record<Provider, InstanceCheck>> = {};
      for (const [provider, id] of [
        ["claude", FACTORY_CLAUDE],
        ["codex", FACTORY_CODEX],
      ] as const) {
        const report = reports.find((candidate) => candidate.providerInstanceId === id);
        const constraints = report?.constraints ?? [];
        // Quoted text is a path or a value, such as a home folder named login-test, not the reason.
        const reason = (text: string): string => text.replace(/"[^"]*"/g, '""');
        const auth = constraints.filter((text) => /authenticat|log ?in/i.test(reason(text)));
        const disabled = constraints.filter((text) => /disabled/i.test(reason(text)));
        const other = constraints.filter(
          (text) => !auth.includes(text) && !disabled.includes(text),
        );
        const seq = this.nextSeq();
        const check: InstanceCheck = {
          exists: report !== undefined,
          enabled: disabled.length === 0,
          authenticated: auth.length === 0,
          problem: other.length === 0 ? null : other.join(" "),
          at: at.toISOString(),
          seq,
        };
        const working = !isBroken(check) && check.authenticated;
        const healthySeq = working ? seq : previous[provider]?.healthySeq;
        checks[provider] = healthySeq === undefined ? check : { ...check, healthySeq };
      }
      const problem = JSON.stringify(checks);
      this.db
        .prepare("UPDATE workers SET instance_problem = ?, checked_at = ? WHERE environment_id = ?")
        .run(problem, at.toISOString(), row.environment_id);
    }
  }
}

/** Whether T3 reports the instance missing, disabled, or with a problem, which a deploy may fix. */
function isBroken(check: InstanceCheck): boolean {
  return !check.exists || !check.enabled || check.problem !== null;
}

/** The factory instances T3 last reported broken on the worker. */
function broken(worker: Worker): Provider[] {
  return (["claude", "codex"] as const).filter((provider) => {
    const check = worker.instances[provider];
    return check !== undefined && isBroken(check);
  });
}

/** Whether a test started after every task it must follow had finished. */
function certifies(test: WorkerTask, after: (WorkerTask | undefined)[]): boolean {
  return after.every((task) => task === undefined || test.createdSeq > (task.doneSeq ?? 0));
}

/** The reason a task gave for failing, or `fallback`. */
export function taskReason(task: WorkerTask | undefined, fallback = "unknown"): string {
  const reason = task?.detail.reason;
  return typeof reason === "string" ? reason : fallback;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** When a check that hit a usage limit runs again; a check recorded without a time waits LIMIT_RECHECK_MS. */
function limitRecheckAt(task: WorkerTask): number {
  const at = typeof task.detail.recheckAt === "string" ? Date.parse(task.detail.recheckAt) : NaN;
  return Number.isFinite(at) ? at : Date.parse(task.updatedAt) + LIMIT_RECHECK_MS;
}
