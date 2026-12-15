<p align="center"><img src="docs/images/banner.jpg" alt="Hephaestus" width="800"></p>

Hephaestus turns your repos into a software factory. You ask for work, AI agents build it on your own machines, a second agent reviews it, and Hephaestus merges it when your policy allows. Agents follow test-driven development, know how to write and maintain clean code, hold each change to your repo's own checks and standards, and post evidence that the changes work.

Hephaestus is maintained by its own hephaestus factory.

## Key features

- Fully configurable: you decide per project how much autonomy the factory has.
- Ask for work in chat (Discord, Telegram, or Slack) or by opening GitHub issues.
- Coding agents implement each task in a [T3 Code](https://github.com/pingdotgg/t3code) thread using your T3 environments.
- Agents collect evidence of their work, such as screenshots and logs, and post it in chat threads.
- Separate agents review each PR and validate the evidence.
- A merge policy decides what merges on its own and what waits for you.
- When a merge fails its checks, Hephaestus reverts it automatically.
- A self-improvement loop proposes factory optimizations for you to approve.
- A dashboard shows what needs you, what is running, past work, and analytics.

## Requirements

On the host that runs Hephaestus:

- Linux with a systemd user session
- Node.js 22.13 or newer
- [T3 Code](https://github.com/pingdotgg/t3code), with your worker machines linked to it
- [Hermes Agent](https://github.com/NousResearch/hermes-agent), with `hermes` on your `PATH`. Hephaestus runs it with its own Hermes home and does not touch `~/.hermes`.
- The GitHub CLI (`gh`), signed in

On each worker: T3 Code, Claude Code or the Codex CLI, `git`, `python3`, and `gh` signed in to an account that can read your repos. One provider is enough: Implement and Review both run on whichever one the worker has signed in.

## Install

```sh
git clone https://github.com/greerviau/hephaestus.git
cd hephaestus
npx -y npm@11 ci
npm run build
node dist/cli.js install
```

Install asks for a dashboard password of 12 or more characters, then starts the service. Open `http://<host>:7700` (the default port), sign in, and finish setup. **Home** links to each required step until setup is done:

1. **Config**: name a private repo to store config versions, such as `you/hephaestus-config`. Hephaestus creates it if needed.
2. **Machines**: click **Make worker** on each machine that should run tasks. Then sign in Claude or Codex, as the page shows. A worker is ready when its checks pass.
3. **Projects**: add each repo and pick a policy preset.
4. **Config > Versions**: approve and deploy a config version.
5. **Config > Models > Planning and chat**: pick a provider, sign in, and choose the model the factory plans and chats with.
6. **Config > Models** (optional): choose the provider and model for Implement and Review. A job you leave unset runs on the provider a worker has signed in. With both signed in, Implement runs on Claude and Review on Codex. Each job can also have a backup model, which its threads move to when the job's own model runs out of usage.
7. **Chat** (optional): connect a Discord, Telegram, or Slack bot.

## Use it

Ask for work in chat, with **Request work** on the **Work** page, or by opening an issue on a factory repo and admitting it. **Home** lists everything that needs you: merges to approve, self-improvement proposals, workers to sign in, and how many issues opened outside Hephaestus wait on **Triage**, where you admit or reject them. **Pause** in the sidebar stops the factory starting new work: no task thread starts or resumes, and no task planning, scheduled audit, Triage suggestion, self-improvement run, or worker check starts until you resume. **Pause project** on a project's page does the same for that project's tasks, planning, audits, and suggestions alone. Running work finishes. [The factory](docs/factory.md#pause) lists what each pause holds.

Each project's policy starts from a preset, and you can change any setting:

| Policy     | Merges on its own when                                                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strict`   | never: every merge waits for you                                                                                                                                                                                     |
| `standard` | checks pass and the reviewer approved the exact head commit, unless the PR touches an escalation path such as `.github/workflows/`, or its "Deploy requirements" section is missing or lists a step outside the code |
| `yolo`     | checks pass and the reviewer approved the exact head commit, whatever the PR touches or its deploy requirements                                                                                                      |

## Update and uninstall

```sh
node dist/cli.js update
```

Update pulls the update branch from `origin` (`main` unless the **Update** page names another), rebuilds, and restarts the service. It rolls back if the build fails or the new build does not start. The dashboard also shows an **Update now** button when a new version is available.

```sh
node dist/cli.js uninstall
```

Uninstall removes Hephaestus from every worker and the host. Afterwards, revoke any tokens you gave the factory agents.

## Documentation

- [Architecture](docs/architecture.md)
- [Install and uninstall](docs/install.md)
- [Configuration](docs/configuration.md)
- [Dashboard](docs/dashboard.md)
- [Workers](docs/workers.md)
- [The factory](docs/factory.md)
- [Factory Hermes](docs/hermes.md)
- [T3 integration](docs/t3.md)
- [Performance](docs/performance.md)
- [Development](docs/development.md)
