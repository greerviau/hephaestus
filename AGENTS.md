# Agent instructions

Hephaestus installs a systemd user service on the owner's machine and changes T3 and Hermes setup on the owner's workers. A mistake here can reach the owner's real config, so these rules apply to every change, including changes made by Hephaestus's own factory.

## Hard rules

- Never run `hephaestus` or `node dist/cli.js` with any command outside a disposable container. `install`, `uninstall`, `serve`, and `hermes sync` all act on the live `~/.hephaestus`. Use `npm run test:container`, or the `verify-hephaestus` skill in `.agents/skills/`, to exercise them.
- Never run `hermes` without `HERMES_HOME` set to a scratch folder. Without it, Hermes writes default files into the owner's `~/.hermes`.
- Do not change `~/.hephaestus`, `~/.hermes`, `~/.claude`, `~/.codex`, `~/.agents`, or T3 settings on any machine.
- Put nothing specific to the owner's setup in the repo, commits, PRs, or issue comments: no IP addresses, hostnames, machine names, paths under a home folder, tokens, or link details. Say "the Hephaestus host" and "a worker" instead.
- The Hermes plugin in `templates/hermes/plugin/` uses only the Python standard library and Hermes's own modules. Add no Python dependencies.
- Write ASCII only: hyphens instead of em or en dashes, and straight quotes.

## Checks

Run these before you open a PR. CI runs the same checks, plus the container test, the Hermes test (`npm run test:hermes`), and titer, described below.

```sh
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
```

The repo needs Node 22.13 or later and npm 11 or later, as `package.json` requires. If npm is older than 11, `npm ci` fails with a lockfile error: run `npx -y npm@11.6.2 ci` instead. Never run `npm install` to fix that error, and never change the lockfile or the `engines` field for it.

`npm run test:container` needs Docker. It boots systemd in a privileged container. [Development](docs/development.md) describes the integration tests, which run against a real T3 or Hermes and are skipped by default.

### titer

While you develop a change, run `npx titer check --json` and read the report: it shows whether the change's tests fail on the base code and catch mutants of the changed lines. The repo skill in `.agents/skills/titer/` says how to read it. Never weaken a test to make the check pass: do not delete or skip a test, remove an assertion, loosen a matcher, or update a snapshot without a reason in the PR, and do not change `titer.toml` to pass. A reviewer reads the titer report, from the PR's `titer` job summary or a local run, as evidence of what the tests cover, and asks for changes when a test was weakened. CI runs it report-only, so a failing gate does not fail the job.

## Design rules

### Owners

Each shared concept below has one module that owns it. Before you write logic for one of these concepts, find its owner and extend it, instead of writing another copy in the module you are changing. A change that creates a new owner for a concept adds it to this list in the same PR.

- Factory thread records and their activity live in `ThreadEvents` in `src/t3/events.ts`, the only module that queries the `factory_threads` and `factory_launches` tables besides the schema in `src/store.ts`; another module that needs those rows in its own query, such as `TaskStore`, takes a SQL condition from it, like `threadsSettledSql`. Counts of running threads read `ThreadEvents.busy`. The "thread and launch tables" test in `test/t3/events.test.ts` checks this. Starting or continuing a factory thread goes through `FactoryThreads` in `src/t3/threads.ts`, which records each launch before it calls T3.
- Task rows, their stage, and their event log live in `TaskStore` in `src/factory/tasks.ts`. A stage change goes through `TaskStore.transition`, which refuses any change `TRANSITIONS` does not list. The "stage diagram" tests in `test/factory/tasks.test.ts` walk that table. It also serves the chat feed's event reads, such as `lastEventId`, `eventsAfter`, and `stageEventsBefore`, which `RequestThreads` calls instead of querying `task_events`; the architecture ratchet counts `task_events` reads outside the store modules.
- The pipeline changes a task's stage only through `Pipeline.changeStage` in `src/factory/pipeline.ts`, which writes the stage, sends the owner's "needs you" notice when the task waits on them, and moves the task on the Hermes board. No other pipeline code calls `TaskStore.transition`, `TaskStore.enqueue`, or the board's `setStage`. The architecture ratchet in `test/architecture.test.ts` guards the `transition` calls, and `test/factory/stage-changes.test.ts` checks that each stage change moves the board task and sends one notice when the task waits on the owner.
- Running a worker's setup jobs as turns in one setup thread per factory instance, with the thread's rotation, its replacement after a failed or hung turn, the replay of a turn whose reply was lost, and which setup threads stay unsettled, lives in `SetupThreads` in `src/workers/setup-threads.ts`, which owns the `setup_threads` and `setup_turns` tables. `WorkerManager` sends each such job through it instead of launching a thread.
- Run a child process only through `src/exec.ts`, the one module that imports `node:child_process`: `exec` for a command read when it ends, `start` and `stop` for one whose output streams, and `runSync` for the commands that run in a terminal. It owns the timeout, the SIGKILL that follows SIGTERM, stdin, the buffer limit, and `GIT_TERMINAL_PROMPT=0`.
- The database schema and its migrations live in `src/store.ts`, and a write that must be atomic uses its `transaction`.
- Running `hermes` against the factory's Hermes home goes through the runner `hermesRunner` in `src/hermes/cli.ts` builds, besides `spawnLogin` in `src/hermes/factory-model.ts`, which starts `hermes hephaestus login` with `start` from `src/exec.ts` because it streams the login's output line by line, which the runner cannot do.
- A dashboard route renders its page, reads its form, and reads the store through its request context (`RouteContext` in `src/web/http.ts`, built in `src/web/context.ts`): `render`, `notFound`, `storeDown`, `form`, and `store`. Page modules do not call `layout`, `pageHead`, or `readBody`, and do not unwrap store reads to track a failure banner by hand.
- Intake in `src/factory/intake.ts` owns the issue key and issue-tree derivation. Build an issue's key with `issueKey`, take the tops of a set of issues with `treeTops`, go up to an issue's top with `topOf` or `Intake.waitingTop`, pick the issues that wait on Triage with `waitsOnTriage` or `WAITING_SQL`, and walk down a tree with `Intake.tree` or `Intake.leaves`. Other modules call these and keep no tree logic of their own.
- Whether a repo is a factory project lives in `FactoryProjects` in `src/factory/projects.ts`, which `FactoryServices` builds once from the deployed config. A tool resolves a repo with `FactoryProjects.resolve`, which gives the config's spelling or throws `NotAFactoryProjectError`, lists the projects with `names`, and takes its repo argument as the `repo` schema from the same module.
- The services MCP tools act through, such as the audit runs, the screener, and the project code reader, live in `FactoryServices` in `src/factory/services.ts`, which builds each once from the server's options and lists it in `ToolServices`, the part of `ToolContext` that is the same for every request. A tool takes a service that needs a source, such as `projectCode`, `projectContext`, or `hotspots`, with `context.require`, which throws the one error saying it is not available. The guard a role's calls go through, which charges and scopes the screener's and the auditor's runs, is `FactoryServices.guard`; `FactoryMcp` names no role's guard.
- Cut a long text an MCP tool returns with `cut` in `src/factory/tool.ts`, which keeps the first characters and adds a note of how many it left out.
- Zone clock math lives in `src/time.ts`: a zone's clock at an instant is `wallClock`, its offset from UTC is `zoneOffsetMs`, the instant a wall time names is `fromWall`, which states once that a repeated time is its first pass and a skipped time reads with the offset from before the skip, and a zone name checked and given as Intl names it is `canonicalZone`. Report schedules, cron schedules, and charts call these, and no other module builds an `Intl.DateTimeFormat` with a `timeZone` or `hourCycle`, which the architecture ratchet checks.
- Short month names live in `MONTHS` in `src/time.ts`, and a list of items as a phrase, "a, b, and c" or "a, b, or c", is `sentenceList` in `src/web/html.ts`.
- Markdown an issue author wrote is rendered as dashboard HTML by `markdownHtml` in `src/web/markdown.ts`, which escapes every character of the source, so raw HTML stays text, and keeps only web and mail links.
- Serve a static asset by listing it in `ASSETS` in `src/web/assets.ts`; the server serves every asset there, so adding one needs no change to `src/server.ts`.
- Add or change a factory MCP tool only through its one definition, made with `tool` in `src/factory/tool.ts` and listed in `TOOLS` in `src/factory/mcp.ts`: its name, argument schema, handler, roles, and read-only flag live there, and the server's registration, `ROLE_TOOLS`, the config pages' tool lists, and the Hermes tools digest all derive from it.
- Start a service loop only with `LoopRunner` in `src/loops.ts`, listed in `serviceLoops` in `src/serve.ts`. Do not call `setInterval` anywhere else: the runner is what keeps a loop to one pass at a time and lets shutdown wait for running passes.
- Usage-limit recovery lives in `LimitRecovery` in `src/factory/limits.ts`. It alone reads and writes a task's `limitUntil`, `limitRun`, and `limitedModels`, and keeps the per-thread timers for limited threads. The pipeline calls it when a thread result arrives and on each pass, and a stage change that drops the limited thread spreads `NO_LIMIT` instead of setting the fields.
- The config store in `src/config/store.ts` owns version selection. Read one version with `deployed`, `latest`, or `current`, and draft proposals with `draftProposals`; do not filter `list()` by state outside the store, since it parses every version.
- Lead runs, the one-shot `hermes -p lead chat -q` runs Hephaestus starts for tasks that wait on the lead, and the `lead_runs` table that records each run's task, start, end, outcome, and failure reason, live in `LeadRuns` in `src/factory/lead-runs.ts`, with the cap on runs at once, `LEAD_RUNS`, and the rule for which tasks wait on the lead, `waitsOnLead`. Other code reads or changes lead runs only through it.
- Audit runs, their scope and call limit for the auditor, and each audit's next run and Run now queue, keyed by project and audit name, live in `AuditRuns` and `Audits` in `src/factory/audit.ts`, and the audit settings, their validation, and the presets in `src/config/audit.ts`. Filing an audit finding goes through `Intake.fileFinding`, which records the audit's name and admits the finding when its audit's admission is auto, a run's count of its audit's unhandled findings is `Intake.unhandledFindings`, and `waitsOnTriage` in `src/factory/intake.ts` decides which issues Triage lists. The audit pages live in `src/web/audits.ts`.
- A project's change hotspots, its per-file churn and co-changing file pairs over the newest default-branch commits, and their day-long cache live in `ChangeHotspots` in `src/factory/hotspots.ts`, which reads the commits through `GitHub.recentChanges`; no other code calls `recentChanges`, which the architecture ratchet checks.
- Following request threads in the chat lives in `RequestThreads` in `src/request-threads.ts`: it reads each thread from its saved cursor, keeps only the bot's tracking lines, follows their issues, and saves the newest cursor. A platform supplies only a `ThreadSource`, which finds its threads and reads their messages. The service runs it through `RequestThreads.tick`.
- Each chat platform's reads live in its client: Slack's in `SlackApi` in `src/slack.ts`, with one method per endpoint (`history` and `replies` give one page and its next cursor) and the timestamp order `tsOrder` and `tsMillis`, and Discord's in `DiscordApi` in `src/discord.ts`, whose one `messages` read takes an `after` or a `before`, with the ID order `compareIds`. `RequestThreads` and `ChatSearch` call these instead of their own reads or comparisons. A platform's channel ID shape is its `idShape` in `PLATFORMS` in `src/messaging.ts`, which `ChatSearch` checks a chat against too. The architecture ratchet checks these.
- The status reaction a Slack request shows for a task's stage, and the emoji names, live in `statusReaction` in `src/status-reactions.ts`; `RequestThreads` puts it on the thread's first message.
- Which tasks a report counts as done lives in `doneTasks` in `src/factory/stats.ts`: a task is done at its first Done, its review rounds are its lifetime rounds, and its merge time comes from the same query. Stats, `src/factory/chart.ts`, and `src/factory/plot.ts` read it instead of their own query. `src/factory/analytics.ts` keeps its own rules.
- The role a coding thread plays, engineer for an implement thread and reviewer for a review thread, lives in `ROLE_LABELS` in `src/factory/stats.ts`. Usage stats, plots, and Analytics name a thread's role through it instead of their own mapping, which the architecture ratchet checks.
- Grouping per-worker notices that say the same thing into one entry that names the workers goes through `groupWorkerNotices` in `src/web/notice-groups.ts`, which Home's usage-limit notices and Provider usage on Work call.
- A cron schedule in words lives in `describeCron` in `src/web/schedule-words.ts`. A dashboard schedule field is the schedule picker in `src/web/schedule-picker.ts`: `schedulePicker` gives the day checkboxes and time of day, and `cronPicker` adds an Advanced cron field and the words under them for a schedule stored as cron, reads a saved cron into the controls with `cronFields`, and writes the controls back as cron with `fieldsCron`. Its script asks the module's `/schedule-words` route for the words as the owner changes the controls. Parsing cron and its next run stay in `src/web/schedule-time.ts`, which config validation imports, so it imports nothing from the page modules.
- Turning a chart into an attachment goes through `deliverChart` in `src/factory/chart-image.ts`, which draws the PNG, writes it to the chart folder, and gives the reply text with its `MEDIA:` line.
- Project script proposals, their evidence, and the issue approving one files live in `ScriptProposals` in `src/factory/script-proposals.ts`, which files through `Intake.fileIssue` and finds an issue whose filing lost its reply through `Intake.filedMatching`; no other module names the `script_proposals` or `script_evidence` tables, which a test in `test/factory/script-proposals.test.ts` checks.
- The GitHub client in `src/factory/github.ts` is the only code that runs `gh`, besides `src/workers/config-repo.ts`, which creates the config repo and lets git sign in through `gh`. Add a GitHub read or write to the client, which holds the one not-found check, comment post, and paginated list read, and bounds every call.

### Architecture ratchet

`test/architecture.test.ts` counts, in each file under `src/`, patterns these rules forbid: a config version picked by scanning `list()`, an issue key built outside `issueKey`, a `tasks.transition` call outside `Pipeline.changeStage`, `setInterval` outside `LoopRunner`, a page module calling `layout`, `pageHead`, `readBody`, or `sendHtml`, `child_process` outside `src/exec.ts`, `SELECT *`, SQL in `src/web/`, a `task_events` read outside `src/factory/tasks.ts` and `src/store.ts`, a `recentChanges` call outside `ChangeHotspots`, a repo matched to the config by hand in an MCP tool module or project reader instead of `FactoryProjects.resolve`, the `repo` argument schema written outside `src/factory/projects.ts`, a chat message endpoint named outside its one client method, a Discord ID or Slack timestamp ordered outside its client, a Slack or Discord channel ID shape written in a chat module instead of taken from `PLATFORMS`, a thread kind mapped to a role name outside `ROLE_LABELS`, an `Intl.DateTimeFormat` built with a `timeZone` or `hourCycle` outside `src/time.ts`, and an export no other file imports. Each rule has an allowed count per file, and a file it does not list may have none. The test fails when a count goes up, so fix the code, and when a count goes down, so lower that file's baseline in the same change. Never raise a baseline to make a change pass.

### Performance rules

These rules apply to code that runs on a schedule, such as a service loop's pass, or once per request, such as a dashboard route or an MCP tool.

- A new query that looks rows up by a key uses an index. Add the query to the "schema indexes" test in `test/store.test.ts`, which fails when SQLite plans a table scan or a temporary sort for it. The query plan guard in `test/query-plan-guard.ts` also fails any test that runs a statement from `src/` that scans a table on its `LARGE_TABLES` list. A statement that must scan, such as a report over every task, goes on its `ALLOWED_SCANS` list with the reason.
- Do not run a query or a `gh` or `hermes` call once per row inside a loop when one batched call can do the work. Read the rows together, then work on them in memory.
- Work per pass scales with active work, not with history. A pass reads unfinished tasks, running threads, and pending launches, not every row ever written.
- Polling of an outside service, such as GitHub, T3, or Hermes, is throttled while nothing changes, so a quiet factory does not call it on every pass.
- On a table with large text columns, such as issue bodies or thread items, a read lists the columns it needs instead of `SELECT *`. The test "selects a task's script only in the read that launches it" in `test/workers/manager.test.ts` checks this for `worker_tasks`.

## Code and docs

- Title PRs as `type(scope): summary`, such as `fix(factory): keep in-flight tasks on their branch`.
- Do not add code that upgrades data earlier Hephaestus builds wrote, such as a rewrite of stored rows or files, a fallback for an old config key, or an old route or role name, unless the owner asks for it. The schema migrations in `src/store.ts` still build a fresh install's database, so add new ones after them and never remove or reorder them.
- Build behavior changes test-first. A new test must fail on the base branch for the reason the change fixes.
- Keep `docs/` and `README.md` true to the code. Describe current behavior in present tense, in plain sentences.
- Code comments explain why, not what. Do not use markdown in code comments or commit messages.
- Secrets never go on a command line, in page HTML, or in logs. Pass them on stdin or in a file with mode 600.
- Text Hephaestus writes on the Chat pages, on the planning model page (`/config/models/planning`), and in chat messages never names the factory's Hermes roles (communicator, lead, improver). The page tests check the pages, `test/hermes/plugin-python.test.ts` checks the Hermes plugin's refusals that the planning model page shows, and a change to chat text needs its own test.
