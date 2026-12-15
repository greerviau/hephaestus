import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { readConfig } from "./config.js";
import { backupLoop } from "./config/backup.js";
import { metricsSettings } from "./config/metrics.js";
import { deployedResourceAlerts } from "./config/resource-alerts.js";
import { offerStarterSkills } from "./config/starter-skills.js";
import { ConfigStore } from "./config/store.js";
import { ROLE_NAMES } from "./config/document.js";
import { analytics } from "./factory/analytics.js";
import { plotData } from "./factory/plot.js";
import type { Intake } from "./factory/intake.js";
import type { Pipeline } from "./factory/pipeline.js";
import { PullRequestEvidence } from "./factory/pr-evidence.js";
import type { ScheduledReports } from "./factory/reports.js";
import type { Suggestions } from "./factory/suggestions.js";
import type { Audits } from "./factory/audit.js";
import type { LeadRuns } from "./factory/lead-runs.js";
import { USAGE_POLL_MS, type UsageMonitor } from "./factory/usage.js";
import { hermesRunner } from "./hermes/cli.js";
import { FactoryProfiles } from "./hermes/profiles.js";
import { FactoryModel, spawnLogin } from "./hermes/factory-model.js";
import { hermesModel } from "./hermes/model.js";
import { PLUGIN_NAME } from "./hermes/plugin.js";
import { applyShippedInstructions } from "./hermes/setup.js";
import { readHost, readServices } from "./host-health.js";
import { type Loop, LoopRunner } from "./loops.js";
import { Messaging, proposalAlerts } from "./messaging.js";
import { getMeta, setMeta } from "./meta.js";
import { MetricsSampler, SAMPLER_TICK_MS, readSamples, readSamplesFor } from "./metrics.js";
import { GATEWAY_SERVICE_NAME, type Paths } from "./paths.js";
import { RequestThreads } from "./request-threads.js";
import { ResourceAlerts } from "./resource-alerts.js";
import { SelfUpdate } from "./self-update.js";
import { createDashboardServer } from "./server.js";
import { SystemdUserService, runCommand } from "./service.js";
import { CONFIG_REPO_KEY, factoryEngine, t3Client, workerManager } from "./services.js";
import { CHECKPOINT_INTERVAL_MS, checkpoint, openStore } from "./store.js";
import { ThreadEvents } from "./t3/events.js";
import { ThreadFollower } from "./t3/follower.js";
import { cachedEnvironments } from "./t3/origin.js";
import { FactoryThreads } from "./t3/threads.js";
import { checkoutOf, shellCommand, updateLocked } from "./update.js";
import { UpdateBranchSetting, updateBranchOf } from "./update-branch.js";
import { VersionCheck, gitIn } from "./version-check.js";
import { dashboardRoutes } from "./web/dashboard.js";
import { BackgroundDeploys } from "./web/deploys.js";
import type { FactoryPages } from "./web/factory.js";
import { shellSource } from "./web/shell.js";
import { workersRoutes } from "./web/workers.js";
import { workerAlerts } from "./workers/alerts.js";
import type { WorkerManager } from "./workers/manager.js";

/** What the service's loops run. */
export interface LoopParts {
  sampler: Pick<MetricsSampler, "tick">;
  /** Absent when Hephaestus has no Hermes. */
  applyShipped?: (() => Promise<unknown>) | undefined;
  /** Absent when Hephaestus has no Hermes. */
  cronPause?: (() => Promise<unknown>) | undefined;
  offerStarters: () => void;
  versionCheck: Pick<VersionCheck, "refresh">;
  usage: Pick<UsageMonitor, "poll">;
  pipeline: Pick<Pipeline, "tick">;
  intake: Pick<Intake, "poll">;
  suggestions: Pick<Suggestions, "sweep">;
  audits: Pick<Audits, "tick">;
  leadRuns: Pick<LeadRuns, "tick">;
  resourceAlerts: Pick<ResourceAlerts, "check">;
  workers: Pick<WorkerManager, "tick">;
  reports: Pick<ScheduledReports, "tick">;
  /** Absent when no chat is set up. */
  messaging?: Pick<Messaging, "sendAlerts"> | undefined;
  requests?: Pick<RequestThreads, "tick"> | undefined;
  backups: { store: ConfigStore; dir: string };
  checkpoint: () => Promise<unknown>;
}

/** Every loop the service runs. */
export function serviceLoops(parts: LoopParts): Loop[] {
  const { applyShipped, cronPause, messaging, requests } = parts;
  return [
    {
      failure: "Sampling resource use failed",
      every: SAMPLER_TICK_MS,
      now: true,
      pass: () => {
        parts.sampler.tick();
      },
    },
    // A build that ships new role instructions brings them to the factory Hermes root at once,
    // and a failed sync is tried again.
    ...(applyShipped === undefined
      ? []
      : [
          {
            failure: "Applying the shipped role instructions failed",
            every: 5 * 60_000,
            now: true,
            pass: applyShipped,
          },
        ]),
    // The roles' cron jobs, such as the improver's nightly run, follow the factory's pause.
    ...(cronPause === undefined
      ? []
      : [
          {
            failure: "Pausing or resuming the factory's Hermes cron jobs failed",
            every: 20_000,
            now: true,
            pass: cronPause,
          },
        ]),
    // An update that ships new starter skills offers them in Settings, on the Versions tab, and a draft that a
    // deploy left behind is offered again on the deployed version.
    {
      failure: "Offering the starter skills failed",
      every: 5 * 60_000,
      now: true,
      pass: parts.offerStarters,
    },
    {
      failure: "Checking for an update failed",
      every: 5 * 60_000,
      now: true,
      pass: () => parts.versionCheck.refresh(),
    },
    {
      failure: "Reading provider usage failed",
      every: USAGE_POLL_MS,
      now: true,
      pass: () => parts.usage.poll(),
    },
    { failure: "Advancing tasks failed", every: 20_000, pass: () => parts.pipeline.tick() },
    {
      failure: "Suggesting verdicts for issues that wait on Triage failed",
      every: 120_000,
      pass: async () => {
        try {
          await parts.intake.poll();
        } catch (error) {
          console.error("Reading factory project issues failed", error);
        }
        await parts.suggestions.sweep();
      },
    },
    { failure: "Running audits failed", every: 60_000, pass: () => parts.audits.tick() },
    {
      failure: "Starting lead runs failed",
      every: 20_000,
      pass: () => {
        parts.leadRuns.tick();
      },
    },
    {
      failure: "Checking the host and worker resources failed",
      every: 60_000,
      pass: () => {
        parts.resourceAlerts.check();
      },
    },
    { failure: "Advancing worker tasks failed", every: 5_000, pass: () => parts.workers.tick() },
    {
      failure: "Posting scheduled reports failed",
      every: 30_000,
      pass: () => parts.reports.tick(),
    },
    ...(messaging === undefined
      ? []
      : [{ failure: "Sending alerts failed", every: 20_000, pass: () => messaging.sendAlerts() }]),
    ...(requests === undefined
      ? []
      : [
          {
            failure: "Posting request progress failed",
            every: 30_000,
            pass: () => requests.tick(),
          },
        ]),
    backupLoop(parts.backups.store, parts.backups.dir),
    {
      failure: "Checkpointing the state database failed",
      every: CHECKPOINT_INTERVAL_MS,
      pass: parts.checkpoint,
    },
  ];
}

/** Runs the dashboard and the service's loops until SIGTERM or SIGINT. `cliPath` is the CLI the service runs. */
export async function serve(paths: Paths, cliPath: string): Promise<number> {
  const config = readConfig(paths.config);
  const db = openStore(paths.state);
  const store = new ConfigStore(db);
  // Settings that versions held before the settings store keep their values.
  store.settings.adopt();
  mkdirSync(paths.backups, { recursive: true, mode: 0o700 });
  const { connection, t3 } = t3Client(paths, config);
  const environments = cachedEnvironments(t3, 30_000);
  const events = new ThreadEvents(db);
  const following = new AbortController();
  const follower = new ThreadFollower(t3, events).run(following.signal);
  // A launch whose reply a crash or restart cut off is adopted or failed now. A replay that
  // starts meanwhile is safe: it looks for the thread itself, and a failure is recorded only
  // on a launch nothing has touched since it was read.
  void new FactoryThreads(t3, events).reconcile().catch((error: unknown) => {
    console.error("Reconciling unanswered launches failed", error);
  });
  const workers = workerManager(db, paths, config, store, t3, events);
  const chat: { messaging?: Messaging | undefined } = {};
  const engine = factoryEngine(db, paths, config, store, t3, events, workers, chat);
  const hermesPath = config.hermesPath;
  // The commit this service runs, and whether the update branch has more, for the sidebar.
  const updateCommand = shellCommand([process.execPath, cliPath, "update"]);
  const checkoutGit = gitIn(checkoutOf(cliPath), config.gitPath ?? "git");
  const versionCheck = new VersionCheck({
    exec: checkoutGit,
    branch: () => updateBranchOf(db),
  });
  const updateBranch = new UpdateBranchSetting({
    db,
    exec: checkoutGit,
    changed: () => versionCheck.refresh(),
  });
  const mcpServer = engine.mcp.listen(config.port + 1);
  const metricSettings = (): ReturnType<typeof metricsSettings> =>
    metricsSettings(store.settings.deployed()?.document.factory.metrics);
  const sampler = new MetricsSampler({
    db,
    host: () => readHost({ path: homedir() }),
    settings: metricSettings,
  });
  const resourceAlerts = new ResourceAlerts({
    db,
    tasks: engine.tasks,
    thresholds: () => deployedResourceAlerts(store.settings),
    host: () => readHost({ path: homedir() }),
  });
  const messaging =
    hermesPath === undefined
      ? undefined
      : new Messaging({
          root: paths.hermes,
          run: hermesRunner(hermesPath, paths.hermes),
          gateway: new SystemdUserService(join(dirname(config.unitPath), GATEWAY_SERVICE_NAME)),
          db,
          tasks: engine.tasks,
          dashboardUrl: () => dashboardUrl(config.host, config.port),
          extraAlerts: () => [
            ...proposalAlerts(store.draftProposals(), engine.scripts.waiting()),
            ...workerAlerts(workers.views()),
          ],
        });
  chat.messaging = messaging;
  const factoryModel =
    messaging === undefined || hermesPath === undefined
      ? undefined
      : new FactoryModel({
          // A deploy installs the plugin, then creates the profiles it writes to.
          ready: () =>
            existsSync(join(paths.hermes, "plugins", PLUGIN_NAME, "__init__.py")) &&
            ROLE_NAMES.every((role) => existsSync(join(paths.hermes, "profiles", role))),
          run: hermesRunner(hermesPath, paths.hermes),
          restartGateway: () => messaging.restart(),
          startLogin: spawnLogin(hermesPath, paths.hermes),
        });
  if (messaging !== undefined) {
    engine.reports.setSender((platform, chat, text, attachments) =>
      messaging.sendTo(platform, chat, text, attachments),
    );
  }
  const requests =
    messaging === undefined
      ? undefined
      : new RequestThreads({
          db,
          install: config.instanceId,
          tasks: engine.tasks,
          messaging,
          github: engine.github,
          dashboardUrl: () => dashboardUrl(config.host, config.port),
        });
  const cronJobs =
    hermesPath === undefined
      ? undefined
      : new FactoryProfiles(
          { root: paths.hermes, run: hermesRunner(hermesPath, paths.hermes) },
          db,
          engine.pipeline.pause,
        );
  const loops = new LoopRunner();
  for (const loop of serviceLoops({
    sampler,
    applyShipped:
      hermesPath === undefined
        ? undefined
        : () =>
            applyShippedInstructions({
              db,
              store,
              hermesRoot: paths.hermes,
              sync: () => workers.resyncHermes(),
            }),
    cronPause: cronJobs === undefined ? undefined : () => cronJobs.applyPause(),
    offerStarters: () => {
      offerStarterSkills({ db, store });
    },
    versionCheck,
    usage: engine.usage,
    pipeline: engine.pipeline,
    intake: engine.intake,
    suggestions: engine.suggestions,
    audits: engine.audits,
    leadRuns: engine.leadRuns,
    resourceAlerts,
    workers,
    reports: engine.reports,
    messaging,
    requests,
    backups: { store, dir: paths.backups },
    checkpoint: () => checkpoint(db),
  })) {
    loops.start(loop);
  }
  const pages: FactoryPages = {
    // Update runs as a unit of its own, so it outlives this service's restart.
    updater: new SelfUpdate({
      run: runCommand,
      node: process.execPath,
      cli: cliPath,
      logPath: join(paths.root, "update.log"),
      path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    }),
    updating: () => updateLocked(paths.updateLock),
    updateBranch,
    checkForUpdates: () => versionCheck.check(),
    version: () => {
      const state = versionCheck.state();
      return state === undefined ? undefined : { ...state, command: updateCommand };
    },
    tasks: engine.tasks,
    intake: engine.intake,
    suggestions: engine.suggestions,
    audits: engine.audits,
    scripts: engine.scripts,
    pipeline: engine.pipeline,
    usage: engine.usage,
    reports: engine.reports,
    events,
    mcp: engine.mcp,
    store,
    analytics: (query) => analytics(db, query),
    plot: (spec) => plotData(db, spec),
    metrics: {
      settings: metricSettings,
      samples: (source, since, until) => readSamples(db, source, since, until),
      samplesFor: (sources, since, until) => readSamplesFor(db, sources, since, until),
    },
    host: () => readHost({ path: homedir() }),
    services: () => readServices(),
    workers,
    environments,
    deploys: new BackgroundDeploys((id) => workers.deployVersion(id)),
    github: engine.github,
    evidence: new PullRequestEvidence({ github: engine.github }),
    configRepo: () => getMeta(db, CONFIG_REPO_KEY),
    setConfigRepo: (slug) => {
      setMeta(db, CONFIG_REPO_KEY, slug);
    },
    hermesModel: () => hermesDefaultModel(paths.hermes),
    ...(messaging === undefined ? {} : { messaging }),
    ...(factoryModel === undefined ? {} : { model: factoryModel }),
  };
  const server = createDashboardServer({
    db,
    instanceId: config.instanceId,
    shell: shellSource(pages),
    routes: [
      ...dashboardRoutes(pages),
      ...workersRoutes({
        source: environments,
        workers: { manager: workers },
        usage: pages.usage,
        host: pages.host,
        services: pages.services,
        metrics: pages.metrics,
        thresholds: () => deployedResourceAlerts(store.settings),
      }),
    ],
  });
  server.listen(config.port, config.host, () => {
    console.log(`Dashboard listening on ${config.host}:${String(config.port)}`);
  });
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  const passes = loops.stop();
  await new Promise((resolve) => mcpServer.close(resolve));
  following.abort();
  // Closing the connection fails calls still waiting on T3, so shutdown does not wait for them,
  // and a pass waiting on T3 ends soon after.
  await connection.close();
  await follower;
  // Passes and lead runs write to the database until they end.
  await passes;
  await engine.leadRuns.idle();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  return 0;
}

/**
 * The model the factory Hermes roles run, for the setup checklist: the root's
 * default model, while every profile that exists names a model too. A
 * profile without one gets the root's at the next deploy.
 */
function hermesDefaultModel(hermesHome: string): string | undefined {
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const model = hermesModel(read(join(hermesHome, "config.yaml")));
  if (model === undefined) return undefined;
  for (const role of ROLE_NAMES) {
    const path = join(hermesHome, "profiles", role, "config.yaml");
    if (existsSync(path) && hermesModel(read(path)) === undefined) return undefined;
  }
  return model;
}

/**
 * The dashboard's address for links in alerts: the host's first LAN address
 * when the dashboard listens on every interface, since a phone cannot reach
 * 0.0.0.0 or localhost.
 */
function dashboardUrl(host: string, port: number): string {
  let address = host;
  if (host === "0.0.0.0" || host === "::") {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry !== undefined && entry.family === "IPv4" && !entry.internal);
    address = lan?.address ?? "localhost";
  }
  return `http://${address}:${String(port)}/`;
}
