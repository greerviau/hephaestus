---
name: update-docs
description: Use in a factory implement thread before you push a change that touches code with docs or comments, and whenever you write a doc, docstring, or comment.
---

# update-docs

Docs and comments describe the code as it is now. A reader who has never seen the old code or the PR must find them true and complete. The history of a change goes in the commit message and the PR body, not in the docs.

## Procedure

1. List what the change touched: functions, modules, commands, settings, and behaviors. Read every changed hunk of `git diff "$(git merge-base origin/<base> HEAD)"` for the comments it adds or edits. As a shortcut, pipe that diff to `grep -E -C2 '^\+.*(#|//|/\*|--|<!--)'`, but it misses a changed line inside an existing comment block, which has no comment marker.
2. Find the docs that cover that surface: docstrings on changed functions, comments around the changed lines, the README, the nearest directory README, files under `docs/`, examples, and help text the code prints. Search the docs for the names the change renamed or removed.
3. Check each one against the code. Rewrite a stale passage in place so it describes the code as it is now. For a claim about a limit, a timeout, a retry, a default, or a failure mode, read the code that enforces it.
4. Update a diagram that shows a structure or flow the change alters.
5. In the PR body, say in one line which docs you checked and which you updated.

Skip changes with no docs surface, such as a change to tests or formatting only.

## Rules

- Write in present tense, about what is. Do not write "now", "previously", "no longer", "changed from", or "new" about the code. A changelog, release notes, a decision record, or a migration guide may describe before and after.
- Do not reference issues or PRs in docs or comments, by number or by link. Do not put links to outside sources in code comments.
- A code comment carries a fact the code cannot state, such as why it does something or what it must not do, in at most two lines and with no example. Delete a comment that says what the next line does.
- A docstring states what the thing does in a one-line summary. Leave out parameters the signature and types already state.
- Do not add a file tree of the repository to docs.
- Follow the repository's own documentation rules, such as `CONTRIBUTING.md` or `CODING-STANDARDS.md`, where they say more.

## Plain language

- Use the short common word: use, start, show, get, help, before, after.
- Use no marketing words, such as seamless, robust, powerful, or effortless.
- Use active voice and name who acts.
- Use one term for one thing, and repeat it instead of varying it. Use the glossary's term when the repository has one.
- Give each "this", "it", and "that" one clear referent.
- Name the mechanism instead of a figure of speech.
- End a sentence on its claim, with no trailing "-ing" clause that comments on it.

Apply these rules to the text the change writes or rewrites. Leave docs the change does not touch as they are, and list their problems in the PR body under "Found, not fixed".
