import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";

/** How long a child asked to stop gets before it is killed. */
const KILL_AFTER_MS = 10_000;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface ExecOptions {
  cwd?: string | undefined;
  /** Variables added to Hephaestus's own environment. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Written to the child's stdin, for content too large or too private for the command line. */
  input?: string | undefined;
  /** No limit when unset. */
  timeoutMs?: number | undefined;
  /** How long a child past its timeout gets to stop before it is killed. */
  killAfterMs?: number | undefined;
  /** The most bytes stdout or stderr may hold before the child is stopped. */
  maxBuffer?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/** A child that failed to start, exited non-zero, was stopped, or ran past its timeout. */
export class ExecError extends Error {
  /** The exit status, or a system error code such as ENOENT when the child did not start. */
  readonly code: number | string | undefined;
  readonly signal: NodeJS.Signals | undefined;
  readonly timedOut: boolean;
  readonly killed: boolean;

  constructor(
    cause: Error & {
      code?: number | string | null;
      signal?: NodeJS.Signals | null;
      killed?: boolean;
    },
    readonly stdout: string,
    readonly stderr: string,
    timedOut: boolean,
  ) {
    // The child process module's own message, so callers that quote it read as they always have.
    super(cause.message, { cause });
    this.code = cause.code ?? undefined;
    this.signal = cause.signal ?? undefined;
    this.timedOut = timedOut;
    this.killed = cause.killed === true || timedOut;
  }
}

/** Without a prompt for credentials, a git or gh command that needs them fails at once instead of hanging. */
function environment(extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

/**
 * Asks a child to stop with SIGTERM and kills it with SIGKILL if it is still
 * running `killAfterMs` later, so a child that ignores SIGTERM cannot outlive it.
 */
export function stop(child: ChildProcess, killAfterMs = KILL_AFTER_MS): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const kill = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  kill.unref();
  child.once("exit", () => {
    clearTimeout(kill);
  });
  child.kill("SIGTERM");
}

/** Runs a command to its end and resolves with its output; a failure rejects with an ExecError. */
export function exec(file: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: environment(options.env),
        encoding: "utf8",
        maxBuffer: options.maxBuffer ?? MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        if (error === null && !timedOut) resolve({ stdout, stderr });
        else reject(new ExecError(error ?? new Error("timed out"), stdout, stderr, timedOut));
      },
    );
    const timer =
      options.timeoutMs === undefined || options.timeoutMs <= 0
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            // A grandchild holding the pipes open must not delay the end.
            child.stdout?.destroy();
            child.stderr?.destroy();
            stop(child, options.killAfterMs);
          }, options.timeoutMs);
    // A child that exits before reading its input closes the pipe; the exit status says what failed.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  });
}

/**
 * Starts a child whose output is read as it runs. All three streams are pipes:
 * the caller ends stdin or drains stderr when it has no use for them, and ends
 * the child with `stop`.
 */
export function start(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {},
): ChildProcessWithoutNullStreams {
  const child = spawn(file, args, { env: environment(options.env), stdio: "pipe" });
  child.stdin.on("error", () => undefined);
  return child;
}

export interface SyncResult {
  status: number;
  stdout: string;
  stderr: string;
  /** Set when the command could not start. */
  error?: Error;
}

/**
 * Runs a command and blocks until it ends, for the install and update commands
 * that run in a terminal. With `inherit`, its output goes to the terminal and
 * none comes back.
 */
export function runSync(
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; inherit?: boolean } = {},
): SyncResult {
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    env: environment(options.env),
    encoding: "utf8",
    stdio: options.inherit === true ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status ?? 1,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

/** Runs a command and returns its stdout; the error carries stderr. A timeout stops the command. */
export type CommandRun = (
  file: string,
  args: string[],
  cwd?: string,
  timeoutMs?: number,
  /** Written to the command's stdin, for content too large or too private for the command line. */
  input?: string,
) => Promise<string>;

export const commandRunner: CommandRun = async (file, args, cwd, timeoutMs, input) => {
  try {
    return (await exec(file, args, { cwd, timeoutMs, input })).stdout;
  } catch (error) {
    const stderr = error instanceof ExecError ? error.stderr : "";
    throw new Error(`${file} ${args.join(" ")} failed: ${stderr.trim() || String(error)}`, {
      cause: error,
    });
  }
};
