# Glossary

## Outside issue

An open GitHub issue on a factory project that Hephaestus did not file. Intake records it with `provenance = 'external'` and state `awaiting-owner`, and it waits for the owner to admit or reject it on the Triage page. See `src/factory/intake.ts`.

## Container issue

An issue with one or more sub-issues on GitHub. Intake reads whether an issue has sub-issues from GitHub's sub-issue count in its open-issue read and stores it on the issue's record as `container`. A container issue never gets a task: admitting it admits every leaf issue under it, now and whenever one is attached later, and rejecting it rejects its whole issue tree. Hephaestus closes an admitted container issue once all its sub-issues are closed.

## Leaf issue

An issue with no sub-issues. Only a leaf issue gets a task.

## Issue tree

A container issue plus every issue under it, at any depth. A sub-issue can be in another repo of the same owner. Hephaestus derives a tree from two sources: the sub-issue list intake keeps for each open container issue in a factory project that waits for the owner or is admitted, and for each container issue on those lists, open or closed, at any depth; and the parent link each issue's record keeps (`parent_repo`, `parent_number`), which fills in issues no kept list holds. Both are as intake last read them, so an issue intake has not read since it changed, or never read open, may hold an older link or none.

## Factory-filed issue

An issue Hephaestus filed for a role, such as one the communicator files from a chat or one the lead files to split a task, which the lead files as a sub-issue of the task's issue. Intake records it with `provenance = 'factory'` and admits it when it is filed, except a finding of an audit whose findings wait on Triage.

## Admission

The decision that an issue becomes a task: the owner's for an outside issue or a finding of an audit whose findings wait on Triage, and intake's for any other factory-filed issue or for an issue under an admitted container issue. Admitting creates the task and its board task for the lead, and keeps the issue's title and body with the task. Rejecting changes the issue's state in Hephaestus, and on the Triage page can also post the owner's reason as a comment and close the issue on GitHub when the owner asks.

## Hermes role

One of the factory's agents that runs as a Hermes profile on the Hephaestus host: the communicator, the lead, the improver, the screener, and the auditor. Each role reaches Hephaestus through its own MCP token and gets only the tools in `ROLE_TOOLS` (`src/factory/mcp.ts`). Text on the Chat pages, on the planning model page, and in chat messages never names a role.

## Communicator

The Hermes role behind Chat. It answers questions about the factory and its projects, works with issues and pull requests when the owner asks, and proposes config changes that the owner agreed to in chat.

## Lead

The Hermes role that takes each admitted task once. It reads the issue, then queues the task with a brief and a place in the queue, defers it, splits it, or escalates it to the owner. Hephaestus also escalates tasks to the lead when an implement or review thread fails. The lead can restart, queue, or defer any task that is not finished, parked, or under way, including one escalated to the owner. Hephaestus, not the lead, starts queued tasks and runs each stage.

## Improver

The Hermes role behind self-improvement. It runs nightly, reads the day's threads, and files config proposals and script proposals.

## Self-improvement

The factory's nightly review of its own threads and the config and script proposals that come from it, which wait for the owner on the Settings page's Versions tab (`/settings/versions`). The improver files these proposals, and an update that ships new starter skills files one too. A proposal changes nothing until the owner approves it. The dashboard, chat alerts, and docs call this feature self-improvement, never the nightly review or Proposals.

## Script proposal

A script for one factory project that the improver proposes with `propose_script`, to replace a manual, deterministic process threads of several of the project's tasks repeated. It waits for the owner with the config proposals; approving it files an issue on the project, which intake admits as a task, and rejecting it files nothing. See `src/factory/script-proposals.ts`.

## Screener

The Hermes role that reads one waiting issue tree at a time, on its top issue, with its project's docs and code, and stores a suggestion for the owner: admit it, reject it, or ask its author for detail. It only reads, and the owner makes every decision. See `src/factory/screener.ts`.

## Auditor

The Hermes role behind audits. Hephaestus runs it for one audit at a time, on the audit's schedule, when the owner has turned the audit on, or once when the owner presses Run now, to check the project's default branch against the audit's goal. It reads the code, the open issues, how long recent CI runs took, and the change hotspots, files findings with `file_finding`, and ends each run with `submit_summary`, its summary of what it read and why it filed what it did. See `src/factory/audit.ts`.

## Audit

A recurring, read-only, goal-based check of one project's default branch, under `projects.<repo>.audits`: a name unique in the project, a goal, an evidence bar each finding must meet, a cron schedule, a cap on issues filed per run, an admission choice, and an on/off switch, off by default. A preset, such as Design drift, is starting text copied into a new audit. See `docs/factory.md`.

## Audit finding

An issue the auditor files with `file_finding`, with an `## Evidence` section that meets its audit's evidence bar. Intake records it as factory-filed, with `filed_by = 'auditor'` and the name of the audit that filed it, and admits it on filing only when its audit's admission is auto; otherwise it waits for the owner on the Triage page, like an outside issue, labeled with its audit.

## Suggestion

The screener's latest verdict on an outside issue or an audit finding, or on the issue tree it heads, with its reason, size, urgency, related and duplicate issues, a summary of the work, and a question for the author when the verdict is ask. Hephaestus keeps one per issue.

## Coding thread

An implement or review thread that runs in T3 on a worker. Coding threads are not Hermes roles.

## Escalation

Handing a task to the lead or to the owner for a decision. A task's `escalatedTo` says which one.

## Triage (Hermes board)

A Hermes kanban status. Hermes moves a task there when it is blocked again after an unblock, and nothing picks it up there, so the Hephaestus plugin moves such tasks out of it (see `docs/hermes.md`). It is unrelated to the owner's decision on outside issues, which the dashboard's Triage page holds.
