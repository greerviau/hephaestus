import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { FactoryConfig, UsageAccount, UsageReserves } from "../config/document.js";
import { start, stop } from "../exec.js";
import { utcMinute } from "../time.js";
import type { Provider } from "./tasks.js";

/** How often each shared account's usage is read, and the workers' reads that are due are started. */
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

/** Reads one account's windows from the folder on the Hephaestus host that holds its sign-in. */
export type UsageReader = (home: string) => Promise<UsageWindow[]>;

const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

/** The percent of a window left, which a reserve is measured against; a read past 0 or 100 counts as the end it passed. */
export function remainingPercent(usedPercent: number): number {
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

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

const HEADER_PREFIX = "anthropic-ratelimit-unified-";

/**
 * The windows in the rate-limit headers of a Claude reply: utilization as a fraction, and the
 * reset as Unix seconds, for the 5-hour window, the weekly one, and each per-model weekly one.
 */
export function claudeHeaderWindows(headers: Record<string, string>): UsageWindow[] {
  return Object.entries(headers).flatMap(([key, value]) => {
    const claim = new RegExp(`^${HEADER_PREFIX}(.+)-utilization$`).exec(key.toLowerCase())?.[1];
    if (claim === undefined) return [];
    const scoped = /^7d[_-](.+)$/.exec(claim)?.[1];
    const [kind, name]: [WindowKind, string] | [undefined, undefined] =
      claim === "5h"
        ? ["five-hour", "5-hour"]
        : claim === "7d"
          ? ["weekly", "weekly"]
          : scoped !== undefined
            ? ["weekly", `weekly ${scoped.charAt(0).toUpperCase()}${scoped.slice(1)}`]
            : [undefined, undefined];
    if (kind === undefined) return [];
    const used = Number(value);
    if (value.trim() === "" || !Number.isFinite(used)) {
      throw new Error(`Claude reported its ${name} window without a readable percent used`);
    }
    const reset = Number(headers[`${HEADER_PREFIX}${claim}-reset`]);
    return [
      {
        kind,
        name,
        usedPercent: used * 100,
        resetsAt: Number.isFinite(reset) && reset > 0 ? isoTime(reset) : null,
      },
    ];
  });
}

/** Each provider's latest read of a worker's own sign-in. */
export type WorkerUsage = Partial<Record<Provider, UsageRead>>;

/** The usage a worker's read-usage.sh reported, by provider, as of `at`. */
export function parseUsageRead(text: string, at: string): Record<Provider, UsageRead> {
  const found: Partial<Record<Provider, UsageRead>> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*(USAGE|USAGE-FAILED) (claude-usage|claude-headers|claude|codex) (.*)$/.exec(
      line,
    );
    if (match === null) continue;
    const [, kind, source = "", rest = ""] = match;
    const provider: Provider = source === "codex" ? "codex" : "claude";
    if (kind === "USAGE-FAILED") {
      found[provider] = { at, error: rest.trim() };
      continue;
    }
    try {
      const body = JSON.parse(rest) as unknown;
      const windows =
        source === "claude-usage"
          ? claudeWindows(body)
          : source === "claude-headers"
            ? claudeHeaderWindows(stringValues(body))
            : codexWindows(body);
      found[provider] = { at, windows };
    } catch (error) {
      found[provider] = {
        at,
        error:
          error instanceof SyntaxError
            ? `the worker reported ${PROVIDER_NAMES[provider]}'s usage in a form Hephaestus cannot read`
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }
  }
  const missing = (provider: Provider): UsageRead => ({
    at,
    error: `the usage read on the worker did not report ${PROVIDER_NAMES[provider]}`,
  });
  return { claude: found.claude ?? missing("claude"), codex: found.codex ?? missing("codex") };
}

function stringValues(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).flatMap(([key, entry]) =>
      typeof entry === "string" ? [[key, entry]] : [],
    ),
  );
}

/**
 * Reads a Codex account's usage through `codex app-server` run with the account's CODEX_HOME.
 * The app server reads the sign-in itself, so Hephaestus never handles a Codex token.
 */
export function codexReader(command: readonly string[] = ["codex", "app-server"]): UsageReader {
  return (home) =>
    new Promise((resolve, reject) => {
      const [file = "codex", ...args] = command;
      const child = start(file, args, { env: { CODEX_HOME: home } });
      child.stderr.resume();
      const finish = (error: Error | undefined, windows?: UsageWindow[]): void => {
        clearTimeout(timer);
        lines.close();
        stop(child);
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

/** A worker's factory instance of one provider, and where its usage comes from. */
export interface InstanceAccount {
  environmentId: string;
  label: string;
  provider: Provider;
  /** The shared account the config maps the instance to, or undefined when it uses the worker's own sign-in. */
  account: string | undefined;
  /** The latest read of the worker's own sign-in, for an instance no shared account maps. */
  read: UsageRead | undefined;
}

/**
 * Where a reserve comes from: a worker's value for one provider, its value for both, its shared
 * account's, the provider's default, or `factory.limits`.
 */
export type ReserveSource = "worker-provider" | "worker" | "account" | "provider" | "limits";

/** The window of a read that is below its reserve. */
export interface ReserveShortfall {
  /** The window's name, such as "5-hour" or "weekly Opus". */
  window: string;
  /** The percent used, rounded. */
  usedPercent: number;
  reserve: number;
  source: ReserveSource;
  resetsAt: string | null;
}

/**
 * Names the reserve that applied, such as "its 40% reserve" or "the 30% default Claude reserve";
 * `owner` is "its" for one subject and "their" for several.
 */
export function reserveName(
  shortfall: Pick<ReserveShortfall, "reserve" | "source">,
  provider: Provider,
  owner: "its" | "their",
): string {
  const percent = `${String(shortfall.reserve)}%`;
  if (shortfall.source === "provider")
    return `the ${percent} default ${PROVIDER_NAMES[provider]} reserve`;
  if (shortfall.source === "worker-provider")
    return `${owner} ${percent} ${PROVIDER_NAMES[provider]} reserve`;
  return `${owner} ${percent} reserve`;
}

/** A shared account or a worker's own sign-in that holds new threads, and why. */
export interface UsageHold extends ReserveShortfall {
  /** What the hold is on, such as "Claude account work" or "Codex on worker-2". */
  subject: string;
  why: string;
  provider: Provider;
  /** The worker's label for a hold on its own sign-in, or undefined for a shared account. */
  worker: string | undefined;
}

/** Reads of the sign-ins the factory set up on each worker, which run as threads on the worker. */
export interface WorkerUsageReads {
  /** The latest finished read of the worker, or undefined before its first. */
  read(environmentId: string): WorkerUsage | undefined;
  /** Starts a read on the worker when one is due; does nothing otherwise. */
  start(environmentId: string): Promise<void>;
}

export interface UsageMonitorOptions {
  config: () => FactoryConfig | undefined;
  readers: Record<Provider, UsageReader>;
  /** The workers whose factory instances the monitor follows. */
  workers: () => { environmentId: string; label: string }[];
  /** Reads on each worker of its own sign-ins, which count for every instance no shared account maps. */
  workerReads?: WorkerUsageReads;
  now?: () => Date;
}

function isSet(value: number | undefined): value is number {
  return value !== undefined;
}

/** A read belongs to the account as configured, so a changed home or provider is never shown another's usage. */
function readKey(name: string, account: UsageAccount): string {
  return JSON.stringify([name, account.provider, account.home]);
}

function accountSubject(provider: Provider, name: string): string {
  return `${PROVIDER_NAMES[provider]} account ${name}`;
}

function workerSubject(provider: Provider, label: string): string {
  return `${PROVIDER_NAMES[provider]} on ${label}`;
}

function holdText(subject: string, provider: Provider, shortfall: ReserveShortfall): string {
  const resets =
    shortfall.resetsAt === null
      ? ""
      : `, and it resets at ${utcMinute(Date.parse(shortfall.resetsAt))}`;
  return `${subject} has used ${String(shortfall.usedPercent)}% of its ${shortfall.window} window, which leaves less than ${reserveName(shortfall, provider, "its")}${resets}.`;
}

interface Reserve {
  percent: number;
  source: ReserveSource;
}

type Reserves = Record<keyof UsageReserves, Reserve>;

type Level = [ReserveSource, UsageReserves | undefined];

const RESERVE_NAMES = ["reserveFiveHourPercent", "reserveWeeklyPercent"] as const;

/** The reserves an instance holds to: the first level, most specific first, that sets each one. */
function resolveReserves(...levels: Level[]): Reserves {
  const pick = (name: keyof UsageReserves): Reserve => {
    for (const [source, level] of levels) {
      const percent = level?.[name];
      if (percent !== undefined) return { percent, source };
    }
    return { percent: 0, source: "limits" };
  };
  return {
    reserveFiveHourPercent: pick("reserveFiveHourPercent"),
    reserveWeeklyPercent: pick("reserveWeeklyPercent"),
  };
}

/**
 * Keeps the latest usage read of each shared account in `factory.accounts` and of each worker's
 * own sign-ins, and says when a worker's factory instance must not start a new thread because
 * the account behind it is below a reserve. A shared account that names a worker takes the
 * place of that worker's own sign-in for its provider.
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

  /** Reads every account once, and starts the reads due on workers; a poll under way is joined. */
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
    await Promise.all([
      ...accounts.map(async ([name, account]) => {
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
      this.startWorkerReads(),
    ]);
  }

  /**
   * Starts a read on every worker, even one whose instances shared accounts all map, since the
   * same thread reports the worker's CPU, memory, and disk use.
   */
  private async startWorkerReads(): Promise<void> {
    const reads = this.options.workerReads;
    if (reads === undefined) return;
    for (const { environmentId } of this.options.workers()) {
      try {
        await reads.start(environmentId);
      } catch (error) {
        console.error(`Starting a usage read on ${environmentId} failed`, error);
      }
    }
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

  /** Each worker's Claude and Codex instance, the account the config maps it to, and its own read. */
  instances(): InstanceAccount[] {
    const accounts = this.accounts();
    return this.options.workers().flatMap((worker) => {
      const own = this.options.workerReads?.read(worker.environmentId);
      return (["claude", "codex"] as const).map((provider) => {
        const account = accounts.find(
          ([, entry]) =>
            entry.provider === provider &&
            entry.workers.some((name) => name === worker.environmentId || name === worker.label),
        )?.[0];
        return {
          environmentId: worker.environmentId,
          label: worker.label,
          provider,
          account,
          read: account === undefined ? own?.[provider] : undefined,
        };
      });
    });
  }

  /**
   * The levels a worker sets for itself on its instance of `provider`, for that provider and
   * then for both, each by environment id first, then by label; empty for none.
   */
  private workerLevels(instance: InstanceAccount): Level[] {
    const workers = this.options.config()?.factory.workers ?? {};
    const entries = [workers[instance.environmentId], workers[instance.label]];
    const level = (read: (name: keyof UsageReserves) => number | undefined): UsageReserves =>
      Object.fromEntries(
        RESERVE_NAMES.flatMap((name) => {
          const value = read(name);
          return value === undefined ? [] : [[name, value]];
        }),
      );
    const levels: Level[] = [
      [
        "worker-provider",
        level((name) => entries.map((entry) => entry?.[instance.provider]?.[name]).find(isSet)),
      ],
      ["worker", level((name) => entries.map((entry) => entry?.[name]).find(isSet))],
    ];
    return levels.filter(([, reserves]) => Object.keys(reserves ?? {}).length > 0);
  }

  private accountEntry(name: string): UsageAccount | undefined {
    return this.options.config()?.factory.accounts[name];
  }

  /** The levels below a worker's own: the shared account's, then the provider's default, then `limits`. */
  private sharedLevels(provider: Provider, account: string | undefined): Level[] {
    const factory = this.options.config()?.factory;
    return [
      ...(account === undefined
        ? []
        : ([["account", this.accountEntry(account)]] satisfies Level[])),
      ["provider", factory?.providerReserves[provider]],
      ["limits", factory?.limits],
    ];
  }

  /** The subject and reserves a new thread on the instance is held by. */
  private holder(instance: InstanceAccount): { subject: string; reserves: Reserves } | undefined {
    if (this.options.config()?.factory.limits === undefined) return undefined;
    const own = this.workerLevels(instance);
    const reserves = resolveReserves(
      ...own,
      ...this.sharedLevels(instance.provider, instance.account),
    );
    if (instance.account === undefined) {
      return { subject: workerSubject(instance.provider, instance.label), reserves };
    }
    const subject = accountSubject(instance.provider, instance.account);
    return {
      // A worker with reserves of its own is held apart from the others on its account.
      subject: own.length === 0 ? subject : `${subject} on ${instance.label}`,
      reserves,
    };
  }

  /**
   * The percent of each window kept back for a shared account, or for a worker's own sign-in of a
   * provider: new threads stop where a window's use passes 100 minus it. Undefined for an account
   * or worker the config does not name, or without limits.
   */
  reserves(
    target: { account: string } | { environmentId: string; provider: Provider },
  ): Record<WindowKind, number> | undefined {
    let reserves: Reserves | undefined;
    if ("account" in target) {
      const entry = this.accountEntry(target.account);
      if (entry === undefined || this.options.config()?.factory.limits === undefined)
        return undefined;
      reserves = resolveReserves(...this.sharedLevels(entry.provider, target.account));
    } else {
      const instance = this.instances().find(
        (candidate) =>
          candidate.environmentId === target.environmentId &&
          candidate.provider === target.provider,
      );
      reserves = instance === undefined ? undefined : this.holder(instance)?.reserves;
    }
    return reserves === undefined
      ? undefined
      : {
          "five-hour": reserves.reserveFiveHourPercent.percent,
          weekly: reserves.reserveWeeklyPercent.percent,
        };
  }

  /** Every shared account and worker sign-in that holds new threads now. */
  holds(): UsageHold[] {
    const limits = this.options.config()?.factory.limits;
    if (limits === undefined) return [];
    const instances = this.instances();
    const hold = (
      subject: string,
      reserves: Reserves,
      read: UsageRead | undefined,
      provider: Provider,
      worker: string | undefined,
    ): UsageHold[] => {
      const shortfall = this.shortfall(reserves, read);
      return shortfall === undefined
        ? []
        : [
            {
              ...shortfall,
              subject,
              why: holdText(subject, provider, shortfall),
              provider,
              worker,
            },
          ];
    };
    const holds = this.usage().flatMap(({ name, provider, read }) => {
      const mapped = instances.filter((instance) => instance.account === name);
      const apart = mapped.filter((instance) => this.workerLevels(instance).length > 0);
      const shared =
        mapped.length === 0 || apart.length < mapped.length
          ? hold(
              accountSubject(provider, name),
              resolveReserves(...this.sharedLevels(provider, name)),
              read,
              provider,
              undefined,
            )
          : [];
      // A hold on a shared account is never grouped with holds on workers' own sign-ins.
      return [
        ...shared,
        ...apart.flatMap((instance) => {
          const holder = this.holder(instance);
          return holder === undefined
            ? []
            : hold(holder.subject, holder.reserves, read, provider, undefined);
        }),
      ];
    });
    for (const instance of instances) {
      if (instance.account !== undefined) continue;
      const holder = this.holder(instance);
      if (holder === undefined) continue;
      holds.push(
        ...hold(holder.subject, holder.reserves, instance.read, instance.provider, instance.label),
      );
    }
    return holds;
  }

  /** The first window of a read that is below its reserve, or undefined. */
  private shortfall(reserves: Reserves, read: UsageRead | undefined): ReserveShortfall | undefined {
    const now = this.now().getTime();
    for (const window of read?.windows ?? []) {
      const { percent, source } =
        window.kind === "five-hour"
          ? reserves.reserveFiveHourPercent
          : reserves.reserveWeeklyPercent;
      // A window whose reset time has passed has reset, whatever the last read said.
      if (window.resetsAt !== null && Date.parse(window.resetsAt) <= now) continue;
      if (remainingPercent(window.usedPercent) >= percent) continue;
      return {
        window: window.name,
        usedPercent: Math.round(window.usedPercent),
        reserve: percent,
        source,
        resetsAt: window.resetsAt,
      };
    }
    return undefined;
  }

  /**
   * Why a new thread on the worker's factory instance of `provider` must wait, or undefined.
   * An instance whose usage is unknown is never held, so a failed read never stops the factory;
   * a thread there that hits the provider's limit waits for its reset instead.
   */
  holdBecause(environmentId: string, provider: Provider): string | undefined {
    const instance = this.instances().find(
      (candidate) => candidate.environmentId === environmentId && candidate.provider === provider,
    );
    if (instance === undefined) return undefined;
    const holder = this.holder(instance);
    if (holder === undefined) return undefined;
    const name = instance.account;
    const read =
      name === undefined ? instance.read : this.usage().find((entry) => entry.name === name)?.read;
    const shortfall = this.shortfall(holder.reserves, read);
    return shortfall === undefined ? undefined : holdText(holder.subject, provider, shortfall);
  }
}
