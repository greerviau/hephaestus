import { gzipSync } from "node:zlib";
import { median } from "../../src/factory/numbers.js";

/** A file a page loads: its path and its size as served and as gzip would send it. */
export interface Sized {
  path: string;
  bytes: number;
  gzip: number;
}

/** What one dashboard page costs to load, before a browser runs it. */
export interface PageBytes {
  name: string;
  path: string;
  html: Sized;
  scripts: Sized[];
  styles: Sized[];
  /** The median time the server took to answer the page's HTML in full. */
  serverMs: number;
}

/** The most script and stylesheet bytes, as served, one page may load. */
export interface Budget {
  scriptBytes: number;
  styleBytes: number;
}

/** A page the measurement visits, by the name the doc gives it. */
export interface Visit {
  name: string;
  path: string;
}

/** The pages the measurement visits, with the task page of a task whose thread is running. */
export function dashboardPages(runningTask: number): Visit[] {
  return [
    { name: "Home", path: "/" },
    { name: "Work", path: "/work" },
    { name: "Work, finished", path: "/work?tab=finished" },
    { name: "Task", path: `/work/${String(runningTask)}` },
    { name: "Analytics", path: "/analytics" },
    { name: "Triage", path: "/triage" },
  ];
}

/** The byte budgets `npm test` holds every measured page to; docs/performance.md states them. */
export const BUDGET: Budget = { scriptBytes: 20_000, styleBytes: 72_000 };

/** The same-origin scripts and stylesheets a page's HTML loads, in document order. */
export function pageAssets(html: string): { scripts: string[]; styles: string[] } {
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="(\/[^"]*)"/g)].map((m) => m[1] ?? "");
  const styles = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/[^"]*)"/g)].map(
    (m) => m[1] ?? "",
  );
  return { scripts: [...new Set(scripts)], styles: [...new Set(styles)] };
}

export function sized(path: string, body: string): Sized {
  const bytes = Buffer.from(body);
  return { path, bytes: bytes.length, gzip: gzipSync(bytes).length };
}

export function total(files: readonly Sized[], key: "bytes" | "gzip" = "bytes"): number {
  return files.reduce((sum, file) => sum + file[key], 0);
}

/** Each way the pages break the budget, one line each; empty when they all fit. */
export function overBudget(pages: readonly PageBytes[], budget: Budget): string[] {
  const over: string[] = [];
  for (const page of pages) {
    const scripts = total(page.scripts);
    const styles = total(page.styles);
    if (scripts > budget.scriptBytes) {
      over.push(
        `${page.name} (${page.path}) loads ${String(scripts)} bytes of script, over the budget of ${String(budget.scriptBytes)}`,
      );
    }
    if (styles > budget.styleBytes) {
      over.push(
        `${page.name} (${page.path}) loads ${String(styles)} bytes of CSS, over the budget of ${String(budget.styleBytes)}`,
      );
    }
  }
  return over;
}

/** A signed-in read of one dashboard path. */
export type Get = (path: string) => Promise<{ status: number; body: string }>;

/**
 * Fetches each page `runs` times after one warm-up, sizes its HTML and the
 * scripts and stylesheets it loads, and takes the median answer time.
 */
export async function measurePages(
  get: Get,
  pages: readonly Visit[],
  runs = 5,
): Promise<PageBytes[]> {
  const assets = new Map<string, Sized>();
  const asset = async (path: string): Promise<Sized> => {
    let found = assets.get(path);
    if (found === undefined) {
      const { status, body } = await get(path);
      if (status !== 200) throw new Error(`${path} answered ${String(status)}`);
      found = sized(path, body);
      assets.set(path, found);
    }
    return found;
  };
  const measured: PageBytes[] = [];
  for (const { name, path } of pages) {
    let html = "";
    const times: number[] = [];
    for (let run = 0; run <= runs; run += 1) {
      const startedAt = performance.now();
      const answer = await get(path);
      const ms = performance.now() - startedAt;
      if (answer.status !== 200) throw new Error(`${path} answered ${String(answer.status)}`);
      html = answer.body;
      if (run > 0) times.push(ms);
    }
    const { scripts, styles } = pageAssets(html);
    measured.push({
      name,
      path,
      html: sized(path, html),
      scripts: await Promise.all(scripts.map(asset)),
      styles: await Promise.all(styles.map(asset)),
      serverMs: median(times) ?? 0,
    });
  }
  return measured;
}

/** Browser timings for one page, in milliseconds from navigation start, each a median of runs. */
export interface PageTiming {
  path: string;
  domContentLoaded: number;
  load: number;
  interactive: number;
}

function kb(bytes: number): string {
  return `${(bytes / 1000).toFixed(1)} KB`;
}

function ms(value: number): string {
  return `${value.toFixed(0)} ms`;
}

/** A plain-text table of the measurement, one row per page. */
export function formatReport(pages: readonly PageBytes[], timings: readonly PageTiming[]): string {
  const header = [
    "Page",
    "HTML",
    "HTML gzip",
    "Script",
    "Script gzip",
    "CSS",
    "CSS gzip",
    "Server",
    "DCL",
    "Load",
    "TTI",
  ];
  const rows = pages.map((page) => {
    const timing = timings.find((t) => t.path === page.path);
    return [
      `${page.name} (${page.path})`,
      kb(page.html.bytes),
      kb(page.html.gzip),
      kb(total(page.scripts)),
      kb(total(page.scripts, "gzip")),
      kb(total(page.styles)),
      kb(total(page.styles, "gzip")),
      ms(page.serverMs),
      timing === undefined ? "-" : ms(timing.domContentLoaded),
      timing === undefined ? "-" : ms(timing.load),
      timing === undefined ? "-" : ms(timing.interactive),
    ];
  });
  const widths = header.map((cell, i) =>
    Math.max(cell.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  return [header, ...rows]
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
