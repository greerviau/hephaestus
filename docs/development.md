# Development

```sh
npm run lint
npm run format:check
npm run typecheck
npm test
npm run test:container   # needs Docker; boots systemd in a privileged container
npm run test:hermes      # needs Docker; runs the Hermes integration test against a real Hermes
```

## Integration tests

`HEPHAESTUS_T3_INTEGRATION=1 HEPHAESTUS_T3_WORKER=<environment id> npx vitest run test/t3/integration.test.ts` runs one short thread on a real worker through this host's T3, then archives it and revokes its session.

`HEPHAESTUS_HERMES_INTEGRATION=1 HEPHAESTUS_HERMES_BIN=<hermes> HEPHAESTUS_HERMES_ROOT=<empty folder> npx vitest run test/hermes/integration.test.ts` syncs the factory profiles and drives the board against a real `hermes` CLI. Run it only where a stray write cannot reach anyone's real Hermes home, such as a container. `npm run test:hermes` runs it in a container, with Hermes pinned to one commit in `test/container/hermes.Dockerfile`. Against a fake model and a fake Hephaestus MCP server, it lists the tools each factory profile offers on every platform a role runs on, and checks that Hermes refuses a role's call to `read_file`.

`HEPHAESTUS_GITHUB_INTEGRATION=1 HEPHAESTUS_GITHUB_REPO=<owner/name> npx vitest run test/factory/github-integration.test.ts` runs against GitHub through the signed-in `gh`. In the repo it names, it files a three-level issue tree and a fourth issue that blocks the leaf issue, checks the links the open-issue read returns, and deletes the four issues at the end. Use a test repo where the `gh` account may delete issues. `HEPHAESTUS_GH_BIN` points it at another `gh`.
