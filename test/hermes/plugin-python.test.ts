import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Runs the real plugin in `templates/hermes/plugin/hephaestus/` against stub
 * Hermes modules that keep each scope's config and .env in a JSON file, so
 * these tests check what the plugin asks Hermes to do in each scope.
 */
const PLUGIN = fileURLToPath(
  new URL("../../templates/hermes/plugin/hephaestus/__init__.py", import.meta.url),
);
const PYTHON = spawnSync("python3", ["--version"]).status === 0 ? "python3" : undefined;

const STUBS: Record<string, string> = {
  "hermes_cli/__init__.py": "",
  "hermes_cli/web_routers/__init__.py": "",
  "hermes_cli/_state.py": `
import json, os
PATH = os.environ["STUB_STATE"]
CURRENT = ["root"]
def load():
    with open(PATH) as f:
        return json.load(f)
def save(state):
    with open(PATH, "w") as f:
        json.dump(state, f)
def scope():
    state = load()
    return state, state["scopes"].setdefault(CURRENT[0], {"env": {}, "model": {}})
`,
  "hermes_cli/web_server_profiles.py": `
from contextlib import contextmanager
from hermes_cli import _state
@contextmanager
def _profile_scope(profile):
    if profile in _state.load().get("missing", []):
        error = RuntimeError("404")
        error.detail = f"Profile '{profile}' does not exist."
        raise error
    previous = _state.CURRENT[0]
    _state.CURRENT[0] = profile or "root"
    try:
        yield None
    finally:
        _state.CURRENT[0] = previous
`,
  "hermes_cli/config.py": `
from hermes_cli import _state
def load_config():
    return {"model": dict(_state.scope()[1]["model"])}
def load_env():
    return dict(_state.scope()[1]["env"])
`,
  "hermes_cli/credential_lifecycle.py": `
from hermes_cli import _state
def save_provider_env_credential(name, value):
    state, scope = _state.scope()
    scope["env"][name] = value
    _state.save(state)
def remove_provider_env_credential(name):
    state, scope = _state.scope()
    scope["env"].pop(name, None)
    _state.save(state)
`,
  "hermes_cli/auth.py": `
class Config:
    def __init__(self, name, auth_type, env):
        self.name, self.auth_type, self.api_key_env_vars = name, auth_type, env
PROVIDER_REGISTRY = {
    "anthropic": Config("Anthropic", "api_key", ("ANTHROPIC_API_KEY", "ANTHROPIC_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")),
    "deepseek": Config("DeepSeek", "api_key", ("DEEPSEEK_API_KEY",)),
    "bedrock": Config("AWS Bedrock", "aws_sdk", ()),
}
`,
  "hermes_cli/inventory.py": `
def load_picker_context():
    return None
def build_models_payload(ctx, **options):
    assert not options.get("non_blocking_catalogs")
    return {"provider": "anthropic", "model": "claude-sonnet-5", "providers": [
        {"slug": "anthropic", "name": "Anthropic", "authenticated": True, "models": ["claude-sonnet-5"]},
        {"slug": "deepseek", "name": "DeepSeek", "auth_type": "api_key", "key_env": "DEEPSEEK_API_KEY", "models": []},
    ]}
`,
  "hermes_cli/web_server_config.py": `
from types import SimpleNamespace
from hermes_cli import _state
def _prepare_main_assignment(cfg, provider, model, base_url, api_key):
    state, _ = _state.scope()
    state.setdefault("prepared", []).append([_state.CURRENT[0], base_url, api_key])
    _state.save(state)
    if _state.CURRENT[0] in state.get("refuse_in", []):
        raise RuntimeError("No usable credentials found")
    warning = state.get("warn_in", {}).get(_state.CURRENT[0], "")
    return base_url, SimpleNamespace(warning_message=warning, target_provider=provider, new_model=model)
def _apply_main_assignment_sync(cfg, provider, model, base_url, api_key, prepared=None):
    assert prepared is not None, "applied without the checked result"
    state, scope = _state.scope()
    if _state.CURRENT[0] in state.get("refuse_apply_in", []):
        raise RuntimeError("LAB_API_KEY is read by another endpoint's block")
    scope["model"] = {"provider": provider, "default": model}
    _state.save(state)
    return {"ok": True}
`,
  "hermes_cli/kanban_db_connect.py": `
import os, sqlite3
from contextlib import contextmanager
def connect(db_path=None, *, board=None):
    conn = sqlite3.connect(os.environ["STUB_KANBAN"], isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("INSERT INTO opened (board) VALUES (?)", (board,))
    return conn
@contextmanager
def write_txn(conn, *, allow_nested=False):
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")
`,
  "hermes_cli/kanban_db.py": `
import json
from types import SimpleNamespace
def get_task(conn, task_id):
    row = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return None if row is None else SimpleNamespace(id=task_id, status=row[0])
def list_events(conn, task_id):
    rows = conn.execute("SELECT kind, payload FROM task_events WHERE task_id = ? ORDER BY id", (task_id,))
    return [SimpleNamespace(kind=kind, payload=json.loads(payload)) for kind, payload in rows]
def add_comment(conn, task_id, author, body):
    conn.execute("INSERT INTO task_comments (task_id, author, body) VALUES (?, ?, ?)", (task_id, author, body))
    _append_event(conn, task_id, "commented", {"author": author, "len": len(body)})
def _parents_satisfied(conn, task_id):
    return bool(conn.execute("SELECT parents_done FROM tasks WHERE id = ?", (task_id,)).fetchone()[0])
def _append_event(conn, task_id, kind, payload=None, *, run_id=None):
    conn.execute("INSERT INTO task_events (task_id, kind, payload) VALUES (?, ?, ?)", (task_id, kind, json.dumps(payload)))
def create_task(conn, *, title, body=None, assignee=None, created_by=None, idempotency_key=None, board=None):
    if not title:
        raise ValueError("title is required")
    found = conn.execute("SELECT id FROM tasks WHERE idempotency_key = ? AND status != 'archived'", (idempotency_key,)).fetchone()
    if found is not None:
        return found[0]
    task_id = "t_" + idempotency_key
    conn.execute("INSERT INTO tasks (id, status, parents_done, idempotency_key) VALUES (?, 'ready', 1, ?)", (task_id, idempotency_key))
    _append_event(conn, task_id, "created", {"title": title, "body": body, "assignee": assignee, "created_by": created_by, "board": board})
    return task_id
def schedule_task(conn, task_id, *, reason=None, expected_run_id=None):
    conn.execute("BEGIN IMMEDIATE")
    changed = conn.execute(
        "UPDATE tasks SET status = 'scheduled' WHERE id = ? AND status IN ('todo', 'ready', 'running', 'blocked')", (task_id,),
    ).rowcount
    if changed:
        _append_event(conn, task_id, "scheduled", {"reason": reason})
    conn.execute("COMMIT")
    return changed == 1
`,
  "hermes_cli/web_server_oauth.py": `
import threading
_oauth_sessions = {"s1": {"status": "approved"}}
_oauth_sessions_lock = threading.Lock()
`,
  "hermes_cli/web_routers/oauth.py": `
def _build_oauth_catalog():
    return [{"id": "openai-codex", "name": "Codex", "flow": "device_code", "cli_command": "hermes auth add openai-codex", "status_fn": len}]
async def _start_device_code_flow(provider):
    if provider == "broken":
        raise RuntimeError("504 from the provider")
    return {"session_id": "s1", "verification_url": "https://example/device", "user_code": "AB-12", "expires_in": 900}
`,
};

const DRIVER = `
import argparse, importlib.util, sys
spec = importlib.util.spec_from_file_location("hephaestus_plugin", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
class Context:
    def register_cli_command(self, name, help, setup_fn, handler_fn, description=""):
        self.setup, self.handler = setup_fn, handler_fn
context = Context()
plugin.register(context)
parser = argparse.ArgumentParser()
context.setup(parser)
context.handler(parser.parse_args(sys.argv[2:]))
`;

const SCOPES = ["root", "communicator", "lead", "improver"];
const PROFILES = ["--profiles", "communicator,lead,improver"];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-plugin-"));
  for (const [path, text] of Object.entries(STUBS)) {
    mkdirSync(join(dir, "stubs", path, ".."), { recursive: true });
    writeFileSync(join(dir, "stubs", path), text);
  }
  writeFileSync(join(dir, "driver.py"), DRIVER);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Scope {
  env: Record<string, string>;
  model: Record<string, string>;
}
interface State {
  scopes: Record<string, Scope>;
  refuse_in?: string[];
  refuse_apply_in?: string[];
  missing?: string[];
  warn_in?: Record<string, string>;
  prepared?: [string, string, string][];
}

function seed(extra: Partial<State> = {}): void {
  const scopes = Object.fromEntries(
    SCOPES.map((name) => [name, { env: {}, model: { provider: "anthropic", default: "old" } }]),
  );
  writeFileSync(join(dir, "state.json"), JSON.stringify({ scopes, ...extra }));
}

function state(): State {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State;
}

/** Runs one plugin action and returns its JSON lines. */
function run(args: string[], input = ""): Record<string, unknown>[] {
  const output = execFileSync(PYTHON ?? "python3", [join(dir, "driver.py"), PLUGIN, ...args], {
    input,
    env: {
      ...process.env,
      PYTHONPATH: join(dir, "stubs"),
      PYTHONDONTWRITEBYTECODE: "1",
      STUB_STATE: join(dir, "state.json"),
      STUB_KANBAN: join(dir, "kanban.db"),
    },
    encoding: "utf8",
  });
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * A kanban DB with these tasks and their statuses; tasks named in `waiting` have an unfinished
 * parent, and tasks named in `claimed` hold a worker's claim.
 */
function kanban(
  tasks: Record<string, string>,
  waiting: string[] = [],
  claimed: string[] = [],
): void {
  const statements = [
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, parents_done INTEGER, idempotency_key TEXT, claim_lock TEXT)",
    "CREATE TABLE task_events (id INTEGER PRIMARY KEY, task_id TEXT, kind TEXT, payload TEXT)",
    "CREATE TABLE task_comments (id INTEGER PRIMARY KEY, task_id TEXT, author TEXT, body TEXT)",
    "CREATE TABLE opened (board TEXT)",
    ...Object.entries(tasks).map(
      ([id, status]) =>
        `INSERT INTO tasks (id, status, parents_done, claim_lock) VALUES ('${id}', '${status}', ${waiting.includes(id) ? "0" : "1"}, ${claimed.includes(id) ? "'lock'" : "NULL"})`,
    ),
  ];
  execFileSync(PYTHON ?? "python3", [
    "-c",
    "import sqlite3, sys\nconn = sqlite3.connect(sys.argv[1])\nfor sql in sys.argv[2:]:\n    conn.execute(sql)\nconn.commit()",
    join(dir, "kanban.db"),
    ...statements,
  ]);
}

function kanbanRows(): {
  tasks: Record<string, string>;
  events: [string, string, unknown][];
  comments: [string, string, string][];
  opened: string[];
} {
  const output = execFileSync(
    PYTHON ?? "python3",
    [
      "-c",
      [
        "import json, sqlite3, sys",
        "conn = sqlite3.connect(sys.argv[1])",
        "print(json.dumps({",
        "  'tasks': dict(conn.execute('SELECT id, status FROM tasks ORDER BY id').fetchall()),",
        "  'events': [[t, k, json.loads(p)] for t, k, p in conn.execute('SELECT task_id, kind, payload FROM task_events ORDER BY id')],",
        "  'comments': conn.execute('SELECT task_id, author, body FROM task_comments ORDER BY id').fetchall(),",
        "  'opened': [b for (b,) in conn.execute('SELECT board FROM opened')],",
        "}))",
      ].join("\n"),
      join(dir, "kanban.db"),
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(output) as ReturnType<typeof kanbanRows>;
}

function models(): Record<string, string | undefined> {
  return Object.fromEntries(SCOPES.map((name) => [name, state().scopes[name]?.model.default]));
}

describe.skipIf(PYTHON === undefined)("the Hephaestus Hermes plugin", () => {
  it("checks every scope before writing, so a profile's refusal changes nothing", () => {
    seed({ refuse_in: ["communicator"] });

    const output = run(["set-model", "--provider", "anthropic", "--model", "new", ...PROFILES]);

    expect(output).toEqual([
      {
        refused:
          "Hermes refused the model (for one of the factory's profiles): No usable credentials found",
      },
    ]);
    expect(models()).toEqual({ root: "old", communicator: "old", lead: "old", improver: "old" });
  });

  it("sets the model in every scope with the checked result", () => {
    seed();

    const output = run(["set-model", "--provider", "anthropic", "--model", "new", ...PROFILES]);

    expect(output).toEqual([{ ok: true, provider: "anthropic", model: "new" }]);
    expect(models()).toEqual({ root: "new", communicator: "new", lead: "new", improver: "new" });
  });

  it("stops on a warning from any scope unless forced", () => {
    seed({ warn_in: { lead: "`new` was not found." } });

    expect(run(["set-model", "--provider", "anthropic", "--model", "new", ...PROFILES])).toEqual([
      { warning: "`new` was not found." },
    ]);
    expect(models().root).toBe("old");

    run(["set-model", "--provider", "anthropic", "--model", "new", "--force", ...PROFILES]);
    expect(models()).toEqual({ root: "new", communicator: "new", lead: "new", improver: "new" });
  });

  it("reads a custom endpoint's URL and key from stdin", () => {
    seed();

    run(
      ["set-model", "--provider", "custom", "--model", "llama", ...PROFILES],
      JSON.stringify({ api_key: "k1", base_url: "http://localhost:8080/v1" }),
    );

    expect(state().prepared?.[0]).toEqual(["root", "http://localhost:8080/v1", "k1"]);
  });

  it("saves a key to every scope, and an Anthropic key replaces a setup-token there", () => {
    seed();

    run(["add-key", "--provider", "anthropic", ...PROFILES], "sk-ant-oat01-token");
    expect(state().scopes.lead?.env).toEqual({ ANTHROPIC_TOKEN: "sk-ant-oat01-token" });

    const output = run(["add-key", "--provider", "anthropic", ...PROFILES], "sk-ant-api03-key\n");

    expect(output).toEqual([{ ok: true, env: "ANTHROPIC_API_KEY" }]);
    for (const name of SCOPES) {
      expect(state().scopes[name]?.env).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-key" });
    }
  });

  it("refuses a key for a provider that signs in another way", () => {
    seed();

    expect(run(["add-key", "--provider", "bedrock", ...PROFILES], "k")).toEqual([
      { refused: "AWS Bedrock does not take an API key." },
    ]);
  });

  it("prints a device login's link and code, then its outcome", () => {
    seed();

    expect(run(["login", "--provider", "openai-codex"])).toEqual([
      { url: "https://example/device", code: "AB-12", expires_in: 900 },
      { status: "approved", error: "" },
    ]);
  });

  it("reports a sign-in Hermes could not start", () => {
    seed();

    expect(run(["login", "--provider", "broken"])).toEqual([
      { refused: "Hermes could not start the sign-in: 504 from the provider" },
    ]);
  });

  it("fills a provider's auth hints from the registry", () => {
    seed();

    const [catalog] = run(["catalog", ...PROFILES]) as [
      { providers: { slug: string; auth_type: string; key_env: string }[] },
    ];

    expect(catalog.providers[0]).toMatchObject({
      slug: "anthropic",
      auth_type: "api_key",
      key_env: "ANTHROPIC_API_KEY",
    });
  });

  it("says Hermes is out of date when code it calls is missing", () => {
    seed();
    writeFileSync(join(dir, "stubs", "hermes_cli", "web_routers", "oauth.py"), "");

    const [result] = run(["catalog", ...PROFILES]);

    expect(result?.outdated).toMatch(/^ImportError: cannot import name '_build_oauth_catalog'/);
  });

  it("says which scopes were saved when Hermes refuses while writing", () => {
    seed({ refuse_apply_in: ["lead"] });

    const output = run(["set-model", "--provider", "custom", "--model", "llama", ...PROFILES]);

    expect(output).toEqual([
      {
        partial:
          "Hermes refused the model while saving it (saved for the root and 1 of 3 profiles so far): LAB_API_KEY is read by another endpoint's block",
      },
    ]);
  });

  it("refuses before writing anything when a profile is missing", () => {
    seed({ missing: ["lead"] });

    const output = run(["add-key", "--provider", "deepseek", ...PROFILES], "k");

    expect(output).toEqual([
      { refused: "Hermes could not open one of the factory's profiles. Deploy a config version." },
    ]);
    expect(state().scopes.root?.env).toEqual({});
    expect(state().scopes.communicator?.env).toEqual({});
  });

  it("turns any other refusal Hermes's dashboard code raises into a refusal, without role names", () => {
    seed({ missing: ["communicator"] });

    expect(run(["catalog", ...PROFILES])).toEqual([
      { refused: "A factory profile does not exist." },
    ]);
  });

  it("reports a refusal while writing the root as a plain refusal", () => {
    seed({ refuse_apply_in: ["root"] });

    expect(run(["set-model", "--provider", "custom", "--model", "llama", ...PROFILES])).toEqual([
      { refused: "Hermes refused the model: LAB_API_KEY is read by another endpoint's block" },
    ]);
  });

  it("says Hermes is out of date, not that a profile is missing, when scope code moved", () => {
    seed();
    writeFileSync(
      join(dir, "stubs", "hermes_cli", "web_server_profiles.py"),
      "from contextlib import contextmanager\n@contextmanager\ndef _profile_scope(profile):\n    from agent.secret_scope import x\n    yield None\n",
    );

    const [result] = run(["add-key", "--provider", "deepseek", ...PROFILES], "k");

    expect(result?.outdated).toMatch(/^ModuleNotFoundError|^ImportError/);
  });

  it("moves a task Hermes parked in triage on the named board, and records the move", () => {
    seed();
    kanban({ t_1: "triage", t_2: "triage" });

    expect(run(["move-task", "--board=factory", "--to=ready", "--", "t_1"])).toEqual([
      { ok: true, status: "ready" },
    ]);
    expect(run(["move-task", "--board=factory", "--to=scheduled", "--", "t_2"])).toEqual([
      { ok: true, status: "scheduled" },
    ]);
    expect(kanbanRows()).toEqual({
      tasks: { t_1: "ready", t_2: "scheduled" },
      events: [
        ["t_1", "status", { status: "ready", requested_status: "ready", by: "hephaestus" }],
        ["t_2", "status", { status: "scheduled", requested_status: "scheduled", by: "hephaestus" }],
      ],
      comments: [],
      opened: ["factory", "factory"],
    });
  });

  it("leaves a task with an unfinished parent in todo, where Hermes readies it later", () => {
    seed();
    kanban({ t_1: "triage" }, ["t_1"]);

    expect(run(["move-task", "--board=factory", "--to=ready", "--", "t_1"])).toEqual([
      { ok: true, status: "todo" },
    ]);
  });

  it("moves a parked or triaged task to blocked, so Hermes can complete it", () => {
    seed();
    kanban({ t_1: "scheduled", t_2: "triage" });

    run(["move-task", "--board=factory", "--to=blocked", "--", "t_1"]);
    run(["move-task", "--board=factory", "--to=blocked", "--", "t_2"]);

    expect(kanbanRows().tasks).toEqual({ t_1: "blocked", t_2: "blocked" });
  });

  it("moves a task only from the statuses it allows, and refuses a task that does not exist", () => {
    seed();
    kanban({ t_1: "running", t_2: "archived", t_3: "scheduled" });

    expect(run(["move-task", "--board=factory", "--to=ready", "--", "t_1"])).toEqual([
      { ok: true, status: "running" },
    ]);
    expect(run(["move-task", "--board=factory", "--to=blocked", "--", "t_2"])).toEqual([
      { ok: true, status: "archived" },
    ]);
    expect(run(["move-task", "--board=factory", "--to=ready", "--", "t_3"])).toEqual([
      { ok: true, status: "scheduled" },
    ]);
    expect(kanbanRows().events).toEqual([]);
    expect(run(["move-task", "--board=factory", "--to=ready", "--", "t_9"])).toEqual([
      { refused: "Task t_9 is not on board factory." },
    ]);
  });
  it("reads many tasks in one process, with their events, and a missing task as null", () => {
    seed();
    kanban({ t_1: "blocked", t_2: "ready" });
    run(["set-stage", "--board=factory", "--state=ready", "--", "t_2", "stage=Admitted"]);

    expect(run(["show", "--board=factory", "--", "t_1", "t_2", "t_9"])).toEqual([
      {
        ok: true,
        tasks: {
          t_1: { status: "blocked", events: [] },
          t_2: {
            status: "ready",
            events: [{ kind: "commented", payload: { author: "hephaestus", len: 14 } }],
          },
          t_9: null,
        },
      },
    ]);
    expect(kanbanRows().opened.at(-1)).toBe("factory");
  });

  it("notes a stage on a task already in its kanban state, and says the status of one that is not", () => {
    seed();
    kanban({ t_1: "scheduled", t_2: "ready" });

    expect(
      run([
        "set-stage",
        "--board=factory",
        "--state=scheduled",
        "--",
        "t_1",
        "stage=Reviewing thread=x",
      ]),
    ).toEqual([{ ok: true, status: "scheduled", recorded: true }]);
    expect(
      run(["set-stage", "--board=factory", "--state=scheduled", "--", "t_2", "stage=Queued"]),
    ).toEqual([{ ok: true, status: "ready", recorded: false }]);
    expect(
      run(["set-stage", "--board=factory", "--state=scheduled", "--", "t_9", "stage=Queued"]),
    ).toEqual([{ refused: "Task t_9 is not on board factory." }]);
    expect(kanbanRows()).toMatchObject({
      tasks: { t_1: "scheduled", t_2: "ready" },
      comments: [["t_1", "hephaestus", "stage=Reviewing thread=x"]],
    });
  });
  it("creates many tasks in one transaction, parking each one with a note, and finds a task by its key again", () => {
    seed();
    kanban({});
    const tasks = [
      { title: "First", body: "Body 1", assignee: "lead", idempotency_key: "k1" },
      {
        title: "Second",
        body: "Body 2",
        assignee: "lead",
        idempotency_key: "k2",
        park: "Deferred: x",
      },
    ];

    expect(run(["create-tasks", "--board=factory"], JSON.stringify({ tasks }))).toEqual([
      {
        ok: true,
        tasks: [
          { id: "t_k1", status: "ready" },
          { id: "t_k2", status: "scheduled" },
        ],
      },
    ]);
    expect(kanbanRows()).toEqual({
      tasks: { t_k1: "ready", t_k2: "scheduled" },
      events: [
        [
          "t_k1",
          "created",
          {
            title: "First",
            body: "Body 1",
            assignee: "lead",
            created_by: "hephaestus",
            board: "factory",
          },
        ],
        [
          "t_k2",
          "created",
          {
            title: "Second",
            body: "Body 2",
            assignee: "lead",
            created_by: "hephaestus",
            board: "factory",
          },
        ],
        ["t_k2", "scheduled", { reason: "deferred" }],
        ["t_k2", "commented", { author: "hephaestus", len: 11 }],
      ],
      comments: [["t_k2", "hephaestus", "Deferred: x"]],
      opened: ["factory"],
    });

    // Again under the same keys: the parked task gets no second note, and the ready one is parked.
    const again = tasks.map((task) => ({ ...task, park: "Deferred: y" }));
    expect(run(["create-tasks", "--board=factory"], JSON.stringify({ tasks: again }))).toEqual([
      {
        ok: true,
        tasks: [
          { id: "t_k1", status: "scheduled" },
          { id: "t_k2", status: "scheduled" },
        ],
      },
    ]);
    expect(kanbanRows().comments).toEqual([
      ["t_k2", "hephaestus", "Deferred: x"],
      ["t_k1", "hephaestus", "Deferred: y"],
    ]);
  });

  it("creates none of the tasks when one of them fails", () => {
    seed();
    kanban({});
    const tasks = [
      { title: "First", body: "Body", idempotency_key: "k1", park: "Deferred: x" },
      { title: "", body: "Body", idempotency_key: "k2" },
    ];

    expect(() => run(["create-tasks", "--board=factory"], JSON.stringify({ tasks }))).toThrow(
      /title is required/,
    );
    expect(kanbanRows()).toMatchObject({ tasks: {}, events: [], comments: [] });
  });

  it("parks only a waiting task with --waiting, and leaves a task a worker claimed running", () => {
    seed();
    kanban(
      { t_1: "ready", t_2: "todo", t_3: "triage", t_4: "running", t_5: "ready", t_6: "blocked" },
      [],
      ["t_4", "t_5"],
    );

    const park = (id: string): Record<string, unknown>[] =>
      run(["park", "--board=factory", "--waiting", "--", id, `Paused ${id}`]);
    for (const id of ["t_1", "t_2", "t_3"])
      expect(park(id)).toEqual([{ ok: true, status: "scheduled" }]);
    expect(park("t_4")).toEqual([{ ok: true, status: "running" }]);
    expect(park("t_5")).toEqual([{ ok: true, status: "ready" }]);
    expect(park("t_6")).toEqual([{ ok: true, status: "blocked" }]);
    expect(kanbanRows()).toMatchObject({
      tasks: {
        t_1: "scheduled",
        t_2: "scheduled",
        t_3: "scheduled",
        t_4: "running",
        t_5: "ready",
        t_6: "blocked",
      },
      events: [
        ["t_1", "scheduled", { reason: "deferred" }],
        ["t_1", "commented", { author: "hephaestus", len: 10 }],
        ["t_2", "scheduled", { reason: "deferred" }],
        ["t_2", "commented", { author: "hephaestus", len: 10 }],
        ["t_3", "status", { status: "scheduled", requested_status: "scheduled", by: "hephaestus" }],
        ["t_3", "commented", { author: "hephaestus", len: 10 }],
      ],
      comments: [
        ["t_1", "hephaestus", "Paused t_1"],
        ["t_2", "hephaestus", "Paused t_2"],
        ["t_3", "hephaestus", "Paused t_3"],
      ],
    });
  });

  it("parks a task as scheduled from the lead's queue or from triage, with the note, in one action", () => {
    seed();
    kanban({ t_1: "ready", t_2: "triage", t_3: "scheduled", t_4: "done" });

    for (const id of ["t_1", "t_2", "t_3"]) {
      expect(run(["park", "--board=factory", "--", id, `-Deferred ${id}`])).toEqual([
        { ok: true, status: "scheduled" },
      ]);
    }
    expect(run(["park", "--board=factory", "--", "t_4", "Deferred t_4"])).toEqual([
      { ok: true, status: "done" },
    ]);
    expect(run(["park", "--board=factory", "--", "t_9", "Deferred t_9"])).toEqual([
      { refused: "Task t_9 is not on board factory." },
    ]);
    expect(kanbanRows()).toMatchObject({
      tasks: { t_1: "scheduled", t_2: "scheduled", t_3: "scheduled", t_4: "done" },
      events: [
        ["t_1", "scheduled", { reason: "deferred" }],
        ["t_1", "commented", { author: "hephaestus", len: 13 }],
        ["t_2", "status", { status: "scheduled", requested_status: "scheduled", by: "hephaestus" }],
        ["t_2", "commented", { author: "hephaestus", len: 13 }],
        ["t_3", "commented", { author: "hephaestus", len: 13 }],
      ],
      comments: [
        ["t_1", "hephaestus", "-Deferred t_1"],
        ["t_2", "hephaestus", "-Deferred t_2"],
        ["t_3", "hephaestus", "-Deferred t_3"],
      ],
    });
  });
});
