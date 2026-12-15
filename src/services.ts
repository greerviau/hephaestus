import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "./store.js";
import { type Config, installPrefix } from "./config.js";
import { ROLE_NAMES } from "./config/document.js";
import { SecretsFile } from "./config/secrets.js";
import type { ConfigStore, ConfigVersion } from "./config/store.js";
import { GitHub } from "./factory/github.js";
import { Intake } from "./factory/intake.js";
import { LeadRuns } from "./factory/lead-runs.js";
import { FactoryMcp } from "./factory/mcp.js";
import { FactoryPause } from "./factory/pause.js";
import { Pipeline } from "./factory/pipeline.js";
import { ScheduledReports } from "./factory/reports.js";
import { Screener } from "./factory/screener.js";
import { AuditRuns, Audits } from "./factory/audit.js";
import { FactoryProjects } from "./factory/projects.js";
import { ScriptProposals } from "./factory/script-proposals.js";
import { Suggestions } from "./factory/suggestions.js";
import { TaskStore } from "./factory/tasks.js";
import { UsageMonitor, claudeReader, codexReader } from "./factory/usage.js";
import { FactoryBoard } from "./hermes/board.js";
import { chatCacheDirs } from "./hermes/cache.js";
import { hermesRunner } from "./hermes/cli.js";
import { pauseMarker } from "./hermes/profiles.js";
import { mcpTokenSecret, syncFactoryHermes } from "./hermes/setup.js";
import type { Messaging } from "./messaging.js";
import { getMeta } from "./meta.js";
import { GATEWAY_SERVICE_NAME, type Paths } from "./paths.js";
import { SystemdUserService } from "./service.js";
import { T3Adapter } from "./t3/adapter.js";
import {
  T3Credentials,
  mintPairingCode,
  revokeSessions,
  signIn,
  t3ClientName,
  t3Runner,
} from "./t3/auth.js";
import { T3Connection } from "./t3/connection.js";
import type { ThreadEvents } from "./t3/events.js";
import { findExecutable, resolveT3Origin } from "./t3/origin.js";
import { FactoryThreads } from "./t3/threads.js";
import { ConfigRepo } from "./workers/config-repo.js";
import { WorkerManager } from "./workers/manager.js";

export const CONFIG_REPO_KEY = "config_repo";

/** A signed-in connection to this host's T3, through its outside MCP server. */
export function t3Client(
  paths: Paths,
  config: Config,
): { connection: T3Connection; t3: T3Adapter } {
  const clientName = t3ClientName(config.instanceId);
  const runT3 = t3Runner(config.t3Path, config.t3Home);
  // Resolved on every connect, so a T3 restart on another port is picked up.
  const origin = (): string => resolveT3Origin(process.env, paths.home, config.t3Home);
  const credentials = new T3Credentials(new SecretsFile(paths.secrets), async () => {
    // Each sign-in replaces the last one, so old sessions do not pile up in T3.
    await revokeSessions(runT3, clientName);
    return signIn(origin(), clientName, await mintPairingCode(runT3, clientName));
  });
  const connection = new T3Connection(() => `${origin()}/mcp`, credentials);
  return { connection, t3: new T3Adapter(connection) };
}

/** Intake, the pipeline, and the MCP server for the factory profiles. */
export function factoryEngine(
  db: Database,
  paths: Paths,
  config: Config,
  store: ConfigStore,
  t3: T3Adapter,
  events: ThreadEvents,
  workers: WorkerManager,
  /** The chat bots, which the service sets up after the engine. */
  chat: { messaging?: Messaging | undefined },
): {
  intake: Intake;
  pipeline: Pipeline;
  tasks: TaskStore;
  mcp: FactoryMcp;
  github: GitHub;
  reports: ScheduledReports;
  usage: UsageMonitor;
  suggestions: Suggestions;
  audits: Audits;
  leadRuns: LeadRuns;
  scripts: ScriptProposals;
} {
  const ghPath = config.ghPath ?? findExecutable("gh", process.env.PATH) ?? "gh";
  const github = new GitHub(ghPath);
  const tasks = new TaskStore(db);
  const hermesPath = config.hermesPath;
  // The board exists once `hermes sync` or a deploy has set the factory root up.
  const board = (): FactoryBoard | undefined =>
    hermesPath !== undefined && existsSync(paths.hermes)
      ? new FactoryBoard({ root: paths.hermes, run: hermesRunner(hermesPath, paths.hermes) })
      : undefined;
  const deployed = (): ConfigVersion | undefined => store.settings.deployed();
  // Intake abandons through the pipeline, which is built after it, and a pause change reaches it.
  const late: { pipeline?: Pipeline } = {};
  const pause = factoryPause(db, store, paths, () => {
    void late.pipeline?.followPause().catch((error: unknown) => {
      console.error("Holding the lead's board tasks for a pause failed", error);
    });
  });
  const usage = new UsageMonitor({
    config: () => deployed()?.document,
    readers: { claude: claudeReader(), codex: codexReader() },
    workers: () => workers.workers().filter((worker) => worker.enabled),
    workerReads: {
      read: (environmentId) => workers.usageRead(environmentId),
      start: (environmentId) => workers.startUsageRead(environmentId),
    },
  });
  const intake = new Intake({
    db,
    tasks,
    github,
    pause,
    config: () => deployed()?.document,
    board,
    abandon: (taskId, reason) =>
      late.pipeline?.abandonUnstarted(taskId, reason) ?? Promise.resolve(),
  });
  const pipeline = new Pipeline({
    db,
    tasks,
    github,
    workers,
    t3,
    threads: new FactoryThreads(t3, events),
    events,
    config: () => deployed(),
    install: config.instanceId,
    board,
    usage,
    pause,
  });
  late.pipeline = pipeline;
  const secrets = new SecretsFile(paths.secrets);
  const reports = new ScheduledReports({ db });
  const mcp = new FactoryMcp({
    db,
    tasks,
    intake,
    pipeline,
    store,
    events,
    deploy: (id) => workers.deployVersion(id),
    environments: () => t3.environments(),
    tokens: () =>
      Object.fromEntries(ROLE_NAMES.map((role) => [role, secrets.get(mcpTokenSecret(role))])),
    // Hermes caches the files a chat sends under the profile's home.
    attachmentRoots: (role) => chatCacheDirs(join(paths.hermes, "profiles", role)),
    projectDocs: github,
    issues: github,
    pulls: github,
    projectCode: github,
    changeHistory: github,
    reports,
    chatTokens: (platform) => chat.messaging?.credentials(platform)?.token,
  });
  const suggestions = new Suggestions({
    db,
    intake,
    github,
    screener: new Screener({ db, tasks, intake }),
    config: () => deployed()?.document,
    pause,
    // A deploy, or the sync after an update that added the role, creates the screener's profile.
    hermes: () =>
      hermesPath !== undefined && existsSync(join(paths.hermes, "profiles", "screener"))
        ? hermesRunner(hermesPath, paths.hermes)
        : undefined,
  });
  const audits = new Audits({
    db,
    runs: new AuditRuns({ db }),
    intake,
    config: () => deployed()?.document,
    pause,
    projects: new FactoryProjects(() => deployed()?.document.projects),
    // A deploy, or the sync after an update that added the role, creates the auditor's profile.
    hermes: () =>
      hermesPath !== undefined && existsSync(join(paths.hermes, "profiles", "auditor"))
        ? hermesRunner(hermesPath, paths.hermes)
        : undefined,
  });
  const leadRuns = new LeadRuns({
    db,
    tasks,
    // The Hermes board's dispatcher runs the lead while the board exists, so Hephaestus starts
    // lead runs only once there is none.
    hermes: () =>
      hermesPath !== undefined &&
      board() === undefined &&
      existsSync(join(paths.hermes, "profiles", "lead"))
        ? hermesRunner(hermesPath, paths.hermes)
        : undefined,
    pipeline,
    pause,
  });
  // Runs still open belong to a Hephaestus that stopped during them.
  suggestions.recover();
  audits.recover();
  leadRuns.recover();
  const scripts = new ScriptProposals({ db, tasks, events, intake });
  return {
    intake,
    pipeline,
    tasks,
    mcp,
    github,
    reports,
    usage,
    suggestions,
    audits,
    leadRuns,
    scripts,
  };
}

/** The factory's pause and each project's own, as the deployed config names the projects. */
function factoryPause(
  db: Database,
  store: ConfigStore,
  paths: Paths,
  changed?: () => void,
): FactoryPause {
  return new FactoryPause({
    db,
    projects: () => store.settings.deployed()?.document.projects,
    marker: pauseMarker(paths.hermes),
    ...(changed === undefined ? {} : { changed }),
  });
}

/** The worker manager the service and uninstall share. */
export function workerManager(
  db: Database,
  paths: Paths,
  config: Config,
  store: ConfigStore,
  t3: T3Adapter,
  events: ThreadEvents,
): WorkerManager {
  const gitPath = config.gitPath ?? findExecutable("git", process.env.PATH) ?? "git";
  const ghPath = config.ghPath ?? findExecutable("gh", process.env.PATH) ?? "gh";
  const hermesPath = config.hermesPath;
  const pause = factoryPause(db, store, paths);
  return new WorkerManager({
    db,
    store,
    pause,
    t3,
    threads: new FactoryThreads(t3, events),
    events,
    configRepo: () => {
      const slug = getMeta(db, CONFIG_REPO_KEY);
      return slug === undefined
        ? undefined
        : new ConfigRepo(
            // One clone per repo, so a new repo never gets another repo's history.
            join(paths.root, "config-repo", slug.replace("/", "__")),
            slug,
            gitPath,
            ghPath,
            `${installPrefix(config.instanceId)}-`,
          );
    },
    instances: (environmentId) => t3.instances(environmentId),
    activeThreads: (environmentId, title) => t3.activeThreads(environmentId, title),
    ...(hermesPath === undefined
      ? {}
      : {
          syncHermes: () => {
            const gatewayUnitPath = join(dirname(config.unitPath), GATEWAY_SERVICE_NAME);
            return syncFactoryHermes({
              paths,
              store,
              db,
              secrets: new SecretsFile(paths.secrets),
              hermesPath,
              run: hermesRunner(hermesPath, paths.hermes),
              service: new SystemdUserService(gatewayUnitPath),
              gatewayUnitPath,
              mcpUrl: `http://127.0.0.1:${String(config.port + 1)}/mcp`,
              pause,
            });
          },
        }),
  });
}
