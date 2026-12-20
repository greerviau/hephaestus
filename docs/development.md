# Development

```sh
npm run lint
npm run format:check
npm run typecheck
npm test
npx titer check          # checks that the change's tests test the change; see below
npm run test:container   # needs Docker; boots systemd in a privileged container
npm run test:hermes      # needs Docker; runs the Hermes integration test against a real Hermes
npm run perf:dashboard   # dashboard bytes and timings on a seeded data set; see docs/performance.md
```

## titer

`npx titer check` runs [titer](https://github.com/greerviau/titer), pinned in `package.json` and set up in `titer.toml`, on the working tree against the merge-base with the remote default branch. It scans for weakened tests, runs the changed tests against the base code, where a test that fails detects the change, mutates the changed source lines in `src/`, and scores changed functions by complexity. It runs tests in temporary worktrees and never changes the checkout. `--json` prints the full report, and the repo skill in `.agents/skills/titer/` and `.claude/skills/titer/` says how to read it.

Its exit code is the gate's result:

- 0: the gate passes.
- 1: the gate fails: no changed test fails on base and the tests catch none of the mutants, so the change is unproven.
- 2: the check could not run, for example because a changed test fails on head or `titer.toml` is invalid.

The `titer` workflow runs it on every pull request and writes the report to the job summary. It is report-only: the job passes whether the gate passes or fails. It fails only when the check could not run.

Dependabot opens a PR when titer has a new release, one for the `package.json` pin and one for the Action. On the `package.json` PR, the `titer skill` workflow regenerates the repo skill for the new version. GitHub holds the checks on that commit until someone selects "Approve workflows to run" on the PR.

## Architecture ratchet

`test/architecture.test.ts` reads every file under `src/` and counts the patterns that AGENTS.md's design rules forbid, such as `SELECT *`, `setInterval` outside the loop runner, or an export no other file in `src/` or `test/` imports. Each rule holds an allowed count per file, and a file it does not list may have none. A count above its baseline fails the test with the rule, the file, the count, the baseline, and what was found: fix the code. A count below its baseline also fails, so the fix is kept: lower that file's baseline in the same change.

## Query plan guard

`npm test` loads `test/setup.ts`, which wraps node:sqlite's `prepare` for the whole run. The first time a statement from `src/` is prepared, the guard asks SQLite for its query plan, with every parameter unbound and so null. A test fails when the plan scans a table that grows with history, as `LARGE_TABLES` in `test/query-plan-guard.ts` lists them, through no index or through a whole index. Its failure gives the SQL and the plan. A scan of a partial index passes, since it reads only the rows the index holds. Statements tests prepare themselves are not checked, and the service never loads the guard.

Fix a caught statement with an index it can use. A statement that must scan, such as a chart over every task, goes on `ALLOWED_SCANS` in the same file, keyed by its SQL with whitespace collapsed, with the reason it scans.

## Dashboard byte budget

`npm test` runs `test/perf/budget.test.ts`, which seeds a month of factory history, loads the main dashboard pages, and fails when a page loads more script or CSS than `BUDGET` in `test/perf/measure.ts` allows. [Performance](performance.md) gives the targets, the budget, and the `npm run perf:dashboard` command that reports the bytes and browser timings.

## Integration tests

`HEPHAESTUS_T3_INTEGRATION=1 HEPHAESTUS_T3_WORKER=<environment id> npx vitest run test/t3/integration.test.ts` runs one short thread on a real worker through this host's T3, then archives it and revokes its session.

`HEPHAESTUS_HERMES_INTEGRATION=1 HEPHAESTUS_HERMES_BIN=<hermes> HEPHAESTUS_HERMES_ROOT=<empty folder> npx vitest run test/hermes/integration.test.ts` syncs the factory profiles and drives the board against a real `hermes` CLI. Run it only where a stray write cannot reach anyone's real Hermes home, such as a container. `npm run test:hermes` runs it in a container, with Hermes pinned to one commit in `test/container/hermes.Dockerfile`. Against a fake model and a fake Hephaestus MCP server, it lists the tools each factory profile offers on every platform a role runs on, and checks that Hermes refuses a role's call to `read_file`.

`HEPHAESTUS_GITHUB_INTEGRATION=1 HEPHAESTUS_GITHUB_REPO=<owner/name> npx vitest run test/factory/github-integration.test.ts` runs against GitHub through the signed-in `gh`. In the repo it names, it files a three-level issue tree and a fourth issue that blocks the leaf issue, checks the links the open-issue read returns, and deletes the four issues at the end. Use a test repo where the `gh` account may delete issues. `HEPHAESTUS_GH_BIN` points it at another `gh`.
