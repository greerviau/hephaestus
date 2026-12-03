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

Run these before you open a PR. CI runs the same checks, plus the container test and the Hermes test (`npm run test:hermes`).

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

## Design rules

- A dashboard route renders its page, reads its form, and reads the store through its request context (`RouteContext` in `src/web/http.ts`, built in `src/web/context.ts`): `render`, `notFound`, `storeDown`, `form`, and `store`. Page modules do not call `layout`, `pageHead`, or `readBody`, and do not unwrap store reads to track a failure banner by hand.
- Intake in `src/factory/intake.ts` owns the issue key and issue-tree derivation. Build an issue's key with `issueKey`, take the tops of a set of issues with `treeTops`, go up to an issue's top with `topOf` or `Intake.waitingTop`, pick outside issues with `isOutside` or `OUTSIDE_SQL`, and walk down a tree with `Intake.tree` or `Intake.leaves`. Other modules call these and keep no tree logic of their own.
- Serve a static asset by listing it in `ASSETS` in `src/web/assets.ts`; the server serves every asset there, so adding one needs no change to `src/server.ts`.
- Add or change a factory MCP tool only through its one definition, made with `tool` in `src/factory/tool.ts` and listed in `TOOLS` in `src/factory/mcp.ts`: its name, argument schema, handler, roles, and read-only flag live there, and the server's registration, `ROLE_TOOLS`, the config pages' tool lists, and the Hermes tools digest all derive from it.
- Start a service loop only with `LoopRunner` in `src/loops.ts`, listed in `serviceLoops` in `src/serve.ts`. Do not call `setInterval` anywhere else: the runner is what keeps a loop to one pass at a time and lets shutdown wait for running passes.
- Usage-limit recovery lives in `LimitRecovery` in `src/factory/limits.ts`. It alone reads and writes a task's `limitUntil`, `limitRun`, and `limitedModels`, and keeps the per-thread timers for limited threads. The pipeline calls it when a thread result arrives and on each pass, and a stage change that drops the limited thread spreads `NO_LIMIT` instead of setting the fields.
- The config store in `src/config/store.ts` owns version selection. Read one version with `deployed`, `latest`, or `current`, and draft proposals with `draftProposals`; do not filter `list()` by state outside the store, since it parses every version. `test/config/version-selection.test.ts` checks this.
- The GitHub client in `src/factory/github.ts` is the only code that runs `gh`, besides `src/workers/config-repo.ts`, which creates the config repo and lets git sign in through `gh`. Add a GitHub read or write to the client, which holds the one not-found check, comment post, and paginated list read, and bounds every call.

## Code and docs

- Title PRs as `type(scope): summary`, such as `fix(factory): keep in-flight tasks on their branch`.
- Do not add code that upgrades data earlier Hephaestus builds wrote, such as a rewrite of stored rows or files, a fallback for an old config key, or an old route or role name, unless the owner asks for it. The schema migrations in `src/store.ts` still build a fresh install's database, so add new ones after them and never remove or reorder them.
- Build behavior changes test-first. A new test must fail on the base branch for the reason the change fixes.
- Keep `docs/` and `README.md` true to the code. Describe current behavior in present tense, in plain sentences.
- Code comments explain why, not what. Do not use markdown in code comments or commit messages.
- Secrets never go on a command line, in page HTML, or in logs. Pass them on stdin or in a file with mode 600.
- Text Hephaestus writes on the Chat pages, on the planning model page (`/config/models/planning`), and in chat messages never names the factory's Hermes roles (communicator, lead, improver). The page tests check the pages, `test/hermes/plugin-python.test.ts` checks the Hermes plugin's refusals that the planning model page shows, and a change to chat text needs its own test.
