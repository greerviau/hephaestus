#!/usr/bin/env node
import { checkoutOf, lockUpdate, serviceProgram, update } from "./update.js";
import { updateBranchOf } from "./update-branch.js";
import { runSync } from "./exec.js";
import { X509Certificate } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_PORT, readConfig } from "./config.js";
import { resolveRoots } from "./baseline.js";
import { serve } from "./serve.js";
import { t3Client, workerManager } from "./services.js";
import { importSkill } from "./config/defaults.js";
import { ConfigStore } from "./config/store.js";
import { AlreadyInstalledError, install, installedUnitPath, uninstall } from "./install.js";
import { GATEWAY_SERVICE_NAME, resolvePaths } from "./paths.js";
import { readPassword } from "./prompt.js";
import { waitForDashboard } from "./ready.js";
import { SystemdUserService } from "./service.js";
import { hermesRunner } from "./hermes/cli.js";
import { openStore } from "./store.js";
import { revokeSessions, t3Runner, t3ClientName } from "./t3/auth.js";
import { ThreadEvents } from "./t3/events.js";
import { findExecutable } from "./t3/origin.js";
import { SecretsFile } from "./config/secrets.js";
import { taskReason } from "./workers/manager.js";
import { finalMessage } from "./workers/scripts.js";
import type { Paths } from "./paths.js";
import type { Config } from "./config.js";
import { syncFactoryHermes } from "./hermes/setup.js";
import { tlsFiles } from "./tls.js";

const USAGE = `Usage:
  hephaestus install [--port <port>] [--skill <folder>]...
                                       Create ~/.hephaestus, set the dashboard password, start the service.
                                       Each --skill folder (one with a SKILL.md) goes into the first
                                       config version. Reads the password from stdin when stdin is not
                                       a terminal.
  hephaestus hermes sync [--hermes <path>]
                                       Set up or update the factory Hermes root, board, and profiles from
                                       the current config version, and start the factory gateway.
  hephaestus uninstall [--skip-workers]
                                       Remove the factory setup from each worker, the services, and
                                       ~/.hephaestus, then report baseline changes. Stops without
                                       removing anything if a worker cannot be cleaned up, unless
                                       --skip-workers is given.
  hephaestus update                    Bring the checkout the service runs from up to the update branch on
                                       origin (main unless the Update page names another): fast-forward,
                                       npm ci, npm run build, a Hermes sync when needed, and a restart.
                                       Refuses when the checkout has uncommitted changes or cannot
                                       fast-forward, and does not restart when the build fails.
  hephaestus serve                     Run the dashboard in the foreground (the service runs this).`;

/** The npm that `npm ci` needs for this lockfile, run through an older npm when that is all there is. */
const NPM_PIN = "npm@11.6.2";

/** How to run npm 11 next to `node`: that npm itself, or an older one running npm 11. */
function npmFor(node: string): string[] {
  const local = join(dirname(node), "npm");
  const npm = existsSync(local) ? local : "npm";
  const version = runSync(npm, ["--version"], { env: pathWith(node) });
  const major = Number(/^(\d+)\./.exec(version.stdout)?.[1] ?? 0);
  return major >= 11 ? [npm] : [npm, "exec", "--yes", `--package=${NPM_PIN}`, "--", "npm"];
}

/** The environment with `node`'s folder first on PATH, so npm's scripts find the same node. */
function pathWith(node: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${dirname(node)}:${process.env.PATH ?? ""}` };
}

const CLEANUP_WAIT_MS = 5 * 60_000;

/**
 * Runs the cleanup thread on every worker Hephaestus set up and reports each
 * outcome. A worker that cannot be reached keeps its setup, and the report says so.
 */
/** Stops using the named workers, so the service deploys nothing there. */
function disableWorkers(paths: Paths, labels: string[]): void {
  const db = openStore(paths.state);
  try {
    const update = db.prepare("UPDATE workers SET enabled = 0 WHERE label = ?");
    for (const label of labels) update.run(label);
    if (labels.includes("all workers")) db.prepare("UPDATE workers SET enabled = 0").run();
  } finally {
    db.close();
  }
}

/** Returns the labels of the workers it could not clean up. */
async function cleanUpWorkers(paths: Paths, config: Config): Promise<string[]> {
  const failed: string[] = [];
  const db = openStore(paths.state);
  const { connection, t3 } = t3Client(paths, config);
  try {
    const events = new ThreadEvents(db);
    const manager = workerManager(db, paths, config, new ConfigStore(db), t3, events);
    // Every worker Hephaestus started anything on, even a first deploy that failed.
    const touched = new Set(
      (
        db.prepare("SELECT DISTINCT environment_id AS id FROM worker_tasks").all() as {
          id: string;
        }[]
      ).map((row) => row.id),
    );
    const workers = manager
      .workers()
      .filter(
        (worker) =>
          worker.enabled || worker.deployedVersion !== null || touched.has(worker.environmentId),
      );

    const waitFor = async (environmentId: string, threadId: string): Promise<string> => {
      const deadline = Date.now() + CLEANUP_WAIT_MS;
      let status = "running";
      while (Date.now() < deadline) {
        const wait = await t3.wait(environmentId, threadId, 60_000);
        status = wait.status;
        if (!wait.timedOut) break;
      }
      return status;
    };
    for (const worker of workers) {
      // A deploy or sign-in still running could set the worker up again after the cleanup,
      // so the cleanup waits for every Hephaestus setup thread T3 lists as active there,
      // including ones whose launch reply never reached Hephaestus.
      let active: string[];
      try {
        active = await t3.activeThreads(worker.environmentId, "Hephaestus:");
        for (const threadId of active) await waitFor(worker.environmentId, threadId);
        active = await t3.activeThreads(worker.environmentId, "Hephaestus:");
      } catch (error) {
        console.log(`Could not reach ${worker.label} to clean it up: ${String(error)}`);
        failed.push(worker.label);
        continue;
      }
      if (active.length > 0) {
        console.log(
          `Did not clean up ${worker.label}: ${String(active.length)} Hephaestus setup threads are still running there.`,
        );
        failed.push(worker.label);
        continue;
      }
      let task = await manager.startCleanup(worker.environmentId);
      const threadId = task.threadId;
      if (threadId !== null) {
        try {
          const status = await waitFor(worker.environmentId, threadId);
          const items = [];
          let after = -1;
          for (;;) {
            const page = await t3.read(worker.environmentId, threadId, after);
            items.push(...page.items);
            if (!page.hasMore || page.nextPosition <= after) break;
            after = page.nextPosition;
          }
          await manager.finish(task, status, finalMessage(items) ?? "");
        } catch (error) {
          console.log(`  ${worker.label}: could not follow the cleanup thread: ${String(error)}`);
        }
        task = manager.task(task.id) ?? task;
      }
      if (task.status !== "succeeded") failed.push(worker.label);
      console.log(
        task.status === "succeeded"
          ? `Removed the factory setup from ${worker.label}.`
          : `Could not remove the factory setup from ${worker.label}: ${taskReason(task, "the cleanup thread did not finish")}. Remove the hephaestus-claude and hephaestus-codex provider instances and ~/.hephaestus there by hand.`,
      );
    }
  } finally {
    await connection.close();
    db.close();
  }
  return failed;
}

/** The local CA's certificate, which the dashboard's HTTPS certificate must come from. */
function readCa(paths: Paths): string {
  return readFileSync(tlsFiles(paths.tls).ca, "utf8");
}

/** Exit code when uninstall succeeded but owner config changed since install. */
const EXIT_DRIFT = 2;
/** Exit code when uninstall succeeded but the baseline was unusable, so drift is unknown. */
const EXIT_DRIFT_UNKNOWN = 3;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const paths = resolvePaths();
  switch (command) {
    case "install": {
      const { values } = parseArgs({
        args: rest,
        options: { port: { type: "string" }, skill: { type: "string", multiple: true } },
      });
      const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error(`Invalid port: ${String(values.port)}`);
      // Refuse, and read the skills, before asking for a password that would not be used.
      if (existsSync(paths.root)) throw new AlreadyInstalledError(paths.root);
      const skills = (values.skill ?? []).map((folder) => importSkill(resolve(folder)));
      const password = await readPassword("Dashboard password: ");
      await install({
        paths,
        service: new SystemdUserService(paths.unit),
        password,
        port,
        nodePath: process.execPath,
        cliPath: realpathSync(fileURLToPath(import.meta.url)),
        roots: resolveRoots(process.env, paths.home),
        ...t3PathOption(findExecutable("t3", process.env.PATH)),
        ...t3HomeOption(process.env.T3CODE_HOME),
        ...hermesPathOption(findExecutable("hermes", process.env.PATH)),
        ...optionalPath("gitPath", findExecutable("git", process.env.PATH)),
        ...optionalPath("ghPath", findExecutable("gh", process.env.PATH)),
        skills,
        waitForReady: (config) => waitForDashboard({ ...config, ca: readCa(paths) }),
      });
      const caFile = tlsFiles(paths.tls).ca;
      console.log(
        [
          `Installed. The dashboard listens on port ${String(port)} over HTTPS only.`,
          "Its certificate comes from a local CA that each device trusts once, as docs/install.md describes.",
          `The CA certificate is ${caFile}, and the dashboard serves it at /ca.crt.`,
          `Check that a device shows this SHA-256 fingerprint before trusting it:`,
          `  ${new X509Certificate(readFileSync(caFile)).fingerprint256}`,
        ].join("\n"),
      );
      return 0;
    }
    case "uninstall": {
      const { values } = parseArgs({
        args: rest,
        options: { "skip-workers": { type: "boolean" } },
      });
      const installed = existsSync(paths.config) ? readConfig(paths.config) : undefined;
      if (installed !== undefined && existsSync(paths.state)) {
        // The service stops first, so it starts nothing on a worker while the cleanup runs.
        const service = new SystemdUserService(installedUnitPath(paths));
        service.stop();
        let failed: string[];
        try {
          failed = await cleanUpWorkers(paths, installed);
        } catch (error) {
          console.log(`Could not reach the workers to remove the factory setup: ${String(error)}`);
          failed = ["all workers"];
        }
        if (failed.length > 0 && values["skip-workers"] !== true) {
          // A cleanup that may still be running must not race a deploy from the restarted service.
          disableWorkers(paths, failed);
          service.start();
          console.log(
            `Uninstall stopped, and Hephaestus is running again, because the factory setup is still on ${failed.join(", ")}. Those workers are no longer used for factory work. Run uninstall again later, or pass --skip-workers to uninstall anyway and remove the hephaestus-claude and hephaestus-codex provider instances and ~/.hephaestus there by hand.`,
          );
          return 1;
        }
      }
      const { drift } = uninstall({
        paths,
        service: new SystemdUserService(installedUnitPath(paths)),
        extraServices: [
          new SystemdUserService(join(dirname(installedUnitPath(paths)), GATEWAY_SERVICE_NAME)),
        ],
      });
      console.log("Uninstalled.");
      if (installed !== undefined) {
        try {
          const revoked = await revokeSessions(
            t3Runner(installed.t3Path, installed.t3Home),
            t3ClientName(installed.instanceId),
          );
          console.log(
            `Revoked ${String(revoked.length)} T3 MCP session(s) that Hephaestus signed in.`,
          );
        } catch (error) {
          console.log(`Could not check for T3 MCP sessions to revoke: ${String(error)}`);
        }
      }
      if (drift === undefined) {
        console.log(
          "The install baseline was missing or unreadable, so changes to owner config are unknown.",
        );
        return EXIT_DRIFT_UNKNOWN;
      }
      if (drift.length === 0) {
        console.log("Owner config is unchanged since install.");
        return 0;
      }
      console.log("Owner config changed since install:");
      for (const change of drift)
        console.log(`  ${change.path}: ${change.before} -> ${change.after}`);
      return EXIT_DRIFT;
    }
    case "hermes": {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { hermes: { type: "string" } },
      });
      if (positionals[0] !== "sync") {
        console.error(USAGE);
        return 64;
      }
      const config = readConfig(paths.config);
      const hermesPath =
        values.hermes === undefined ? config.hermesPath : executablePath(values.hermes);
      if (hermesPath === undefined) {
        throw new Error("The hermes CLI was not on PATH at install. Pass --hermes <path>.");
      }
      const gatewayUnitPath = join(dirname(config.unitPath), GATEWAY_SERVICE_NAME);
      const db = openStore(paths.state);
      try {
        await syncFactoryHermes({
          paths,
          store: new ConfigStore(db),
          db,
          secrets: new SecretsFile(paths.secrets),
          hermesPath,
          run: hermesRunner(hermesPath, paths.hermes),
          service: new SystemdUserService(gatewayUnitPath),
          gatewayUnitPath,
          // The Hephaestus MCP server (issue #10) listens on the port after the dashboard's.
          mcpUrl: `http://127.0.0.1:${String(config.port + 1)}/mcp`,
        });
      } finally {
        db.close();
      }
      console.log(`The factory Hermes root at ${paths.hermes} matches the current config version.`);
      return 0;
    }
    case "update": {
      parseArgs({ args: rest, options: {} });
      const config = readConfig(paths.config);
      const unitPath = installedUnitPath(paths);
      const program = serviceProgram(readFileSync(unitPath, "utf8"));
      if (program === undefined)
        throw new Error(`${unitPath} has no ExecStart that Hephaestus wrote.`);
      const root = checkoutOf(program.cli);
      const git = config.gitPath ?? "git";
      const stateDb = openStore(paths.state);
      let branch: string;
      try {
        branch = updateBranchOf(stateDb);
      } finally {
        stateDb.close();
      }
      const env = pathWith(program.node);
      let release: () => void;
      try {
        release = lockUpdate(paths.updateLock);
      } catch (error) {
        console.log(`Not updated: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
      try {
        return await update({
          root,
          branch,
          git,
          npm: npmFor(program.node),
          node: program.node,
          cli: program.cli,
          hermes: config.hermesPath !== undefined && existsSync(join(paths.hermes, "profiles")),
          run: (command, args) => {
            // git's answers are read; npm's and the sync's output goes to the terminal as it runs.
            const quiet = command === git;
            const { error, ...result } = runSync(command, quiet ? ["-C", root, ...args] : args, {
              cwd: root,
              env,
              inherit: !quiet,
            });
            // A command that cannot start fails like one that ran and failed, so update can roll back.
            if (error) return { status: 127, stdout: "", stderr: error.message };
            return result;
          },
          restart: async () => {
            try {
              new SystemdUserService(unitPath).restart();
              await waitForDashboard({ ...config, ca: readCa(paths) }, { timeoutMs: 30_000 });
              return true;
            } catch (error) {
              console.log(`The service did not come back: ${String(error)}`);
              return false;
            }
          },
          log: (line) => {
            console.log(line);
          },
        });
      } finally {
        release();
      }
    }
    case "serve": {
      parseArgs({ args: rest, options: {} });
      return serve(paths, realpathSync(fileURLToPath(import.meta.url)));
    }
    default:
      console.error(USAGE);
      return command === undefined || command === "--help" || command === "help" ? 0 : 64;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);

function t3PathOption(path: string | undefined): { t3Path?: string } {
  return path === undefined ? {} : { t3Path: path };
}

function t3HomeOption(home: string | undefined): { t3Home?: string } {
  return home !== undefined && isAbsolute(home) ? { t3Home: home } : {};
}

function optionalPath<K extends string>(
  key: K,
  path: string | undefined,
): Partial<Record<K, string>> {
  return path === undefined ? {} : ({ [key]: path } as Record<K, string>);
}

function hermesPathOption(path: string | undefined): { hermesPath?: string } {
  return path === undefined ? {} : { hermesPath: path };
}

/** An absolute path to an executable file, since systemd needs one for ExecStart. */
function executablePath(path: string): string {
  const absolute = resolve(path);
  try {
    accessSync(absolute, constants.X_OK);
  } catch {
    throw new Error(`${absolute} is not an executable file.`);
  }
  return absolute;
}
