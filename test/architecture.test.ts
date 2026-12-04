import { readFileSync, readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGES } from "../src/hermes/board.js";
import { statusReaction } from "../src/status-reactions.js";

const ROOT = join(import.meta.dirname, "..");
const THIS_FILE = "test/architecture.test.ts";

/**
 * A ratchet on a pattern the codebase should not repeat. The baseline lists the allowed count per
 * file; a file missing from it may have none. The test fails when a count rises above its
 * baseline, and when it falls below it, so the lower count is written down and kept.
 */
interface Rule {
  name: string;
  /** What to do instead when a count rises. */
  fix: string;
  applies: (file: string) => boolean;
  /** Each occurrence in one file, as a short excerpt for the failure message. */
  find: (source: string, file: string, sources: Sources) => string[];
  baseline: Record<string, number>;
}

type Sources = ReadonlyMap<string, string>;

function read(dir: string): Map<string, string> {
  const files = readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => posix.join(dir, file.split(sep).join("/")))
    .sort();
  return new Map(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
}

function matches(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map((match) => match[0].replace(/\s+/g, " ").slice(0, 80));
}

/** The source with the owner's own code cut out, from `start` up to the next `end`. */
function without(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  if (from < 0) return source;
  const to = source.indexOf(end, from + start.length);
  return source.slice(0, from) + (to < 0 ? "" : source.slice(to));
}

function inSrc(file: string): boolean {
  return file.startsWith("src/");
}

function page(file: string): boolean {
  return (
    file.startsWith("src/web/") &&
    !["src/web/context.ts", "src/web/html.ts", "src/web/http.ts"].includes(file)
  );
}

const EXPORT = /^export +(?:async +)?(?:function\*?|const|let|class|type|interface|enum) +(\w+)/gm;
const IMPORT = /^import +(?:type +)?\{([^}]*)\} +from +"(\.[^"]+)"/gm;

/** For each file, the names other files import from it. */
function imported(sources: Sources): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const [file, source] of sources) {
    for (const [, list = "", specifier = ""] of source.matchAll(IMPORT)) {
      const target = posix.join(posix.dirname(file), specifier).replace(/\.js$/, ".ts");
      const set = names.get(target) ?? new Set<string>();
      for (const item of list.split(",")) {
        const name = item
          .trim()
          .replace(/^type +/, "")
          .split(/ +as +/)[0];
        if (name) set.add(name);
      }
      names.set(target, set);
    }
  }
  return names;
}

let importedCache: { sources: Sources; names: Map<string, Set<string>> } | undefined;

function importedFrom(file: string, sources: Sources): Set<string> {
  if (importedCache?.sources !== sources) importedCache = { sources, names: imported(sources) };
  return importedCache.names.get(file) ?? new Set();
}

/** Every emoji `statusReaction` names, as a quoted literal anywhere else. */
const STATUS_EMOJI = new RegExp(
  `["'\`](?:${[...new Set(STAGES.map(statusReaction))]
    .filter((name): name is string => name !== undefined)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"))
    .join("|")})["'\`]`,
  "g",
);

/** The status reaction code in RequestThreads, which alone puts a reaction on a message. */
function showStatus(source: string): string {
  const from = source.indexOf("  private async showStatus(");
  return from < 0 ? "" : source.slice(from, source.indexOf("\n  }\n", from));
}

const RULES: Rule[] = [
  {
    name: "config version picked by scanning list()",
    fix: "Read the version with the config store's deployed, latest, or current, or add a read there.",
    applies: (file) => inSrc(file) && file !== "src/config/store.ts",
    find: (source) =>
      matches(
        source,
        /\bstore\.list\(\)\s*\.find\(|\.list\(\)\s*\.(?:find|filter)\(\s*\(?\s*\w+\s*\)?\s*=>[^;]*?\.state\s*[!=]==/g,
      ),
    baseline: {},
  },
  {
    name: "issue key built outside issueKey",
    fix: "Build the key with issueKey from src/factory/intake.ts.",
    applies: inSrc,
    find: (source, file) =>
      (file === "src/factory/intake.ts"
        ? without(source, "export function issueKey(", "\n}\n")
        : source
      )
        .split("\n")
        .filter((line) => line.includes("toLowerCase()") && line.includes("}#${"))
        .map((line) => line.trim().slice(0, 80)),
    baseline: { "src/factory/issue-tools.ts": 1 },
  },
  {
    name: "task stage changed outside Pipeline.changeStage",
    fix: "Change the stage through Pipeline.changeStage in src/factory/pipeline.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/tasks.ts",
    find: (source, file) =>
      matches(
        file === "src/factory/pipeline.ts"
          ? without(source, "  private async changeStage(", "\n  private ")
          : source,
        /\btasks\.transition\(/g,
      ),
    baseline: { "src/factory/intake.ts": 1 },
  },
  {
    name: "setInterval outside LoopRunner",
    fix: "Start the loop with LoopRunner in src/loops.ts and list it in serviceLoops.",
    applies: (file) => inSrc(file) && file !== "src/loops.ts",
    find: (source) => matches(source, /\bsetInterval\(/g),
    baseline: {},
  },
  {
    name: "page module renders or reads its request by hand",
    fix: "Use the route context's render, notFound, storeDown, and form from src/web/context.ts.",
    applies: page,
    find: (source) => matches(source, /(?<![\w.])(?:sendHtml|layout|pageHead|readBody)\(/g),
    baseline: {},
  },
  {
    name: "child_process imported outside the exec module",
    fix: "Run the command through exec, start, or runSync in src/exec.ts.",
    applies: (file) => inSrc(file) && file !== "src/exec.ts",
    find: (source) => matches(source, /["'](?:node:)?child_process["']/g),
    baseline: {},
  },
  {
    name: "SELECT *",
    fix: "List the columns the read needs.",
    applies: inSrc,
    find: (source) => matches(source, /\bSELECT\s+\*/g),
    baseline: {
      "src/config/store.ts": 7,
      "src/factory/chat-changes.ts": 2,
      "src/factory/intake.ts": 6,
      "src/factory/mcp.ts": 1,
      "src/factory/reports.ts": 3,
      "src/factory/screener.ts": 4,
      "src/factory/suggestions.ts": 3,
      "src/factory/tasks.ts": 6,
      "src/t3/events.ts": 5,
      "src/workers/manager.ts": 4,
    },
  },
  {
    name: "SQL in a dashboard module",
    fix: "Move the query into the store module that owns its table and call it from the route.",
    applies: (file) => file.startsWith("src/web/"),
    find: (source) =>
      matches(
        source,
        /\.prepare\(|\b(?:SELECT\s+[\w*]|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/g,
      ),
    baseline: {},
  },
  {
    name: "status reaction emoji named outside statusReaction",
    fix: "Take the emoji from statusReaction in src/status-reactions.ts.",
    applies: (file) => inSrc(file) && file !== "src/status-reactions.ts",
    find: (source) => matches(source, STATUS_EMOJI),
    baseline: {},
  },
  {
    name: "Slack reaction set outside RequestThreads.showStatus",
    fix: "Show a task's state through showStatus in src/request-threads.ts, which takes it from statusReaction.",
    applies: (file) => inSrc(file) && file !== "src/slack.ts",
    find: (source, file) =>
      matches(
        file === "src/request-threads.ts" ? source.replace(showStatus(source), "") : source,
        /\.(?:un)?react\(/g,
      ),
    baseline: {},
  },
  {
    name: "export with no importer",
    fix: "Remove the export keyword, or delete the code if nothing uses it.",
    applies: inSrc,
    find: (source, file, sources) => {
      const used = importedFrom(file, sources);
      return [...source.matchAll(EXPORT)]
        .map((match) => match[1] ?? "")
        .filter((name) => !used.has(name));
    },
    baseline: {
      "src/baseline.ts": 2,
      "src/config/agents.ts": 1,
      "src/config/backup.ts": 2,
      "src/config/effort.ts": 1,
      "src/config/jobs.ts": 1,
      "src/config/resource-alerts.ts": 1,
      "src/config/shipped.ts": 1,
      "src/config/starter-skills.ts": 2,
      "src/config/store.ts": 4,
      "src/discord.ts": 2,
      "src/exec.ts": 3,
      "src/factory/analytics.ts": 1,
      "src/factory/attachments.ts": 3,
      "src/factory/chart-image.ts": 2,
      "src/factory/chart.ts": 1,
      "src/factory/chat-changes.ts": 4,
      "src/factory/chat-files.ts": 1,
      "src/factory/chat-search.ts": 4,
      "src/factory/gate.ts": 3,
      "src/factory/github.ts": 4,
      "src/factory/intake.ts": 8,
      "src/factory/issue-tools.ts": 2,
      "src/factory/limits.ts": 3,
      "src/factory/mcp.ts": 1,
      "src/factory/pipeline.ts": 1,
      "src/factory/plot.ts": 4,
      "src/factory/pr-evidence.ts": 6,
      "src/factory/pr-tools.ts": 5,
      "src/factory/project-code.ts": 3,
      "src/factory/project-context.ts": 4,
      "src/factory/reports.ts": 8,
      "src/factory/research.ts": 3,
      "src/factory/screener.ts": 2,
      "src/factory/stats.ts": 5,
      "src/factory/suggestions.ts": 2,
      "src/factory/survey.ts": 4,
      "src/factory/tasks.ts": 1,
      "src/factory/tool.ts": 1,
      "src/factory/usage.ts": 8,
      "src/hermes/board.ts": 2,
      "src/hermes/factory-model.ts": 2,
      "src/hermes/model.ts": 1,
      "src/hermes/profiles.ts": 5,
      "src/hermes/setup.ts": 2,
      "src/host-health.ts": 2,
      "src/install.ts": 2,
      "src/loops.ts": 1,
      "src/machine-use.ts": 2,
      "src/messaging.ts": 4,
      "src/metrics.ts": 1,
      "src/request-threads.ts": 1,
      "src/resource-alerts.ts": 1,
      "src/self-update.ts": 1,
      "src/server.ts": 1,
      "src/slack.ts": 1,
      "src/store.ts": 1,
      "src/t3/adapter.ts": 4,
      "src/t3/auth.ts": 1,
      "src/t3/events.ts": 4,
      "src/t3/follower.ts": 1,
      "src/t3/threads.ts": 1,
      "src/update-branch.ts": 1,
      "src/update.ts": 2,
      "src/version-check.ts": 1,
      "src/web/admissions.ts": 1,
      "src/web/assets.ts": 1,
      "src/web/charts.ts": 2,
      "src/web/config-page.ts": 2,
      "src/web/deploys.ts": 1,
      "src/web/evidence.ts": 1,
      "src/web/factory.ts": 2,
      "src/web/handoffs.ts": 2,
      "src/web/html.ts": 12,
      "src/web/model.ts": 2,
      "src/web/needs-owner.ts": 1,
      "src/web/notice-groups.ts": 2,
      "src/web/versions.ts": 1,
      "src/web/work.ts": 1,
      "src/workers/config-repo.ts": 2,
      "src/workers/manager.ts": 6,
      "src/workers/scripts.ts": 3,
    },
  },
];

/** Each file's count for a rule, with its excerpts, for files with at least one match. */
function measure(rule: Rule, sources: Sources): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [file, source] of sources) {
    if (!rule.applies(file)) continue;
    const hits = rule.find(source, file, sources);
    if (hits.length > 0) found.set(file, hits);
  }
  return found;
}

/** The failures for one rule: each file whose count differs from its baseline. */
function compare(rule: Rule, found: Map<string, string[]>): string[] {
  const files = [...new Set([...found.keys(), ...Object.keys(rule.baseline)])].sort();
  return files.flatMap((file) => {
    const hits = found.get(file) ?? [];
    const count = hits.length;
    const baseline = rule.baseline[file] ?? 0;
    if (count > baseline) {
      return [
        `${rule.name}: ${file} has ${String(count)}, baseline ${String(baseline)}. ` +
          `Fix the code: ${rule.fix} Found: ${hits.join(" | ")}`,
      ];
    }
    if (count < baseline) {
      return [
        `${rule.name}: ${file} has ${String(count)}, baseline ${String(baseline)}. ` +
          `Lower the baseline in ${THIS_FILE} to ${String(count)}.`,
      ];
    }
    return [];
  });
}

describe("architecture ratchet", () => {
  const sources = new Map([...read("src"), ...read("test")]);

  it.each(RULES.map((rule) => [rule.name, rule] as const))("%s", (_name, rule) => {
    expect(compare(rule, measure(rule, sources))).toEqual([]);
  });

  it("takes the Slack status reaction from statusReaction alone", () => {
    const body = showStatus(sources.get("src/request-threads.ts") ?? "");
    // The emoji it adds is the one statusReaction gives, unchanged.
    const chosen = /\bconst (\w+) = statusReaction\(\w+\);/.exec(body)?.[1];
    expect(chosen).toBeDefined();
    const emoji = [...body.matchAll(/\.react\([^)]*,\s*([^,)]+?)\s*\)/g)].map((call) => call[1]);
    expect(emoji).toEqual([chosen]);
    // Nothing reassigns the chosen emoji before it is added.
    expect(body.match(new RegExp(`\\b${chosen ?? "-"}\\b\\s*(?:=[^=]|\\?\\?=)`, "g"))).toEqual([
      `${chosen ?? ""} = `,
    ]);
  });

  it("lists baselines only for files that exist and that the rule covers", () => {
    const stale = RULES.flatMap((rule) =>
      Object.keys(rule.baseline)
        .filter((file) => !sources.has(file) || !rule.applies(file))
        .map((file) => `${rule.name}: ${file}`),
    );
    expect(stale).toEqual([]);
  });

  describe("comparison", () => {
    const rule: Rule = {
      name: "example",
      fix: "Do it the owner's way.",
      applies: inSrc,
      find: (source) => matches(source, /\bbad\(/g),
      baseline: { "src/a.ts": 1 },
    };
    const run = (files: Record<string, string>): string[] =>
      compare(rule, measure(rule, new Map(Object.entries(files))));

    it("passes when each count equals its baseline", () => {
      expect(run({ "src/a.ts": "bad(1);", "src/b.ts": "good();" })).toEqual([]);
    });

    it("fails when a count rises, naming the rule, file, count, and baseline and saying to fix the code", () => {
      expect(run({ "src/a.ts": "bad(1); bad(2);" })).toEqual([
        "example: src/a.ts has 2, baseline 1. Fix the code: Do it the owner's way. Found: bad( | bad(",
      ]);
    });

    it("treats a file missing from the baseline as a ban", () => {
      expect(run({ "src/a.ts": "bad(1);", "src/b.ts": "bad(2);" })).toEqual([
        "example: src/b.ts has 1, baseline 0. Fix the code: Do it the owner's way. Found: bad(",
      ]);
    });

    it("fails when a count falls, saying to lower the baseline", () => {
      expect(run({ "src/a.ts": "good();" })).toEqual([
        `example: src/a.ts has 0, baseline 1. Lower the baseline in ${THIS_FILE} to 0.`,
      ]);
    });

    it("ignores files the rule does not cover", () => {
      expect(run({ "src/a.ts": "bad(1);", "test/a.test.ts": "bad(2);" })).toEqual([]);
    });

    it("counts an export another file imports as used, under any alias or as a type", () => {
      const exports = RULES.find((item) => item.name === "export with no importer");
      const files = new Map([
        [
          "src/x/a.ts",
          "export function used() {}\nexport type Shape = 1;\nexport const alias = 1;\nexport class Unused {}\n",
        ],
        [
          "src/b.ts",
          'import { used, type Shape } from "./x/a.js";\nimport { alias as other } from "./x/a.js";\n',
        ],
      ]);
      expect(exports && [...measure(exports, files)]).toEqual([["src/x/a.ts", ["Unused"]]]);
    });
  });
});
