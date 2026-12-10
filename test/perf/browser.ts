import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start, stop } from "../../src/exec.js";
import { median } from "../../src/factory/numbers.js";
import type { PageTiming } from "./measure.js";

/** The network and CPU the browser run emulates; docs/performance.md states the same profile. */
export const THROTTLING = {
  latencyMs: 40,
  downloadBytesPerSecond: (10 * 1024 * 1024) / 8,
  uploadBytesPerSecond: (10 * 1024 * 1024) / 8,
  cpuSlowdown: 4,
} as const;

/** How long the page must stay without a long task after load before the run reads its timings. */
const QUIET_MS = 2000;

/**
 * Records the end of each long task (over 50 ms on the main thread), so time to
 * interactive can be read after the page settles.
 */
const LONG_TASKS = `window.__perfLongTasks = [];
new PerformanceObserver(function (list) {
  list.getEntries().forEach(function (e) { window.__perfLongTasks.push(e.startTime + e.duration); });
}).observe({ type: "longtask", buffered: true });`;

const READ_TIMINGS = `JSON.stringify((function () {
  var nav = performance.getEntriesByType("navigation")[0];
  return {
    domContentLoaded: nav.domContentLoadedEventEnd,
    load: nav.loadEventEnd,
    longTaskEnds: window.__perfLongTasks || []
  };
})())`;

/** What one load reads from the page, in milliseconds from navigation start. */
export interface LoadReading {
  domContentLoaded: number;
  load: number;
  longTaskEnds: number[];
}

/**
 * One load's timings. Time to interactive is the later of DOMContentLoaded, by
 * which every deferred script has run, and the end of the last long task.
 */
export function loadTiming(reading: LoadReading): Omit<PageTiming, "path"> {
  return {
    domContentLoaded: reading.domContentLoaded,
    load: reading.load,
    interactive: Math.max(reading.domContentLoaded, ...reading.longTaskEnds),
  };
}

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

/** A minimal DevTools Protocol client over one page target's socket. */
class DevTools {
  private next = 0;
  private readonly calls = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private readonly waiters = new Map<string, (() => void)[]>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.id !== undefined) {
        const call = this.calls.get(message.id);
        this.calls.delete(message.id);
        if (message.error !== undefined) call?.reject(new Error(message.error.message));
        else call?.resolve(message.result ?? {});
      } else if (message.method !== undefined) {
        const waiting = this.waiters.get(message.method) ?? [];
        this.waiters.delete(message.method);
        for (const resolve of waiting) resolve();
      }
    });
  }

  static connect(url: string): Promise<DevTools> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => {
        resolve(new DevTools(socket));
      });
      socket.addEventListener("error", () => {
        reject(new Error(`could not connect to ${url}`));
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.next += 1;
    const id = this.next;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  event(method: string): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.set(method, [...(this.waiters.get(method) ?? []), resolve]);
    });
  }

  close(): void {
    this.socket.close();
  }
}

async function devToolsPort(stderr: NodeJS.ReadableStream): Promise<string> {
  let seen = "";
  for await (const chunk of stderr) {
    seen += String(chunk);
    const found = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(seen);
    if (found?.[1] !== undefined) return found[1];
  }
  throw new Error(`the browser exited before it listened:\n${seen}`);
}

/**
 * Loads each page `runs` times in one throttled headless Chrome tab, reused for
 * every load with the cache disabled and its sessionStorage cleared after each
 * load, and gives the median DOMContentLoaded, load, and time to interactive.
 */
export async function browserTimings(options: {
  chrome: string;
  base: string;
  cookie: string;
  paths: readonly string[];
  runs?: number;
}): Promise<PageTiming[]> {
  const profile = mkdtempSync(join(tmpdir(), "hephaestus-perf-"));
  const child = start(options.chrome, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-sandbox",
    "about:blank",
  ]);
  try {
    const port = await devToolsPort(child.stderr);
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
      type: string;
      webSocketDebuggerUrl: string;
    }[];
    const target = targets.find((t) => t.type === "page");
    if (target === undefined) throw new Error("the browser opened no page");
    const tab = await DevTools.connect(target.webSocketDebuggerUrl);
    try {
      await tab.send("Page.enable");
      await tab.send("Network.enable");
      await tab.send("Network.setCacheDisabled", { cacheDisabled: true });
      await tab.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: THROTTLING.latencyMs,
        downloadThroughput: THROTTLING.downloadBytesPerSecond,
        uploadThroughput: THROTTLING.uploadBytesPerSecond,
      });
      await tab.send("Emulation.setCPUThrottlingRate", { rate: THROTTLING.cpuSlowdown });
      const [name, value] = options.cookie.split("=", 2);
      await tab.send("Network.setCookie", { name, value, url: options.base });
      await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: LONG_TASKS });

      const timings: PageTiming[] = [];
      for (const path of options.paths) {
        const runs: Omit<PageTiming, "path">[] = [];
        for (let run = 0; run < (options.runs ?? 5); run += 1) {
          await tab.send("Page.navigate", { url: "about:blank" });
          const loaded = tab.event("Page.loadEventFired");
          await tab.send("Page.navigate", { url: `${options.base}${path}` });
          await loaded;
          await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
          const read = await tab.send("Runtime.evaluate", {
            expression: READ_TIMINGS,
            returnByValue: true,
          });
          runs.push(
            loadTiming(JSON.parse((read.result as { value: string }).value) as LoadReading),
          );
          await tab.send("Runtime.evaluate", { expression: "sessionStorage.clear()" });
        }
        const mid = (key: keyof Omit<PageTiming, "path">): number =>
          median(runs.map((r) => r[key])) ?? 0;
        timings.push({
          path,
          domContentLoaded: mid("domContentLoaded"),
          load: mid("load"),
          interactive: mid("interactive"),
        });
      }
      return timings;
    } finally {
      tab.close();
    }
  } finally {
    stop(child);
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(profile, { recursive: true, force: true });
  }
}
