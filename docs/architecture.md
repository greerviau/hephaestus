# Architecture

Hephaestus is one Node.js process, `hephaestus.service`, that runs as a systemd user service on the Hephaestus host. It owns all factory state in one SQLite database, which it opens with Node's built-in `node:sqlite`, and drives everything else through other programs' interfaces: T3 Code runs the coding threads on workers, a separate Hermes Agent root runs the factory's planning and chat agents, and `gh` reads and changes GitHub. Hephaestus never runs code on a worker directly, and no agent changes factory state except through Hephaestus's MCP server.

The other docs describe each feature in full. This page shows how the parts fit together.

## System context

```mermaid
flowchart TB
  owner([Owner])
  chat[Discord, Slack,<br/>or Telegram]
  subgraph host[Hephaestus host]
    svc["hephaestus.service<br/>dashboard, MCP server,<br/>state.db"]
    gw["Factory Hermes gateway<br/>roles, factory board"]
    t3["T3 server"]
  end
  wt3["Worker: T3 environment,<br/>Factory Claude, Factory Codex"]
  github[(GitHub)]
  owner -->|browser| svc
  owner --> chat
  chat --> gw
  svc <-->|hermes CLI, MCP| gw
  svc -->|T3 MCP| t3
  t3 -->|linked env| wt3
  svc -->|gh| github
  wt3 -->|git, gh| github
```

| Component                                                   | What it is                                                                                                                                                                                                                                 | How Hephaestus reaches it                                                                                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hephaestus.service`                                        | The process `node dist/cli.js serve` starts. It serves the dashboard on the configured port (7700 by default) on all interfaces, and the factory MCP server on the next port on `127.0.0.1`.                                               | -                                                                                                                                                                                                          |
| Factory Hermes root and `hephaestus-hermes-gateway.service` | A Hermes home of its own in `~/.hephaestus/hermes/`, with one profile per role, the factory kanban board, and a gateway that runs the chat bot, the board's dispatcher, which starts the lead on ready tasks, and the improver's cron job. | The `hermes` CLI, always with `HERMES_HOME` and `HERMES_KANBAN_HOME` set to the factory root (`src/hermes/cli.ts`). The `hephaestus` Hermes plugin (`templates/hermes/plugin/`) covers what the CLI lacks. |
| Hermes roles                                                | The communicator, lead, improver, screener, and auditor.                                                                                                                                                                                   | They call Hephaestus, over the factory MCP server, each with its own bearer token.                                                                                                                         |
| T3 server                                                   | T3 Code on the Hephaestus host, with each worker linked to it as an environment.                                                                                                                                                           | T3's outside MCP server over loopback, signed in with a token from `t3 auth pairing create` (`src/t3/`).                                                                                                   |
| Worker                                                      | A linked T3 environment the owner marked as a worker. It runs the Factory Claude and Factory Codex provider instances and keeps one clone of each factory project under `~/.hephaestus/projects/`.                                         | Only through T3 threads. Setup threads run fixed scripts from `templates/worker/`; implement and review threads run the coding agents.                                                                     |
| GitHub                                                      | The factory projects' issues, PRs, and checks, and the private config repo.                                                                                                                                                                | The signed-in `gh` CLI (`src/factory/github.ts`), and `git` for the config repo (`src/workers/config-repo.ts`).                                                                                            |
| Chat platforms                                              | The owner's bot on Discord, Telegram, or Slack.                                                                                                                                                                                            | The factory gateway runs the bot. Hephaestus posts through `hermes -p communicator send`, and reads Discord and Slack threads with the bot token for request progress (`src/request-threads.ts`).          |

## Inside the service

`serve` in `src/serve.ts` builds every object once and starts the loops that `serviceLoops` lists on a `LoopRunner` (`src/loops.ts`). The runner skips a tick while the loop's last pass still runs, so a loop never runs two passes at once and slow passes do not queue up. It logs a failed pass, and the loop tries again on the next tick. Every loop reads and writes `state.db`, so a restart resumes where the last pass left off. `state.db` is in WAL mode, and every connection `openStore` opens uses `synchronous = NORMAL`. An OS crash or power loss can lose the last commits, but a crash of the service cannot, and the database cannot be corrupted. A commit makes no fsync, except the first commit after a checkpoint has copied the whole WAL into the database: that commit starts the WAL over and syncs its header on the main thread. No commit runs a checkpoint while the checkpoint worker runs. The service's checkpoint loop asks a worker thread for a PASSIVE checkpoint every 5 seconds, and `close` stops that worker. The worker has its own connection, which keeps SQLite's default `synchronous = FULL` and runs no commits, only checkpoints, whose fsyncs block the worker thread instead of the main thread. If the worker stops, the connection goes back to SQLite's automatic checkpoints, which run on the main thread, and a slow disk then stalls the dashboard during each one. On SIGTERM or SIGINT the service stops the loops' timers and waits for their running passes before it closes `state.db`.

| Loop                            | Interval               | Owner                                                                   | What a pass does                                                                                                                                            |
| ------------------------------- | ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thread follower                 | Continuous, per thread | `ThreadFollower` (`src/t3/follower.ts`)                                 | Copies each running factory thread's items from T3 into `thread_items`. Each thread backs off on its own after errors.                                      |
| Worker tick                     | 5 s                    | `WorkerManager` (`src/workers/manager.ts`)                              | Advances deploy, sign-in, test, usage-read, and worktree-cleanup jobs on each worker.                                                                       |
| Pipeline tick                   | 20 s                   | `Pipeline` (`src/factory/pipeline.ts`)                                  | Advances every active task one step, then starts queued tasks in the lead's order.                                                                          |
| Alerts                          | 20 s                   | `Messaging` (`src/messaging.ts`)                                        | Posts new notifications to the chat's alerts channel.                                                                                                       |
| Lead runs                       | 20 s                   | `LeadRuns` (`src/factory/lead-runs.ts`)                                 | Starts a lead run for each task that waits on the lead, at most 3 at once, once the factory Hermes root has no board.                                       |
| Reports and request threads     | 30 s                   | `ScheduledReports`, `RequestThreads`                                    | Posts scheduled stats reports, and posts task milestones into the chat thread each request came from.                                                       |
| Resource alerts and metrics     | 60 s                   | `ResourceAlerts`, `MetricsSampler`                                      | Checks host and worker disk, memory, and load average against thresholds, and samples them and IO pressure for the charts.                                  |
| Audits                          | 60 s                   | `Audits` (`src/factory/audit.ts`)                                       | Runs each audit of a factory project that is due or queued by Run now, one at a time across the factory.                                                    |
| Intake and screener             | 2 min                  | `Intake` (`src/factory/intake.ts`), `Suggestions`                       | Lists each factory project's open issues and admits factory-filed ones, except findings of audits that wait on Triage. Then starts the next screener run.   |
| Usage                           | 5 min                  | `UsageMonitor` (`src/factory/usage.ts`)                                 | Reads shared accounts' usage and starts worker usage reads, for the usage reserves.                                                                         |
| Shipped files and version check | 5 min                  | `src/config/shipped.ts`, `src/config/starter-skills.ts`, `VersionCheck` | Applies new shipped role instructions to the Hermes root, offers new starter skills, and fetches the update branch and reads the titles of its new commits. |
| Backups                         | Daily at 03:00         | `src/config/backup.ts`                                                  | Writes every config version and the saved settings to `~/.hephaestus/backups/`.                                                                             |

The dashboard (`src/server.ts`, routes in `src/web/`) and the MCP server (`FactoryMcp` in `src/factory/mcp.ts`) answer requests between passes. Both call the same `Pipeline`, `Intake`, `ConfigStore`, and `WorkerManager` objects as the loops, so an action from the owner, a role, or a loop goes through the same checks. The pipeline serializes work on each task, so a dashboard click and a pass never change one task at once.

## Source layout

| Path                 | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/cli.ts`         | Commands: `install`, `uninstall`, `serve`, `update`, and `hermes sync`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/factory/`       | The factory itself. `intake.ts` turns issues into tasks, `pipeline.ts` runs each task's stages, `limits.ts` recovers threads that stop on a usage limit, `audit.ts` runs each project's audits, `lead-runs.ts` starts the lead's runs, `gate.ts` decides merges, `tasks.ts` stores tasks and their allowed transitions, and `mcp.ts` serves the roles' tools. The `chat-*`, `issue-tools`, `pr-tools`, `project-*`, `research`, `reports`, and `stats` files implement groups of MCP tools. `screener.ts` and `suggestions.ts` run the screener. |
| `src/t3/`            | The T3 client. `connection.ts` holds the MCP connection and token renewal, `adapter.ts` types the T3 tools, `threads.ts` is the one way to launch or message a factory thread, and `events.ts` and `follower.ts` keep each thread's record.                                                                                                                                                                                                                                                                                                      |
| `src/hermes/`        | The factory Hermes root. `profiles.ts` and `setup.ts` sync the roles' profiles, `board.ts` drives the kanban board, `gateway.ts` runs the gateway unit, and `factory-model.ts` backs the planning model page.                                                                                                                                                                                                                                                                                                                                    |
| `src/workers/`       | Worker setup and rollout. `manager.ts` runs the setup jobs and decides readiness, `setup-threads.ts` runs them as turns in each factory instance's setup thread, `config-repo.ts` publishes versions, and `facts.ts` and `alerts.ts` read what workers report.                                                                                                                                                                                                                                                                                   |
| `src/config/`        | The versioned factory config: the document schema and validation (`document.ts`), version states (`store.ts`), merge policy presets (`policy.ts`), shipped instructions and starter skills, secrets, and backups.                                                                                                                                                                                                                                                                                                                                |
| `src/web/`           | Dashboard pages, rendered on the server as HTML strings, plus small scripts such as `live.ts`, which refreshes live pages in place. Each route gets a request context (`context.ts`) that renders its page, reads its form, and collects its store reads; `assets.ts` lists the scripts, stylesheet, and icons the server serves.                                                                                                                                                                                                                |
| Top-level `src/*.ts` | The service's wiring and its list of loops (`serve.ts`, `services.ts`), the loop runner (`loops.ts`), the store and its migrations (`store.ts`), the one runner of child processes (`exec.ts`), dashboard auth, install and uninstall, the systemd units, self-update, chat messaging, host health, resource alerts, and metrics.                                                                                                                                                                                                                |
| `templates/`         | Files Hephaestus ships: role instructions (`roles/`), starter skills (`skills/`), worker scripts (`worker/`), and the Hermes plugin (`hermes/plugin/`).                                                                                                                                                                                                                                                                                                                                                                                          |

## State

Everything Hephaestus keeps on the Hephaestus host lives in `~/.hephaestus/` (mode 700):

| Path            | Contents                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `config.json`   | Install settings: host, port, install id, and the paths of `t3`, `hermes`, `git`, and `gh` found at install.        |
| `state.db`      | The SQLite store, in WAL mode. `src/store.ts` builds it with numbered migrations tracked in `user_version`.         |
| `secrets.json`  | Named secrets (mode 600): the T3 token, each role's MCP token, and secrets config versions refer to by name.        |
| `hermes/`       | The factory Hermes root: profiles, board, plugin, and each profile's `.env` with its MCP token and chat bot tokens. |
| `config-repo/`  | A clone of the private config repo, from which deploys push version tags.                                           |
| `backups/`      | The nightly version and settings backups, newest 14.                                                                |
| `baseline.json` | Hashes of the owner's own Hermes, Claude, Codex, and T3 config at install, which uninstall compares against.        |

The main groups of tables in `state.db`:

| Group            | Tables                                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Config           | `config_versions`, `version_evidence`, `chat_changes`, `hermes_skills`, `hermes_cron_jobs`, `settings`, `setting_changes`                                                                                                            |
| Issues and tasks | `issues`, `sub_issues`, `pending_issues`, `issue_attachments`, `issue_suggestions`, `screener_runs`, `audit_runs`, `audit_schedules`, `audit_requests`, `lead_runs`, `tasks`, `task_events`, `review_results`, `not_fixed`, `merges` |
| Threads          | `factory_launches`, `factory_threads`, `thread_items`                                                                                                                                                                                |
| Workers          | `workers`, `worker_tasks`, `worker_projects`, `metric_samples`                                                                                                                                                                       |
| Chat and alerts  | `notifications`, `chat_threads`, `scheduled_reports`, `research_requests`, `mcp_calls`                                                                                                                                               |
| Service          | `meta`, `sessions`                                                                                                                                                                                                                   |

`state.db` is the source of truth. The Hermes board mirrors each task's stage so the lead sees its work, and T3 holds the live threads, but Hephaestus decides from its own records and keeps every thread's history after T3 settles the thread.

## The task lifecycle

A task is one admitted leaf issue. Its stage lives in the `tasks` table, and `TRANSITIONS` in `src/factory/tasks.ts` lists every change the pipeline may make. The main path:

```mermaid
stateDiagram-v2
  [*] --> Admitted
  Admitted --> Queued: queue_work
  Queued --> Implementing: thread launches
  Implementing --> Reviewing: PR opened
  Reviewing --> Implementing: changes asked
  Reviewing --> Merging: head approved
  Merging --> Validating: merged
  Validating --> Done: checks pass or none run
  Validating --> Reverting: checks fail
  Reverting --> Implementing: revert merged
  Done --> [*]
```

Off the main path, any stage before Done can go to Escalated, which hands the task to the lead or the owner. The owner can move an escalated task that waits on their answer to Parked. The lead can defer an escalated task, which moves it back to Admitted, and takes it up again later from Admitted or Escalated straight to Implementing when its work had started. Abandoned ends a task without a merge. A project with `requireReview` off goes from Implementing to Merging, and a PR found merged by something other than Hephaestus ends its task as Done.

The flow from issue to merge:

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant HS as Hephaestus
  participant T3 as T3 and worker
  participant L as Lead (Hermes)
  HS->>GH: list open issues
  Note over HS: admit issue, create task
  HS->>L: board task, ready
  L->>HS: queue_work(task, brief)
  HS->>T3: launch implement thread
  T3->>GH: push branch, open PR
  T3-->>HS: result block (PR, head)
  HS->>T3: launch review thread
  T3-->>HS: verdict on that head
  HS->>GH: read checks, run gate
  HS->>GH: squash merge
  HS->>GH: watch merge commit checks
  Note over HS: Done, or open revert PR
```

1. A factory-filed issue is admitted when it is filed, except a finding of a project's audit whose admission is Triage. An outside issue or such a finding waits on the Triage page, where the screener's suggestion helps the owner admit or reject it. Admitting a container issue admits every leaf issue under it.
2. Admission creates the task and a board task for the lead. The lead reads the issue and the code through MCP tools, then queues the task with a brief, defers it, splits it into sub-issues, or escalates it.
3. The pipeline starts queued tasks in the lead's order while the factory and the task's project are not paused and a ready worker has a free task slot and thread slot within `factory.limits` and the usage reserves. A task stays on the worker it starts on.
4. The implement thread works on the branch `factory/<install>-task-<id>` in a new worktree of the project's clone and ends with a result block that names its PR and head commit.
5. A review thread reviews that exact head. Requested changes go back to the implement thread until `maxReviewRounds` runs out.
6. The merge gate (`src/factory/gate.ts`) merges when the project's policy allows: checks passed, the review approved the head, no escalation path matched, the deploy requirements allow it, and no merge hold is set. Otherwise it escalates with the reason.
7. Validation watches the merge commit's checks on the default branch. When they pass, or the repo runs none there, the task is done. When they fail and the policy has `autoRevert`, Hephaestus merges a revert PR under the same gate and starts the task again.

A thread that fails, asks a question, or gives no valid result block escalates its task to the lead, which restarts it with `start_work`, drops it with `drop_task` on the owner's decision, or escalates it to the owner. A thread that stops on a usage limit waits for the reset, or moves to the job's backup model, and is not counted as a failure. [The factory](factory.md) covers each rule.

## Config versions and deploys

The factory config is a JSON document (`src/config/document.ts`) in two parts. Numbered versions in `config_versions` hold the roles' owner instructions, skills, and schedules, the coding threads' owner instructions, the skills, `factory.threadSkills`, and the skills each project loads. The settings store (`src/config/settings.ts`, the `settings` and `setting_changes` tables) holds the other `factory` settings and the projects with their merge policies, audits, and T3 titles; a save applies at once and is logged, and the service reads each version with the settings in place. Shipped role instructions and the rules in each coding thread's first message are not in any version: they ship with the build, so an update brings new ones.

```mermaid
flowchart TB
  edit[Edit from dashboard,<br/>chat, or improver] --> draft[Draft version]
  draft -->|owner approves| approved[Approved version]
  approved -->|deploy| tag[Tag in private config repo]
  tag --> hermes[Sync factory Hermes root]
  tag --> threads[Deploy thread on each worker]
  threads --> ready[Test turns pass,<br/>worker ready]
```

Every change to the versioned config makes a draft version, from the dashboard, the communicator, or the improver. A version deploys only with the owner's approval: on the Settings page's Versions tab, or, for the allowlisted targets in `src/factory/chat-changes.ts`, by agreeing to the exact diff in chat, after which the communicator's `apply_change` approves and deploys it. Settings and audits agreed in chat save to the settings store instead, and merge policies cannot change from chat. Deploying (`WorkerManager.deployVersion`) pushes a tag to the private config repo, records the version and commit as the rollout target, writes each role's `SOUL.md`, toolsets, MCP entry, and cron jobs into the factory Hermes root, and starts a deploy on every worker, which runs as a turn in the setup thread of the factory instance it runs on, a new setup thread starting only when none is usable (see [Workers](workers.md)). The deploy runs `templates/worker/deploy.sh`, which fetches the tag, installs the version under the worker's `~/.hephaestus/`, and adds the two factory provider instances to T3's settings. A worker with running factory threads takes the new version only after they finish, so a thread never sees its instructions change mid-run.

## Hermes roles

| Role         | Started by                                                                                                  | Can change                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Communicator | A chat message, through the factory gateway's bot                                                           | Issues and PR comments when asked, the dashboard's controls such as pause, task parking and merge holds, scheduled reports, and allowlisted config changes the owner agrees to |
| Lead         | A ready task on the factory board: a new admission, a deferral that ended, or an escalation                 | The work queue: queue, defer, restart, escalate, and file sub-issues                                                                                                           |
| Improver     | Its nightly cron job                                                                                        | Config proposals, which wait for the owner                                                                                                                                     |
| Screener     | Hephaestus, one waiting tree of outside issues or audit findings at a time, as `hermes -p screener chat -q` | Nothing: it reads, and stores a suggestion                                                                                                                                     |
| Auditor      | Hephaestus, on each audit's schedule or Run now, as `hermes -p auditor chat -q`                             | Issues it files as findings, which wait for the owner on Triage or are admitted, by the audit's admission; it changes no code                                                  |

Each MCP tool is one definition, made with `tool` in `src/factory/tool.ts`, that holds its name, argument schema, handler, roles, and whether it only reads. `ROLE_TOOLS` in `src/factory/mcp.ts` collects each role's tools from those definitions, in the order the server offers them. Each token names its role, and the server refuses any tool outside that role's list and records every call in `mcp_calls`. Each profile has Hermes's built-in toolsets off, except the lead's `kanban`, so a role reaches files, the web, and GitHub only through tools Hephaestus scopes to factory projects. [Factory Hermes](hermes.md) covers the profiles, and [The factory](factory.md#mcp-server) the tools.

## Design rules

- Hephaestus decides; agents propose. Roles act only through MCP tools that check the deployed config, the caps, and the task's stage. Coding agents are told never to merge, and only the gate merges.
- Record before acting. A thread launch goes into `factory_launches` before T3 is called, an issue filing into `pending_issues` before GitHub is called, and a merge carries `Merged by Hephaestus for task <id>.` in its commit. When a reply is lost, the next pass finds the thread by its title, the issue by its text, or the merge by that line and `merged_by`, and adopts it instead of acting twice. Replayed T3 calls reuse their request id.
- Keep the owner's setup untouched. The factory gets its own Hermes root, gateway, and board, its own provider instances on each worker, and its own project clones. Install records hashes of the owner's config, and uninstall reports any file that changed.
- Pass secrets on stdin or in files with mode 600, never on a command line or in a page.
- Prefer one process with polling loops over event subscriptions. T3, Hermes, and GitHub are all read on a schedule, so a component that is down delays work instead of dropping events.

## Further reading

- [Install and uninstall](install.md) and [Workers](workers.md) for setup.
- [Configuration](configuration.md) for the config document and its settings.
- [The factory](factory.md) for intake, the pipeline, the merge gate, and the MCP tools.
- [Factory Hermes](hermes.md) for the roles and chat.
- [T3 integration](t3.md) for how threads are launched, followed, and settled.
- [Dashboard](dashboard.md) for each page.
- [GLOSSARY.md](../GLOSSARY.md) for the terms used here.
