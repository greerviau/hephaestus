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

/** Schedule wording in a string: day names, "of each month", "Every day", "Weekdays at", and the like. */
const SCHEDULE_WORDS =
  /["'`][^"'`\n]*?\b(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)(?:days\b|day at\b)|of each month|Every (?:day|hour|\$\{[^}]*\} hours)\b|Weekdays at|at minute \d)/g;

/**
 * The MCP tool modules and the project readers they hold, which resolve a repo through
 * FactoryProjects; intake and the pipeline match a repo to the config on their own.
 */
function projectTool(file: string, source: string): boolean {
  return (
    file.startsWith("src/factory/") &&
    file !== "src/factory/projects.ts" &&
    (/^import \{[^}]*\btool\b[^}]*\} from "\.\/tool\.js"/m.test(source) ||
      /^export class Project\w+ \{/m.test(source))
  );
}

/** An owner/repo#number label written as a template, with the repo in the first placeholder. */
const ISSUE_LABEL = /\$\{[^{}]*\b\w*[Rr]epo\w*\b[^{}]*\}#\$\{/g;

/** A repo's name lowercased by hand, as a value or the expression a member chain ends in. */
const REPO_FOLD =
  /\b(?:\w+\??\.)*\w*(?:repo|Repo)(?:sitory)?(?:_url|_name|Name|Url)?\??\.toLowerCase\(\)/g;

/** A scan of the config's projects that matches each name against a repo. */
const PROJECT_SCAN =
  /\bprojects\b[^;\n]*\)\s*\.(?:find|findIndex|some|every|filter)\(\s*\(?\s*\[?\s*\w+\s*\]?\s*\)?\s*=>[^;]*?\bsameRepo\(/g;

/** A repo matched against the config's projects by hand, or the refusal of one written out. */
const PROJECT_LOOKUP =
  /\bprojectKey\(|\bprojectFor\(|\bnew NotAFactoryProjectError\(|is not a factory project\.`|\bprojects\b[^;\n]*\)\s*\.find\(/g;

/** The repo argument's schema, written out instead of imported. */
const REPO_SCHEMA = /\.describe\(\s*["'`]owner\/repo of a factory project["'`]\s*\)/g;

/** A module that reads a chat platform through its client. */
function chatModule(file: string, source: string): boolean {
  return (
    inSrc(file) &&
    !["src/slack.ts", "src/discord.ts", "src/messaging.ts"].includes(file) &&
    /^import [^;]* from "(?:\.\.?\/)+(?:slack|discord)\.js";/m.test(source)
  );
}

/** A Slack or Discord channel ID shape written as a regex literal. */
const CHAT_ID_SHAPE = /\/\^\[[CDGUW]+\][^/\n]*\/|\/\^\\d(?:\+|\{\d+,\d*\})\$\//g;

/** A Discord ID or a Slack timestamp turned into a number to order or time it. */
const CHAT_ORDER = /\bBigInt\(|\bNumber\(\s*[\w.]*\bts\s*\)|\bts\.split\(/g;

/** A coding thread's kind mapped to its role's name, as a key or a comparison. */
const THREAD_ROLE =
  /\b(?:implement|review)["']?\s*:\s*["'](?:engineer|reviewer)["']|["'](?:implement|review)["']\s*\)?\s*\?\s*["'](?:engineer|reviewer)["']/g;

/** A chat endpoint that lists messages, named in a read. */
/**
 * Event log text TaskStore owns: a stage kind, the finished stages, an escalation's "to the"
 * prefix, a merge gate's "PR #N at" prefix, its no-review marker, and the end of validation's text.
 */
const TASK_EVENT_TEXT =
  /["'`]stage:|'Done', 'Abandoned'|["'`]to the (?:owner|lead|\$\{)|\/\^to the |PR #(?:\$\{[^}]*\}|\(\\d\+\)) at |needs no review|(?:checks passed|no checks ran) on (?:\$\{|["'`])/g;
const CHAT_READ = /\bconversations\.(?:history|replies)\b|\/messages\?/g;

/** The services FactoryServices builds, as the class names ToolServices and OptionalServices list. */
function toolServiceClasses(sources: Sources): string[] {
  const source = sources.get("src/factory/services.ts") ?? "";
  return ["interface ToolServices {", "interface OptionalServices {"].flatMap((start) => {
    const from = source.indexOf(start);
    if (from < 0) return [];
    const body = source.slice(from, source.indexOf("\n}\n", from));
    return [...body.matchAll(/^ {2}\w+: ([A-Z]\w*);$/gm)].map((match) => match[1] ?? "");
  });
}

/** The MCP server, the tool context, and the tool modules, which take their services built. */
function toolServer(file: string, source: string): boolean {
  return (
    ["src/factory/mcp.ts", "src/factory/tool.ts"].includes(file) ||
    (file.startsWith("src/factory/") &&
      file !== "src/factory/services.ts" &&
      /^import \{[^}]*\btool\b[^}]*\} from "\.\/tool\.js"/m.test(source))
  );
}

/** A role's guard written out: a test of the screener or auditor role, or a call to a run's guard. */
const ROLE_GUARD =
  /\brole\s*[!=]==?\s*["'](?:screener|auditor)["']|(?<!\bguard)\.(?:charge|scope|markRateLimited)\(|\bisRateLimited\(/g;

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
    baseline: {},
  },
  {
    name: "issue label built outside issueLabel",
    fix: "Name the issue with issueLabel from src/factory/intake.ts.",
    applies: inSrc,
    find: (source, file) =>
      matches(
        file === "src/factory/intake.ts"
          ? without(
              without(source, "export function issueKey(", "\n}\n"),
              "export function issueLabel(",
              "\n}\n",
            )
          : source,
        ISSUE_LABEL,
      ),
    // Messages written before issueLabel existed; each new label calls it.
    baseline: {
      "src/factory/analytics.ts": 1,
      "src/factory/chat-control-tools.ts": 2,
      "src/factory/github.ts": 13,
      "src/factory/intake.ts": 16,
      "src/factory/lead-runs.ts": 1,
      "src/factory/pipeline.ts": 2,
      "src/factory/pr-evidence.ts": 2,
      "src/factory/pr-tools.ts": 1,
      "src/factory/suggestions.ts": 5,
      "src/factory/tasks.ts": 2,
      "src/request-threads.ts": 2,
      "src/web/admissions.ts": 1,
      "src/web/evidence.ts": 1,
      "src/web/factory.ts": 1,
      "src/web/script-pages.ts": 1,
      "src/web/triage.ts": 4,
      "src/web/work.ts": 1,
    },
  },
  {
    name: "repo case folded outside sameRepo",
    fix: "Compare repos with sameRepo, or fold one with repoKey, from src/config/document.ts.",
    applies: (file) => inSrc(file) && file !== "src/config/document.ts",
    find: (source) => matches(source, REPO_FOLD),
    baseline: {},
  },
  {
    name: "project looked up by hand outside projectKey",
    fix: "Find the project with projectKey or projectFor from src/config/document.ts, or FactoryProjects.",
    applies: (file) => inSrc(file) && file !== "src/config/document.ts",
    find: (source) => matches(source, PROJECT_SCAN),
    baseline: {},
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
    name: "tool text cut outside cut",
    fix: "Cut the text with cut from src/factory/tool.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/tool.ts",
    find: (source) =>
      matches(source, /\bfunction cut\(|\[cut: \$\{String\([^)]*\)\} more characters\]/g),
    baseline: {},
  },
  {
    name: "month names outside MONTHS",
    fix: "Import MONTHS from src/time.ts.",
    applies: (file) => inSrc(file) && file !== "src/time.ts",
    find: (source) => matches(source, /["']Jan["'],\s*["']Feb["']/g),
    baseline: {},
  },
  {
    name: "zone clock read outside src/time.ts",
    fix: "Read a zone's clock, offset, or name with wallClock, zoneOffsetMs, fromWall, or canonicalZone from src/time.ts.",
    applies: (file) => inSrc(file) && file !== "src/time.ts",
    find: (source) =>
      matches(source, /\b(?:new\s+)?Intl\.DateTimeFormat\([^)]*?\b(?:timeZone|hourCycle)\b/g),
    baseline: {},
  },
  {
    name: "list phrase outside sentenceList",
    fix: "Join the items with sentenceList from src/web/html.ts.",
    applies: (file) => inSrc(file) && file !== "src/web/html.ts",
    find: (source) => matches(source, /\.join\(", "\)\}, and \$\{/g),
    baseline: {},
  },
  {
    name: "count, rounding, percentile, or median written outside numbers",
    fix: "Import plural, round, percentile, or median from src/factory/numbers.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/numbers.ts",
    find: (source) =>
      matches(
        source,
        /\b(?:function|const) (?:plural|round|percentile|median)\b|\bMath\.ceil\(\w+ \* \w+\.length\)|\.length % 2 === 1 \?|\$\{\w+ === 1 \? "" : "s"\}|\$\{\w+ === 1 \? \w+ : \w+\}/g,
      ),
    baseline: {},
  },
  {
    name: "schedule put into words outside describeCron",
    fix: "Put the cron schedule into words with describeCron from src/web/schedule-words.ts.",
    applies: (file) => inSrc(file) && file !== "src/web/schedule-words.ts",
    find: (source) => matches(source, SCHEDULE_WORDS),
    baseline: {},
  },
  {
    name: "audit setting checked outside auditFaults",
    fix: "Check an audit's settings with auditFaults from src/config/audit.ts, and word its faults where you show them.",
    applies: (file) => inSrc(file) && file !== "src/config/audit.ts",
    find: (source) =>
      /config\/audit\.js/.test(source)
        ? matches(source, /[<>]=?\s*MAX_AUDIT_\w+|\bMAX_AUDIT_\w+\s*[<>]|\bparseCron\(/g)
        : [],
    // The scheduler reads a schedule that validation has already accepted, to find its next run.
    baseline: { "src/factory/audit.ts": 1 },
  },
  {
    name: "schedule field outside the schedule picker",
    fix: "Render the schedule with schedulePicker or cronPicker from src/web/schedule-picker.ts.",
    applies: (file) => inSrc(file) && file !== "src/web/schedule-picker.ts",
    find: (source) =>
      matches(
        source,
        /data-schedule-words|["'`]\/schedule-words\b|<input[^>]*name="(?:schedule|days)"/g,
      ),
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
      "src/factory/intake.ts": 5,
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
    name: "task_events read outside the store modules",
    fix: "Read the task events through a TaskStore method in src/factory/tasks.ts, or add one there.",
    applies: (file) => inSrc(file) && file !== "src/factory/tasks.ts" && file !== "src/store.ts",
    find: (source) => matches(source, /\b(?:FROM|JOIN)\s+task_events\b/g),
    // The reports read every task's events in their own joins; doneTasks owns which tasks are done.
    baseline: {
      "src/factory/analytics.ts": 2,
      "src/factory/chart.ts": 1,
      "src/factory/plot.ts": 1,
      "src/factory/stats.ts": 2,
    },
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
    name: "commit history read outside ChangeHotspots",
    fix: "Read change history through ChangeHotspots in src/factory/hotspots.ts, which keeps its day-long cache.",
    applies: (file) => inSrc(file) && file !== "src/factory/hotspots.ts",
    find: (source) => matches(source, /\.recentChanges\b|\{[^}]*\brecentChanges\b[^}]*\}\s*=/g),
    baseline: {},
  },
  {
    name: "factory project resolved outside FactoryProjects",
    fix: "Resolve the repo with FactoryProjects.resolve from src/factory/projects.ts.",
    applies: inSrc,
    find: (source, file) => (projectTool(file, source) ? matches(source, PROJECT_LOOKUP) : []),
    baseline: {},
  },
  {
    name: "repo argument schema outside FactoryProjects",
    fix: "Import the repo schema from src/factory/projects.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/projects.ts",
    find: (source) => matches(source, REPO_SCHEMA),
    baseline: {},
  },
  {
    name: "chat message read outside its one client method",
    fix: "Read the messages through SlackApi.history or replies in src/slack.ts, or DiscordApi.messages in src/discord.ts.",
    applies: inSrc,
    find: (source) => matches(source, CHAT_READ),
    baseline: { "src/slack.ts": 2, "src/discord.ts": 1 },
  },
  {
    name: "chat ID or timestamp ordered outside its client",
    fix: "Order Slack timestamps with tsOrder or tsMillis from src/slack.ts, and Discord IDs with compareIds from src/discord.ts.",
    applies: (file) => inSrc(file) && file !== "src/slack.ts" && file !== "src/discord.ts",
    find: (source) => matches(source, CHAT_ORDER),
    baseline: {},
  },
  {
    name: "chat channel ID shape outside PLATFORMS",
    fix: "Check the ID against the platform's idShape in PLATFORMS from src/messaging.ts.",
    applies: inSrc,
    find: (source, file) => (chatModule(file, source) ? matches(source, CHAT_ID_SHAPE) : []),
    baseline: {},
  },
  {
    name: "thread role named outside ROLE_LABELS",
    fix: "Name a coding thread's role with ROLE_LABELS from src/factory/stats.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/stats.ts",
    find: (source) => matches(source, THREAD_ROLE),
    baseline: {},
  },
  {
    name: "task event kind, finished stages, or event detail spelled outside TaskStore",
    fix: "Build event kinds with stageKind, stageKinds, or kindStage, the finished stages with finishedSql or unfinishedSql, and the escalation, merge gate, and end of validation details with escalationDetail, readEscalation, gateDetail, readGateDetail, validatedDetail, or mergeHadNoChecks, from src/factory/tasks.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/tasks.ts" && file !== "src/store.ts",
    find: (source) => matches(source, TASK_EVENT_TEXT),
    baseline: {},
  },
  {
    name: "tool service built outside FactoryServices",
    fix: "Build the service in FactoryServices in src/factory/services.ts and list it in ToolServices.",
    applies: (file) => inSrc(file) && file.startsWith("src/factory/"),
    find: (source, file, sources) => {
      if (!toolServer(file, source)) return [];
      const classes = toolServiceClasses(sources);
      return classes.length === 0
        ? []
        : matches(source, new RegExp(`\\bnew (?:${classes.join("|")})\\(`, "g"));
    },
    baseline: {},
  },
  {
    name: "role guard outside FactoryServices",
    fix: "Give the role's charge, scope, and error handling in FactoryServices.guard in src/factory/services.ts.",
    applies: (file) => file === "src/factory/mcp.ts" || file === "src/factory/tool.ts",
    find: (source) => matches(source, ROLE_GUARD),
    baseline: {},
  },
  {
    name: "pause key outside FactoryPause",
    fix: "Read or change the factory's or a project's pause through FactoryPause in src/factory/pause.ts.",
    applies: (file) => inSrc(file) && file !== "src/factory/pause.ts",
    find: (source) => matches(source, /\bfactory_paused(?:_projects)?\b/g),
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
    baseline: {},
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

    it("catches a project reader that resolves a repo or writes the repo schema on its own", () => {
      const named = (name: string): Rule => {
        const found = RULES.find((item) => item.name === name);
        if (found === undefined) throw new Error(`no rule ${name}`);
        return found;
      };
      const lookup = named("factory project resolved outside FactoryProjects");
      const schema = named("repo argument schema outside FactoryProjects");
      const reader = (code: string): Map<string, string> =>
        new Map([["src/factory/project-code.ts", `export class ProjectCode {\n${code}\n}`]]);
      const tools = (code: string): Map<string, string> =>
        new Map([
          ["src/factory/issue-tools.ts", `import { cut, tool } from "./tool.js";\n${code}`],
        ]);
      for (const code of [
        "const name = projectKey(this.config().projects, repo);",
        "const project = projectFor(config.projects, repo);",
        "if (key === undefined) throw new NotAFactoryProjectError(repo);",
        "throw new Error(`${repo} is not a factory project.`);",
        "const name = Object.keys(this.projects()).find((each) => each === repo);",
        "const found = this.projects.names().find((name) => name.toLowerCase() === repo);",
      ]) {
        expect([...measure(lookup, reader(code)).keys()], code).toEqual([
          "src/factory/project-code.ts",
        ]);
        expect([...measure(lookup, tools(code)).keys()], code).toEqual([
          "src/factory/issue-tools.ts",
        ]);
      }
      for (const code of [
        "const name = this.projects.resolve(repo);",
        "const repos = this.projects.names();",
        "task.repo.toLowerCase() === args.repo.toLowerCase()",
      ])
        expect(measure(lookup, reader(code)).size, code).toBe(0);
      // Intake and the pipeline match repos to the config themselves; the rule leaves them alone.
      expect(
        measure(lookup, new Map([["src/factory/intake.ts", "projectFor(config.projects, repo);"]]))
          .size,
      ).toBe(0);

      const written = 'const repo = z.string().describe("owner/repo of a factory project");';
      expect([...measure(schema, new Map([["src/factory/mcp.ts", written]])).keys()]).toEqual([
        "src/factory/mcp.ts",
      ]);
      expect(measure(schema, new Map([["src/factory/projects.ts", written]])).size).toBe(0);
      expect(
        measure(schema, new Map([["src/factory/mcp.ts", 'import { repo } from "./projects.js";']]))
          .size,
      ).toBe(0);
    });

    it("catches a thread kind mapped to a role name outside ROLE_LABELS", () => {
      const rule = RULES.find((item) => item.name === "thread role named outside ROLE_LABELS");
      if (rule === undefined) throw new Error("no rule");
      const mapping = 'const ROLES = { implement: "engineer", review: "reviewer" };';
      for (const file of ["src/factory/plot.ts", "src/factory/analytics.ts"]) {
        for (const code of [
          mapping,
          'const role = row.kind === "implement" ? "engineer" : "reviewer";',
        ]) {
          expect([...measure(rule, new Map([[file, code]])).keys()], code).toEqual([file]);
        }
        const imported = "const role = ROLE_LABELS[row.kind] ?? row.kind;";
        expect(measure(rule, new Map([[file, imported]])).size).toBe(0);
      }
      expect(measure(rule, new Map([["src/factory/stats.ts", mapping]])).size).toBe(0);
    });

    it("catches a stage kind, finished stages, or event detail spelled outside TaskStore", () => {
      const rule = RULES.find((item) => item.name.startsWith("task event kind"));
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        'if (event.kind === "stage:Done") return;',
        "WHERE e.kind IN ('stage:Reviewing', 'stage:Merging')",
        "WHERE stage NOT IN ('Done', 'Abandoned')",
        "const match = /^to the (\\S+?):\\s*([\\s\\S]*)$/.exec(row.detail);",
        'return detail.startsWith("to the owner") ? reason : undefined;',
        'await this.changeStage(task.id, "Escalated", `to the ${to}: ${reason}`);',
        "const pr = /^PR #(\\d+) at ([0-9a-f]+)/.exec(event.detail)?.[1];",
        "const detail = `PR #${String(pr.number)} at ${pr.headSha}`;",
        'const skipped = event.detail.includes("needs no review");',
        'const unchecked = event.detail.startsWith("no checks ran on ");',
      ])
        expect([...measure(rule, new Map([["src/factory/stats.ts", code]])).keys()], code).toEqual([
          "src/factory/stats.ts",
        ]);
      for (const code of [
        'if (event.kind === stageKind("Done")) return;',
        "WHERE ${unfinishedSql()}",
        "const escalation = readEscalation(row.detail);",
        'await this.changeStage(task.id, "Escalated", escalationDetail(to, reason));',
        "const gate = readGateDetail(event.detail);",
        "return `PR #${String(task.prNumber ?? 0)} is in review.`;",
        "await board.handBack(id, `Escalated to the lead: ${note}`);",
      ])
        expect(measure(rule, new Map([["src/factory/stats.ts", code]])).size, code).toBe(0);
      const owned = "const match = /^to the (owner|lead): ([\\s\\S]*)$/.exec(detail);";
      expect(measure(rule, new Map([["src/factory/tasks.ts", owned]])).size).toBe(0);
    });

    it("catches an issue label built outside issueLabel", () => {
      const rule = RULES.find((item) => item.name === "issue label built outside issueLabel");
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        "parent: `${member.parent.repo}#${String(member.parent.number)}`,",
        "throw new Error(`${target.repo}#${String(number)} now answers as ${answered}.`);",
        "const label = (ref: IssueRef): string => `${ref.repo}#${String(ref.number)}`;",
      ])
        expect(
          [...measure(rule, new Map([["src/factory/issue-tools.ts", code]])).keys()],
          code,
        ).toEqual(["src/factory/issue-tools.ts"]);
      for (const code of [
        "parent: issueLabel(member.parent),",
        "const key = issueKey({ repo, number });",
        "const step = `${String(value)}#${String(which)}`;",
        "const ref = `#${String(number)}`;",
      ])
        expect(measure(rule, new Map([["src/factory/issue-tools.ts", code]])).size, code).toBe(0);
      const owner =
        "export function issueLabel(ref: { repo: string; number: number }): string {\n  return `${ref.repo}#${String(ref.number)}`;\n}\n";
      expect(measure(rule, new Map([["src/factory/intake.ts", owner]])).size).toBe(0);
      expect(
        measure(rule, new Map([["src/factory/audit.ts", owner]])).get("src/factory/audit.ts"),
      ).toHaveLength(1);
    });

    it("catches a repo's case folded outside its owner", () => {
      const rule = RULES.find((item) => item.name === "repo case folded outside sameRepo");
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        "if (repo.toLowerCase() !== run.repo.toLowerCase()) throw new Error(repo);",
        "tasks.filter((task) => task.repo.toLowerCase() === name);",
        "const key = repo.toLowerCase();",
        "const own = `/repos/${repo.toLowerCase()}`;",
        'issue.repository_url?.toLowerCase().endsWith("/repos/octo/app");',
        "const same = (a: string) => a === ownerRepo.toLowerCase();",
      ])
        expect([...measure(rule, new Map([["src/factory/audit.ts", code]])).keys()], code).toEqual([
          "src/factory/audit.ts",
        ]);
      for (const code of [
        "if (!sameRepo(repo, run.repo)) throw new Error(repo);",
        "const key = repoKey(repo);",
        "escapeHtml(typeLabel(report).toLowerCase());",
        "const reports = all.map((item) => item.label.toLowerCase());",
        "worker.ownerLabels.filter((each) => each.toLowerCase() !== name);",
      ])
        expect(measure(rule, new Map([["src/factory/audit.ts", code]])).size, code).toBe(0);
      expect(
        measure(rule, new Map([["src/config/document.ts", "return repo.toLowerCase();"]])).size,
      ).toBe(0);
    });

    it("catches a project looked up by hand outside projectKey", () => {
      const rule = RULES.find(
        (item) => item.name === "project looked up by hand outside projectKey",
      );
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        "return Object.keys(this.options.config()?.projects ?? {}).some((key) => sameRepo(key, repo));",
        "const name = Object.keys(config.projects).find((name) => sameRepo(name, repo));",
        "const found = Object.entries(document.projects).find(([name]) =>\n  sameRepo(name, repo),\n)?.[1];",
      ])
        expect(
          [...measure(rule, new Map([["src/factory/suggestions.ts", code]])).keys()],
          code,
        ).toEqual(["src/factory/suggestions.ts"]);
      for (const code of [
        "return projectKey(this.options.config()?.projects, repo) !== undefined;",
        "Object.entries(base.document.projects).filter(([name]) => name !== repo);",
        "tasks.filter((task) => sameRepo(task.repo, repo));",
      ])
        expect(measure(rule, new Map([["src/factory/suggestions.ts", code]])).size, code).toBe(0);
      expect(
        measure(
          rule,
          new Map([
            [
              "src/config/document.ts",
              "return Object.keys(projects).find((name) => sameRepo(name, repo));",
            ],
          ]),
        ).size,
      ).toBe(0);
    });

    it("catches a copy of a numbers helper outside its owner", () => {
      const rule = RULES.find(
        (item) => item.name === "count, rounding, percentile, or median written outside numbers",
      );
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        "const plural = (n: number, one: string): string => `${String(n)} ${one}`;",
        "function plural(count: number, noun: string): string {",
        'return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;',
        "return `${String(n)} ${n === 1 ? one : many}`;",
        "function percentile(sorted: number[], p: number): number | null {",
        "const index = Math.ceil(p * sorted.length) - 1;",
        "function median(values: number[]): number | null {",
        "return sorted.length % 2 === 1 ? upper : (lower + upper) / 2;",
        "function round(value: number, places = 1): number {",
      ])
        expect([...measure(rule, new Map([["src/factory/stats.ts", code]])).keys()], code).toEqual([
          "src/factory/stats.ts",
        ]);
      for (const code of [
        'import { median, percentile, plural, round } from "./numbers.js";',
        "const rounds = done.map((row) => row.rounds);",
        "const middle = median(values);",
      ])
        expect(measure(rule, new Map([["src/factory/stats.ts", code]])).size, code).toBe(0);
      expect(
        measure(rule, new Map([["src/factory/numbers.ts", "function median(v: number[]) {}"]]))
          .size,
      ).toBe(0);
    });

    it("catches a pause key read or written outside FactoryPause", () => {
      const rule = RULES.find((item) => item.name === "pause key outside FactoryPause");
      if (rule === undefined) throw new Error("no rule");
      for (const code of [
        'const paused = getMeta(db, "factory_paused") === "1";',
        "setMeta(db, 'factory_paused_projects', JSON.stringify([]));",
        "db.prepare(\"SELECT value FROM meta WHERE key = 'factory_paused'\").get();",
      ])
        expect([...measure(rule, new Map([["src/services.ts", code]])).keys()], code).toEqual([
          "src/services.ts",
        ]);
      expect(
        measure(rule, new Map([["src/services.ts", "const paused = pause.paused();"]])).size,
      ).toBe(0);
      expect(
        measure(rule, new Map([["src/factory/pause.ts", 'const PAUSED_KEY = "factory_paused";']]))
          .size,
      ).toBe(0);
    });

    it("catches a zone's clock read with its own formatter outside src/time.ts", () => {
      const rule = RULES.find((item) => item.name === "zone clock read outside src/time.ts");
      if (rule === undefined) throw new Error("no rule");
      const file = "src/factory/reports.ts";
      for (const code of [
        'new Intl.DateTimeFormat("en-US", { timeZone });',
        'new Intl.DateTimeFormat("en-US", {\n  timeZone: zone,\n  hour: "numeric",\n});',
        'Intl.DateTimeFormat("en-US", { hourCycle: "h23", hour: "numeric" }).format(at);',
      ])
        expect([...measure(rule, new Map([[file, code]])).keys()], code).toEqual([file]);
      for (const code of [
        "Intl.DateTimeFormat().resolvedOptions().timeZone;",
        'new Intl.DateTimeFormat("en-US", { timeZoneName: "short" });',
        "const at = fromWall(wall, timeZone);",
      ])
        expect(measure(rule, new Map([[file, code]])).size, code).toBe(0);
      expect(
        measure(rule, new Map([["src/time.ts", 'new Intl.DateTimeFormat("en-US", { timeZone });']]))
          .size,
      ).toBe(0);
    });

    it("catches schedule wording and a schedule field written outside their owner", () => {
      const rule = (name: string): Rule => {
        const found = RULES.find((item) => item.name === name);
        if (found === undefined) throw new Error(`no rule ${name}`);
        return found;
      };
      const words = rule("schedule put into words outside describeCron");
      const field = rule("schedule field outside the schedule picker");
      const page = (code: string): Map<string, string> => new Map([["src/web/projects.ts", code]]);

      for (const code of [
        'parts.push("Mondays at 03:00");',
        "parts.push(`every Monday at ${time}`);",
        "return `Every day at ${time}.`;",
        'const said = "1st of each month at 04:00";',
        "return `Every ${String(step)} hours, at minute 0`;",
        'return "Weekdays at 09:30";',
      ])
        expect([...measure(words, page(code)).keys()], code).toEqual(["src/web/projects.ts"]);
      for (const code of [
        "`reads every ${String(minutes)} minutes`",
        '"every weekday (Monday to Friday)"',
        "// runs on Mondays",
      ])
        expect(measure(words, page(code)).size, code).toBe(0);
      expect(
        measure(words, new Map([["src/web/schedule-words.ts", 'const d = "Mondays";']])).size,
      ).toBe(0);

      const audits = rule("audit setting checked outside auditFaults");
      const importer = (code: string): Map<string, string> =>
        new Map([
          ["src/web/audits.ts", `import { MAX_AUDIT_ISSUES } from "../config/audit.js";\n${code}`],
        ]);
      for (const code of [
        "if (cap > MAX_AUDIT_ISSUES) errors.push(x);",
        "if (name.length >= MAX_AUDIT_NAME) errors.push(x);",
        "if (parseCron(schedule) === undefined) errors.push(x);",
      ])
        expect([...measure(audits, importer(code)).keys()], code).toEqual(["src/web/audits.ts"]);
      expect(measure(audits, importer("const max = String(MAX_AUDIT_ISSUES);")).size).toBe(0);

      for (const code of [
        '`<input type="text" id="schedule" name="schedule" value="${value}">`',
        'fetch("/schedule-words?cron=" + value)',
        '`<span data-schedule-words="x">`',
        '`<input type="checkbox" name="days" value="${day}">`',
      ])
        expect([...measure(field, page(code)).keys()], code).toEqual(["src/web/projects.ts"]);
    });

    it("catches a chat read, ID order, or channel ID shape written outside its owner", () => {
      const rule = (name: string): Rule => {
        const found = RULES.find((item) => item.name === name);
        if (found === undefined) throw new Error(`no rule ${name}`);
        return found;
      };
      const chat = (code: string): Map<string, string> =>
        new Map([
          [
            "src/factory/chat-search.ts",
            `import { SlackApi } from "../slack.js";\nimport { DiscordApi } from "../discord.js";\n${code}`,
          ],
        ]);
      const reads = rule("chat message read outside its one client method");
      const order = rule("chat ID or timestamp ordered outside its client");
      const shape = rule("chat channel ID shape outside PLATFORMS");
      for (const code of [
        'return this.get("conversations.history", { channel });',
        'this.page("conversations.replies", { channel, ts });',
        "this.get(`/channels/${channel}/messages?limit=100&before=${id}`);",
      ])
        expect([...measure(reads, chat(code)).keys()], code).toEqual([
          "src/factory/chat-search.ts",
        ]);
      for (const code of [
        "list.sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1));",
        "const at = Number(message.ts) * 1000;",
        'const [seconds] = ts.split(".");',
      ])
        expect([...measure(order, chat(code)).keys()], code).toEqual([
          "src/factory/chat-search.ts",
        ]);
      for (const code of [
        "if (!/^[CDG][A-Z0-9]+$/.test(chat)) throw x;",
        "if (!/^[CGD][A-Z0-9]{8,}$/.test(chat)) throw x;",
        "if (!/^\\d+$/.test(chat)) throw x;",
        "if (!/^\\d{15,22}$/.test(chat)) throw x;",
      ])
        expect([...measure(shape, chat(code)).keys()], code).toEqual([
          "src/factory/chat-search.ts",
        ]);
      expect(measure(shape, chat("if (!PLATFORMS.slack.idShape.test(chat)) throw x;")).size).toBe(
        0,
      );
      expect(
        measure(shape, new Map([["src/web/audits.ts", "const ok = /^\\d+$/.test(text);"]])).size,
      ).toBe(0);
      expect(measure(order, chat("const at = tsMillis(message.ts);")).size).toBe(0);
    });

    it("catches a tool service built or a role guard written outside FactoryServices", () => {
      const rule = (name: string): Rule => {
        const found = RULES.find((item) => item.name === name);
        if (found === undefined) throw new Error(`no rule ${name}`);
        return found;
      };
      const built = rule("tool service built outside FactoryServices");
      const guard = rule("role guard outside FactoryServices");
      const services = sources.get("src/factory/services.ts") ?? "";
      const files = (file: string, code: string): Map<string, string> =>
        new Map([
          ["src/factory/services.ts", services],
          [file, code],
        ]);
      expect(toolServiceClasses(sources)).toEqual(
        expect.arrayContaining(["Screener", "AuditRuns", "ProjectCode", "ChangeHotspots"]),
      );
      for (const [file, code] of [
        ["src/factory/mcp.ts", "this.screener = new Screener({ db, tasks, intake, now });"],
        ["src/factory/mcp.ts", "new ChangeHotspots(options.changeHistory, this.now)"],
        [
          "src/factory/chat-code-tools.ts",
          'import { tool } from "./tool.js";\nconst code = new ProjectCode(source, projects);',
        ],
      ] as const)
        expect([...measure(built, files(file, code)).keys()], code).toEqual([file]);
      expect(measure(built, new Map([["src/factory/services.ts", services]])).size).toBe(0);
      expect(
        measure(built, files("src/services.ts", "const screener = new Screener({ db });")).size,
      ).toBe(0);
      for (const code of [
        'if (role === "screener") this.screener.charge();',
        'if (role === "auditor") this.audits.charge();',
        "this.audits.scope(args, each.name)",
        "if (isRateLimited(error)) this.screener.markRateLimited();",
      ])
        expect([...measure(guard, files("src/factory/mcp.ts", code)).keys()], code).toEqual([
          "src/factory/mcp.ts",
        ]);
      expect(
        measure(
          guard,
          files(
            "src/factory/mcp.ts",
            "guard.charge();\nconst result = await each.run(guard.scope(args, each.name), context);\nguard.onError(error);",
          ),
        ).size,
      ).toBe(0);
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
