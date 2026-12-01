import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { FactoryConfig, UsageAccount } from "../config/document.js";
import { utcMinute } from "../time.js";
import type { Provider } from "./tasks.js";

/** How often each shared account's usage is read. */
export const USAGE_POLL_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 30_000;
/** Windows up to a day long count against the 5-hour reserve, longer ones against the weekly one. */
const DAY_MINUTES = 24 * 60;

export type WindowKind = "five-hour" | "weekly";

/** One usage window of an account, as its provider reports it. */
export interface UsageWindow {
  kind: WindowKind;
  /** The window as the dashboard names it, such as "5-hour", "weekly", or "weekly Opus". */
  name: string;
  usedPercent: number;
  /** When the window resets, as an ISO time; null when the provider gave none. */
  resetsAt: string | null;
}

/** The latest read of one account: its windows, or why they could not be read. */
export type UsageRead =
  | { at: string; windows: UsageWindow[]; error?: undefined }
  | { at: string; error: string; windows?: undefined };

export interface AccountUsage {
  name: string;
  provider: Provider;
  read: UsageRead | undefined;
}

/** Reads one account's windows from the folder on the Hermes host that holds its sign-in. */
export type UsageReader = (home: string) => Promise<UsageWindow[]>;

const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function claudeWindow(kind: WindowKind, name: string, value: unknown): UsageWindow[] {
  const window = record(value);
  if (window === undefined || typeof window.utilization !== "number") return [];
  return [{ kind, name, usedPercent: window.utilization, resetsAt: isoTime(window.resets_at) }];
}

/** The windows in Claude's OAuth usage reply: 5-hour, weekly, and each per-model weekly limit. */
export function claudeWindows(body: unknown): UsageWindow[] {
  const usage = record(body) ?? {};
  const scoped = (Array.isArray(usage.limits) ? usage.limits : []).flatMap((entry) => {
    const limit = record(entry);
    if (limit?.kind !== "weekly_scoped") return [];
    // A row the reply cannot be read from fails the read, so it shows as unknown, not as room.
    if (typeof limit.percent !== "number") {
      throw new Error("Claude reported a per-model weekly limit without its percent used");
    }
    const label = record(record(limit.scope)?.model)?.display_name;
    return [
      {
        kind: "weekly" as const,
        name: typeof label === "string" && label !== "" ? `weekly ${label}` : "weekly scoped",
        usedPercent: limit.percent,
        resetsAt: isoTime(limit.resets_at),
      },
    ];
  });
  return [
    ...claudeWindow("five-hour", "5-hour", usage.five_hour),
    ...claudeWindow("weekly", "weekly", usage.seven_day),
    ...scoped,
  ];
}

/**
 * Reads a Claude account's usage with the access token in its `.credentials.json`. The file is
 * only read: a token that expired fails the read, and the owner's own Claude refreshes it.
 */
export function claudeReader(fetchUsage: typeof fetch = fetch): UsageReader {
  return async (home) => {
    const credentials = record(
      JSON.parse(await readFile(join(home, ".credentials.json"), "utf8")) as unknown,
    );
    const token = record(credentials?.claudeAiOauth)?.accessToken;
    if (typeof token !== "string" || token === "") {
      throw new Error("its .credentials.json holds no Claude sign-in");
    }
    const response = await fetchUsage("https://api.anthropic.com/api/oauth/usage", {
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Claude answered ${String(response.status)}`);
    return claudeWindows(await response.json());
  };
}

function codexSnapshotWindows(snapshot: Record<string, unknown>): UsageWindow[] {
  const id = snapshot.limitId;
  const label = [snapshot.limitName, snapshot.normalModelSlug, id].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  const scoped = id !== null && id !== undefined && id !== "codex" ? ` ${label ?? ""}` : "";
  return [snapshot.primary, snapshot.secondary].flatMap((value) => {
    const window = record(value);
    if (window === undefined || typeof window.usedPercent !== "number") return [];
    const minutes = typeof window.windowDurationMins === "number" ? window.windowDurationMins : 0;
    const kind: WindowKind = minutes > DAY_MINUTES ? "weekly" : "five-hour";
    return [
      {
        kind,
        name: `${kind === "weekly" ? "weekly" : "5-hour"}${scoped}`.trimEnd(),
        usedPercent: window.usedPercent,
        resetsAt: isoTime(window.resetsAt),
      },
    ];
  });
}

/** The windows in a Codex app server's account/rateLimits/read reply, for every limit it meters. */
export function codexWindows(result: unknown): UsageWindow[] {
  const reply = record(result) ?? {};
  const byId = record(reply.rateLimitsByLimitId);
  const snapshots = byId === undefined ? [reply.rateLimits] : Object.values(byId);
  return snapshots.flatMap((snapshot) => {
    const value = record(snapshot);
    return value === undefined ? [] : codexSnapshotWindows(value);
  });
}

/**
 * Reads a Codex account's usage through `codex app-server` run with the account's CODEX_HOME.
 * The app server reads the sign-in itself, so Hephaestus never handles a Codex token.
 */
export function codexReader(command: readonly string[] = ["codex", "app-server"]): UsageReader {
  return (home) =>
    new Promise((resolve, reject) => {
      const [file = "codex", ...args] = command;
      const child = spawn(file, args, {
        env: { ...process.env, CODEX_HOME: home },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const finish = (error: Error | undefined, windows?: UsageWindow[]): void => {
        clearTimeout(timer);
        lines.close();
        child.kill();
        if (error === undefined) resolve(windows ?? []);
        else reject(error);
      };
      const timer = setTimeout(() => {
        finish(new Error("the Codex app server did not answer"));
      }, READ_TIMEOUT_MS);
      const send = (message: object): void => {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      };
      child.on("error", (error) => {
        finish(error);
      });
      child.stdin.on("error", () => undefined);
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let message: Record<string, unknown> | undefined;
        try {
          message = record(JSON.parse(line) as unknown);
        } catch {
          return;
        }
        if (message === undefined) return;
        const error = record(message.error);
        if (message.id === 1 || message.id === 2) {
          if (error !== undefined) {
            finish(
              new Error(
                typeof error.message === "string"
                  ? error.message
                  : "the Codex app server refused the read",
              ),
            );
          } else if (message.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read" });
          } else {
            finish(undefined, codexWindows(message.result));
          }
        }
      });
      child.on("exit", () => {
        finish(new Error("the Codex app server stopped before it answered"));
      });
      send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "hephaestus", title: "Hephaestus", version: "1" },
          capabilities: null,
        },
      });
    });
}

/** A worker's factory instance of one provider, and the account it uses as the config maps it. */
export interface InstanceAccount {
  environmentId: string;
  label: string;
  provider: Provider;
  /** The account's name, or undefined when the config maps the instance to none. */
  account: string | undefined;
}

export interface UsageMonitorOptions {
  config: () => FactoryConfig | undefined;
  readers: Record<Provider, UsageReader>;
  /** The workers whose factory instances the config maps to accounts. */
  workers: () => { environmentId: string; label: string }[];
  now?: () => Date;
}

/** A read belongs to the account as configured, so a changed home or provider is never shown another's usage. */
function readKey(name: string, account: UsageAccount): string {
  return JSON.stringify([name, account.provider, account.home]);
}

/**
 * Keeps the latest usage read of each shared account in `factory.accounts`, and says when a
 * worker's factory instance must not start a new thread because its account is below a reserve.
 */
export class UsageMonitor {
  private readonly reads = new Map<string, UsageRead>();
  private readonly now: () => Date;
  private polling: Promise<void> | undefined;

  constructor(private readonly options: UsageMonitorOptions) {
    this.now = options.now ?? (() => new Date());
  }

  private accounts(): [string, UsageAccount][] {
    return Object.entries(this.options.config()?.factory.accounts ?? {});
  }

  /** Reads every account once; a read already under way is joined, not repeated. */
  poll(): Promise<void> {
    this.polling ??= this.readAll().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async readAll(): Promise<void> {
    const accounts = this.accounts();
    const keys = new Set(accounts.map(([name, account]) => readKey(name, account)));
    for (const key of [...this.reads.keys()]) {
      if (!keys.has(key)) this.reads.delete(key);
    }
    await Promise.all(
      accounts.map(async ([name, account]) => {
        let read: UsageRead;
        try {
          const windows = await this.options.readers[account.provider](account.home);
          read = { at: this.now().toISOString(), windows };
        } catch (error) {
          read = {
            at: this.now().toISOString(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
        this.reads.set(readKey(name, account), read);
      }),
    );
  }

  /** Reads again now, as after a thread stopped on a usage limit; a failure is only logged. */
  refresh(): void {
    this.poll().catch((error: unknown) => {
      console.error("Reading provider usage failed", error);
    });
  }

  /** Each configured account with its latest read, if any. */
  usage(): AccountUsage[] {
    return this.accounts().map(([name, account]) => ({
      name,
      provider: account.provider,
      read: this.reads.get(readKey(name, account)),
    }));
  }

  /** Each worker's Claude and Codex instance and the account the config maps it to. */
  instances(): InstanceAccount[] {
    const accounts = this.accounts();
    return this.options.workers().flatMap((worker) =>
      (["claude", "codex"] as const).map((provider) => ({
        environmentId: worker.environmentId,
        label: worker.label,
        provider,
        account: accounts.find(
          ([, account]) =>
            account.provider === provider &&
            account.workers.some((name) => name === worker.environmentId || name === worker.label),
        )?.[0],
      })),
    );
  }

  /** Why each account holds new threads now, keyed by account name. */
  holds(): Map<string, string> {
    const limits = this.options.config()?.factory.limits;
    const holds = new Map<string, string>();
    if (limits === undefined) return holds;
    const now = this.now().getTime();
    for (const { name, provider, read } of this.usage()) {
      for (const window of read?.windows ?? []) {
        const reserve =
          window.kind === "five-hour" ? limits.reserveFiveHourPercent : limits.reserveWeeklyPercent;
        // A window whose reset time has passed has reset, whatever the last read said.
        if (window.resetsAt !== null && Date.parse(window.resetsAt) <= now) continue;
        if (100 - window.usedPercent >= reserve) continue;
        const resets =
          window.resetsAt === null
            ? ""
            : `, and it resets at ${utcMinute(Date.parse(window.resetsAt))}`;
        holds.set(
          name,
          `${PROVIDER_NAMES[provider]} account ${name} has used ${String(Math.round(window.usedPercent))}% of its ${window.name} window, which leaves less than its ${String(reserve)}% reserve${resets}.`,
        );
        break;
      }
    }
    return holds;
  }

  /**
   * Why a new thread on the worker's factory instance of `provider` must wait, or undefined.
   * An instance mapped to no account, or to one whose usage is unknown, is never held.
   */
  holdBecause(environmentId: string, provider: Provider): string | undefined {
    const account = this.instances().find(
      (instance) => instance.environmentId === environmentId && instance.provider === provider,
    )?.account;
    return account === undefined ? undefined : this.holds().get(account);
  }
}
