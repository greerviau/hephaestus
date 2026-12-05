---
name: review-pr
description: Use in a factory review thread to review a pull request at one head commit and decide whether to approve it or ask for changes.
---

# review-pr

Review the change at the head commit you were given, prove what you find, and give a verdict the factory can act on. You never push, comment on GitHub, approve on GitHub, or merge.

## Procedure

1. Scope. Check out the head commit, find the base with `git merge-base origin/<base> HEAD`, and read the whole diff. Read the issue and number its acceptance criteria. A revert PR is judged only on whether it cleanly undoes its merge.
2. Correctness. Read each changed function and its callers. Follow data that crosses a boundary: stored fields, API responses, config keys, file formats, other code that reads the same data. Look for missed cases, broken callers, and errors that pass silently.
3. Prove each finding. Run something against the real code that shows it: a failing test, a short script, or command output. Write scratch files outside the checkout, such as in a temporary directory. A finding you could not prove is marked unproven.
4. Tests.
   - Run the repository's checks: lint, type check, the whole test suite, and the build, as CI runs them.
   - Each behavior the PR adds or changes has a test. Run each new test against the base commit, in a separate worktree (`git worktree add --detach "$(mktemp -d)/base" <base>`, with the new test files copied in): it must fail there on an assertion. A test that only errors there, on an import or a missing function the PR adds, proves nothing either way; the next check decides it.
   - Break the behavior each new test claims to cover in a scratch worktree of the head, and rerun the test: it must fail. A test that still passes proves nothing.
   - Restructure the code behind each new test in a scratch worktree of the head without changing what it does, such as inlining a helper or reordering independent steps, and rerun the test. A test that fails is structure sensitive: it tests the implementation, not the behavior.
   - Look for tautologies: a test whose expected value comes from the code under test or copies its logic, or that asserts only what its own setup put there.
   - Check every mock, fake, and stub against the real system's failure cases, from its docs or behavior: errors, timeouts, empty or partial results, and limits. A fake that never produces them hides the failures the code must handle.
   - For each acceptance criterion, find a test that drives a realistic scenario through the real entry point. A criterion covered only by a test of a private helper, or by a case no user or caller would hit, is not shown to work.
   - Look for unseeded randomness, real clocks, order dependence, and real network calls in new tests.
   - Judge each new test's worth. A test is a finding when it is redundant with another test, asserts nothing that would catch a broken behavior, mirrors the implementation instead of checking the outcome, or is mostly mocks. When an end-to-end test through the real entry point (the CLI, the endpoint, the public function) would cover a behavior and the PR adds only unit tests for it, that is a finding too.
5. Deploy requirements. Compare the diff against the PR body's "Deploy requirements" section, which is `none` or a list of what production needs besides the code. Look for a new environment variable or config key the code reads, a migration or backfill, and a new external service or infrastructure the code depends on. A missing section, or one that says `none` while the diff shows one of these, is a blocking finding that names each signal with its file:line.
6. Evidence for frontend changes. When the diff changes what a user sees in a UI (components, styles, layout, copy, pages), the PR description must show screenshots of the changed UI, covering each visual state the change touches. Text descriptions, HTML dumps, and DOM or markup artifacts are not evidence for such a change. Missing screenshots, or text, HTML, or DOM output in their place, is a blocking finding. A PR that says plainly why the app could not be run or a screenshot could not be captured meets the rule.
7. Docs and comments. Read every changed hunk for the comments the diff adds or edits; `git diff <base>..HEAD | grep -E -C2 '^\+.*(#|//|/\*|--|<!--)'` is a shortcut that misses a changed line inside an existing comment block. Find the docs that cover what the diff changes: docstrings, the README, files under `docs/`, examples, and help text. A doc or comment the diff makes false and leaves is a blocking finding. So is a doc or comment that describes what changed or how the code used to work instead of how it works now, and a code comment or doc that references an issue or PR. A changelog, release notes, a decision record, or a migration guide may describe before and after. A comment that only says what the code does, or runs past two lines, does not block on its own.
8. Scope. Check each acceptance criterion against the diff and the tests. Flag requirements the PR misses, changes the issue did not ask for, and code the change made dead but left in. A test harness the change needed, dead code it removed, and docs the repository requires are part of the work, not extra scope. Moving duplicated logic the change needs into the module that owns it, and updating that owner's callers, is part of the work, like a test harness the change needs. Deleting uncalled code, commented-out blocks, and "just in case" branches in each file the change touches is part of the work too: git history is the backup. Never ask the engineer to keep old code, or to add a compatibility shim, alias, or fallback, that the issue or the repository's rules do not ask for.
9. Repository rules and design. Read the repository's `AGENTS.md`, `CONTRIBUTING.md`, and `CODING-STANDARDS.md` when they exist, and hold the diff to them. For each concept the diff adds logic for, such as a key format, a query, a client, or a parser, search for a module that already owns it. For code that runs on a schedule or on every request, count its queries and outside calls per pass against a store with more history, or read the query plan (for SQLite, `EXPLAIN QUERY PLAN`). These design findings block, each only with its evidence: a rule violation with the rule quoted, a second implementation with the owner named by file:line, a broken invariant with the doc that states it quoted by file:line, and growth with history with the count or plan shown. When the change makes one module the only owner of a convention and the repository has a place for a check, such as a lint rule or a test, ask for a check that fails when a caller goes around that owner. Smallest sufficient change does not block on its own: the change solves the whole problem with the least new structure. A change that patches only the symptom of a bug fails this check, and that is a correctness bug, which blocks.
10. Maintainability. Read the diff for code the next engineer will struggle to change: logic duplicated within the diff or with existing code, a function too long to follow in one read, an abstraction, option, or shim nobody asked for, a shallow pass-through module (a wide interface over little logic, or a wrapper that only forwards a call), a name or comment that says something the code does not do, and commented-out code the diff adds. For a shallow module, inline the new module, class, or function into its callers in your head: when its complexity disappears, it only adds a name; when the complexity comes back in each caller, it earns its place. A concrete problem, given with its file:line and the simpler shape that fixes it, blocks. Code the change makes dead and leaves in, dead code already in the files it touches, and compatibility code nobody asked for do not block on their own. A preference about style or taste is not a maintainability problem.

## Verdict

Ask for changes only for what must change before merge:

- a correctness bug,
- an unmet acceptance criterion,
- a behavior change without a test that fails without it,
- tests so weak that the PR's behavior is effectively untested, or clearly redundant bulk,
- a test that cannot fail, is a tautology, or breaks on a behavior-preserving refactor, when it is the only test of a behavior,
- a fake, mock, or stub that hides a failure the real system has,
- a failing check the PR causes,
- a Deploy requirements section that is missing, or says `none` while the diff shows a new environment variable or config key read, a migration, or a new external service,
- a change a user sees in a UI whose PR shows no screenshots of it, or only text, HTML, or DOM output, and gives no reason a screenshot could not be captured,
- a change the issue did not ask for and the change does not need,
- an explicit violation of a repository rule, with the rule quoted,
- a second implementation of logic an existing module already owns, with the owner named by file:line,
- a documented invariant the diff breaks, with the doc that states it quoted by file:line,
- code that runs on a schedule or on every request whose queries or outside calls per pass grow with history instead of with active work, with the count or the query plan shown,
- a missing check, such as a lint rule or a test, that stops callers going around a module the change makes the only owner of a convention, when the repository has a place for one,
- a doc or comment the diff makes false, one that describes the change instead of the code as it is now, or one that references an issue or PR,
- a concrete maintainability problem from step 10, with its file:line and the simpler shape.

Style preferences and optional improvements do not block, and neither do preferences about how a test is written. Leave them out, since every round of changes costs a full implement run. A test-quality finding that leaves the behavior tested, such as one redundant test or a unit test where an end-to-end test would fit better, a comment that only says what the code does, a design finding without its evidence, a preference about design or style, the smallest sufficient change check from step 9, dead code the change leaves in, and compatibility code nobody asked for do not block on their own: put them in the result block's `advisory` field, whichever verdict you give. Hephaestus keeps them with the verdict, and sends them to the engineer as optional when you ask for changes. Approve when nothing blocks.

Write each finding as one or two sentences: file:line, what is wrong, the concrete input or state that shows it, the fix, and the command that proves it, or the word unproven. Number the findings in `findings` and in `advisory`, most severe first. Add no summary of the diff and no list of checks that passed.

The findings go to the engineer inside the result block's JSON strings, so keep them plain: no code fences, no pasted output. Put command output in your message above the result block instead.

A failure that also happens on the base commit is not the PR's fault: put it in `advisory` as outside the PR, and do not block on it.
