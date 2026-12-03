import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs the real plugin's pre_llm_call hook against stub Hermes modules for
 * the turn's session and the profile's .env, with each platform's API answered
 * from fixtures, so tests check what the chat agent is given.
 */
const PLUGIN = fileURLToPath(
  new URL("../../templates/hermes/plugin/hephaestus/__init__.py", import.meta.url),
);
export const PYTHON = spawnSync("python3", ["--version"]).status === 0 ? "python3" : undefined;

const STUBS: Record<string, string> = {
  "hermes_cli/__init__.py": "",
  "hermes_cli/config.py": `
import json, os
def load_env():
    return json.loads(os.environ["STUB_ENV"])
`,
  "gateway/__init__.py": "",
  "gateway/session_context.py": `
import json, os
SESSION = {}
def get_session_env(name, default=""):
    return SESSION.get(name, default)
`,
};

const DRIVER = `
import importlib.util, json, logging, sys
from gateway import session_context
spec = importlib.util.spec_from_file_location("hephaestus_plugin", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
scenario = json.load(sys.stdin)
class Context:
    hooks = {}
    def register_cli_command(self, *args, **kwargs):
        pass
    def register_hook(self, name, callback):
        self.hooks[name] = callback
context = Context()
plugin.register(context)
warnings = []
class Collect(logging.Handler):
    def handle(self, record):
        if record.levelno >= logging.WARNING:
            warnings.append(record.getMessage())
logging.getLogger().addHandler(Collect())
calls = []
def fake_get(url, headers):
    calls.append(url)
    answer = scenario["responses"].get(url)
    if answer is None:
        raise plugin.LookupFailed("could not connect: connection refused")
    status = answer.get("status", 200)
    if status >= 400:
        body = answer.get("body")
        raise plugin.LookupFailed(f"HTTP {status}: {json.dumps(body)}", status=status,
                                  body=body if isinstance(body, dict) else None)
    return answer["body"]
plugin._http_get = fake_get
clock = [0.0]
plugin._now = lambda: clock[0]
results = []
for turn in scenario["turns"]:
    clock[0] = turn.get("at", 0)
    session_context.SESSION = {**scenario["session"], **turn.get("session", {})}
    hook = context.hooks["pre_llm_call"]
    results.append(hook(session_id="s", user_message=turn.get("message", "hi"), conversation_history=[],
                        is_first_turn=turn.get("first", True), model="m",
                        platform=session_context.SESSION.get("HERMES_SESSION_PLATFORM", ""), sender_id="u"))
print(json.dumps({"results": results, "calls": calls, "warnings": warnings}))
`;

export interface Turn {
  at?: number;
  first?: boolean;
  message?: string;
  session?: Record<string, string>;
}
export interface Outcome {
  results: ({ context: string } | null)[];
  calls: string[];
  warnings: string[];
}
export interface Scenario {
  session: Record<string, string>;
  env: Record<string, string>;
  responses: Record<string, { status?: number; body: unknown }>;
  turns?: Turn[];
}

/** Runs the hook once per turn, in a fresh Python process with its own stub folder. */
export function runHook(scenario: Scenario): Outcome {
  const dir = mkdtempSync(join(tmpdir(), "hephaestus-hook-"));
  try {
    for (const [path, text] of Object.entries(STUBS)) {
      mkdirSync(join(dir, "stubs", path, ".."), { recursive: true });
      writeFileSync(join(dir, "stubs", path), text);
    }
    writeFileSync(join(dir, "driver.py"), DRIVER);
    const output = execFileSync(PYTHON ?? "python3", [join(dir, "driver.py"), PLUGIN], {
      input: JSON.stringify({ turns: [{}], ...scenario }),
      env: {
        ...process.env,
        PYTHONPATH: join(dir, "stubs"),
        PYTHONDONTWRITEBYTECODE: "1",
        STUB_ENV: JSON.stringify(scenario.env),
      },
      encoding: "utf8",
    });
    return JSON.parse(output) as Outcome;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function contextOf(outcome: Outcome, index = 0): string {
  const result = outcome.results[index];
  if (result === null || result === undefined) throw new Error("no context was given");
  return result.context;
}

const TOOL_DRIVER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("hephaestus_plugin", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
class Context:
    hooks = {}
    def register_cli_command(self, *args, **kwargs):
        pass
    def register_hook(self, name, callback):
        self.hooks[name] = callback
context = Context()
plugin.register(context)
hook = context.hooks["pre_tool_call"]
print(json.dumps([hook(tool_name=name, args={"repo": "octo/app"}, task_id="", session_id="s")
                  for name in json.load(sys.stdin)]))
`;

/**
 * Runs the real plugin's pre_tool_call hook for each tool name, in a Python process whose
 * environment is `env` on top of the test's, and gives what the hook returned for each.
 */
export function runToolHook(names: string[], env: Record<string, string>): unknown[] {
  const dir = mkdtempSync(join(tmpdir(), "hephaestus-tool-hook-"));
  try {
    for (const [path, text] of Object.entries(STUBS)) {
      mkdirSync(join(dir, "stubs", path, ".."), { recursive: true });
      writeFileSync(join(dir, "stubs", path), text);
    }
    writeFileSync(join(dir, "driver.py"), TOOL_DRIVER);
    const base = { ...process.env };
    delete base.HERMES_KANBAN_TASK;
    const output = execFileSync(PYTHON ?? "python3", [join(dir, "driver.py"), PLUGIN], {
      input: JSON.stringify(names),
      env: {
        ...base,
        ...env,
        PYTHONPATH: join(dir, "stubs"),
        PYTHONDONTWRITEBYTECODE: "1",
        STUB_ENV: "{}",
      },
      encoding: "utf8",
    });
    return JSON.parse(output) as unknown[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
