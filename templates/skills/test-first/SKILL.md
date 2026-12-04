---
name: test-first
description: Use in a factory implement thread before changing any code behavior, including features and bug fixes, even when the issue does not ask for tests.
---

# test-first

Write the failing test before the code, for every behavior the task changes. Writing the code first and the test after is not test-first, and you never report it as test-first.

## Loop

1. Read the issue and the brief, and list each behavior they ask for. Each one gets its own test. Read the repository's CONTRIBUTING and architecture docs, and match the patterns the code around the change already uses. Change only what those behaviors need: a change they do not need goes in the PR body under "Found, not fixed", not in the code. Moving duplicated logic the change needs into the module that owns it, and updating that owner's callers, is part of the work, like a test harness the change needs. Search for the module that owns each concept the behavior touches, and name each owner you extended in the PR body.
2. Explore real use first. Before you write a test, run the nearest existing behavior the way a user or caller does, read the real docs of each API or library the change calls, and try bad inputs: empty, malformed, too large, missing, and repeated. Note the realistic scenarios and the real failure cases you saw. Build the tests from those scenarios, not from the code's own structure.
3. Pick the seam. Prefer an end-to-end test that drives the real entry point a user or caller hits (the CLI, the endpoint, the public function), not a private helper, whenever one is feasible. A few end-to-end tests beat many unit tests. Write a narrower unit test only when an end-to-end test cannot reach the behavior or would be impractical, such as a rare error path that needs a fault the whole path cannot produce, and say why in the PR body.
4. When the repository has no harness for that seam, build it first, in its own commit.
5. Red. Write one test and run it. Confirm it fails because the behavior is missing, not because of an import error, a typo, or a missing fixture. Copy the test name and the failure message into your notes for the PR.
6. Green. Write the least code that makes it pass, in the module that owns the concept rather than in a new copy beside it.
7. Refactor while every test stays green. Delete code, tests, config, and docs the change makes dead, and add no compatibility shim, alias, or fallback for the old behavior that the issue does not ask for. Deleting uncalled code, commented-out blocks, and "just in case" branches in each file the change touches is part of the work too: git history is the backup. This overrides "Found, not fixed" for those files.
8. Repeat for the next behavior.

A bug fix starts from a test that reproduces the bug: it fails before the fix and passes after. Use the `find-root-cause` skill when the cause is not known.

## Deep modules

Prefer deep modules: a small, simple interface that hides substantial logic. Do not add a pass-through wrapper, a one-use helper, or an extra layer that only renames or forwards a call. When the change touches a shallow one, fold it into the module that owns the concept and update its callers.

## Check each test

- Break the behavior on purpose (return a wrong value, skip a side effect, do it twice) and rerun the test. It must fail. Then undo the break.
- Restructure the code behind the test without changing what it does. The test must still pass. A test that breaks on a refactor tests the implementation, not the behavior.
- Expected values come from the issue or the domain, never from running the code under test.
- Fake only an external system the test cannot run, such as a third-party API, and only where the code already puts a boundary in front of it. When the code calls one directly, add that boundary as part of the change, so production uses the real client and the test a fake. A fake behaves like the real system, including its failures: errors, timeouts, empty and partial results, and limits.
- No unseeded randomness, real clocks, sleeps, test order dependence, or real network calls.

## Keep only tests worth having

Do not add redundant, trivial, or low-value tests. Leave out:

- a test that covers what another test, new or existing, already covers,
- a test that restates the implementation, such as one that asserts the code calls what it calls, or that copies the code's own logic to compute the expected value,
- a test of a getter, a constructor, plain wiring, or a mock, which checks the test setup rather than the behavior.

Before you push, read every test your change adds and remove each one of these, and remove a test that cannot fail, is a tautology, or breaks on a refactor. One test per behavior that would fail if the behavior broke is the goal, not a count of tests.

Documentation, comments, formatting, and renames that existing tests cover need no new test. A dependency upgrade rests on the existing suite.

## Before you push

Simplicity pass. Read your whole diff and cut: fewer lines where the code stays clear, no abstraction with one user, no option nobody asked for, no duplicated logic, names and comments that say what the code really does, and no function too long to follow in one read.

Run every check the repository runs: find them in CI workflows, package scripts, the README, or CONTRIBUTING. Run the linter, formatter, and type checker, and treat each new warning as a failure. When the repository has none of these, say so under "Found, not fixed" and do not add one. Run the whole test suite, not only the tests near the change. Fix every failure your change causes. A failure that also happens on the base branch is not yours: leave it, and say so in the PR body.

## The PR body

Aim for about 200 words and rarely go over 400; check with `wc -w`. Leave out what the diff already shows, such as a walk through each file, signatures, and quoted code, and state each fact once.

- What changed, grouped by behavior, the existing modules the change extended, and the closing reference to the issue. Describe the branch as it stands, not the order you built it in, and keep this part accurate as the branch changes.
- "Scenarios tried": the real uses and failure cases you explored, one line each.
- Under verification, each red run: the test name and the one line of its failure message that shows the missing behavior.
- Under verification, each check you ran, with its command and a one-word result. A check you skipped or ran only in part is listed as skipped or partial. Never report a check you did not run.
- "Found, not fixed": defects outside the task that you saw, each with file:line.
