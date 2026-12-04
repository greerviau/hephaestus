import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ROLE_NAMES, type RoleName } from "./document.js";

/** `templates/roles/` in the repo; the same relative path works from `src/` and `dist/`. */
const ROLES = fileURLToPath(new URL("../../templates/roles/", import.meta.url));

/**
 * SHA-256 of every paragraph, without backticks and with its whitespace collapsed, that a role's
 * instructions held up to the build that stopped install copying them into config version 1. A
 * persona's copy of that text is left out of what a role gets. No build copies them now, so the list is fixed.
 */
const SHIPPED_PARAGRAPHS: readonly string[] = [
  "fb8678e399d3894fc3aeb90563f4b04bdd9401baeeb8f26df565c2ca7bf8356f",
  "d5b902be9920f65010cf0fe756a9a8a74d186c8597e6a2489513fb5c8abe8ef3",
  "ebfd5ecf32533b96908f2ffa22e2d3163f1a29d7b779553c1580e1820c0335a0",
  "3bf6a25705fdef732214b1ccae16df36a0c3d1eed7d62c737b2fb6cd927971b7",
  "a249e721d5b5a6847aca03801c3e0c90dca270a6703b0f0b62f6f30e9885fc2e",
  "26c263d9cfe218bd44d305007e3292bca0049eb45d8ffe900c07c3cd936e0675",
  "3f96c3570367c1b700d207c03a2f0e3eced4fc588f554bab4a28c466453cffa4",
  "841d5e66e32205ac253b6e88b5e50f9da722763a3de3651368a3624073a258d2",
  "4cb2f3fb6dde03f3de4b802809bbfe1fd30f6f82a44597d4510632fe0d397b9c",
  "8a1843f96749eda4724c1fbc6fcbc130ba4c3a911693fc41895062d9fed84310",
  "7ee1b6b857c7d59d50d3cc61cae4350897448fe1aeb282e5e244c6b25c2c7ea0",
  "6a57a9027d2dc43244cb0c5c03b341448b5cfb6b70d38e80131946e3b89dd67d",
];

/**
 * SHA-256 of every paragraph, and of every line outside a code block, normalized the same way,
 * of the coding thread instructions any build put in config version 1. The rules now ship in the messages that
 * start each thread (see {@link THREAD_RULES}), so copies left in a config are dropped.
 */
export const SHIPPED_THREAD_TEXT: readonly string[] = [
  "e3326392dd5faa54f6198264ce7602c2f9aaea838695fe4e0acdacdb4d527503",
  "e8be016644e0d4e7102a44de36772bb57b5f29be2cdb405f203e295f6519a791",
  "1142f7f01234918474f11f61b0d8289a345ac7f19f53f9e5ea4d3e3bdb00e9cf",
  "5f22a73d55bb1a7bbb2ac233bbb3462efaf67f584fec55bf7d7683c56afcb4f2",
  "86f1bdda4c077a78496c7cb58cfec86f6c87d3d5f67d3bd157ebfdf18acf17a6",
  "772a53f6c00e841edf0d50b2aa63a7321d8a2182eaafa340151e0c09363b3e60",
  "bea66a1f5d8b9a98f69dade40ccb1b03d6ea82563d71040acb2d7d343c64cb3f",
  "9da8facbbb6ada8610380a17f32f0354d3bbd7868e8cb653d2f73ebc352c7d41",
  "24d883a53ef350377fd7b2f3d853fccb5302e16d05d622221927a206d7d4e99c",
  "1f5d46b2449cec995577950d51a18c01e47224b53d106eb6298fbfade3bf2a8b",
];

/** What every implement and review thread is told first, in the message that starts it. */
export const THREAD_RULES =
  "You are working in a factory thread started by Hephaestus. Nobody watches this thread while it runs, so do not stop to ask questions: if you cannot finish, say what blocked you instead of guessing. Do only the task this message gives you, and follow the repository's own contribution rules, tests, and checks.";

/**
 * What an implement thread is told about evidence for a change a user can see, so an install
 * with empty owner instructions still asks for screenshots and not text or markup.
 */
export const FRONTEND_EVIDENCE = `# Evidence for frontend changes

When a change affects what a user sees in a UI (components, styles, layout, copy, pages), the pull request must include screenshots of the changed UI. Text descriptions, HTML dumps, and DOM or markup artifacts do not count as evidence: they do not show what the change looks like.

- Run the app, open the changed screen, and capture real screenshots (for example with a headless browser such as Playwright). Capture the changed state, and the state before the change when that makes the difference clear.
- Cover each distinct visual state the change touches, such as empty, error, and loading states, or a mobile width, when the change affects them.
- Attach the images to the pull request so they show in its description, and say in one line what each shows.
- If the app cannot be run or a screenshot cannot be captured, say so plainly in the pull request and give the reason. Do not substitute text or HTML for it.`;

/** What a review thread checks a PR's evidence against: the same rule {@link FRONTEND_EVIDENCE} gives the engineer. */
export const FRONTEND_EVIDENCE_CHECK = `When the diff changes what a user sees in a UI (components, styles, layout, copy, pages), check the PR description for screenshots of the changed UI that cover each visual state the change touches. Text descriptions, HTML dumps, and DOM or markup artifacts are not evidence for such a change. When the screenshots are missing, or only text, HTML, or DOM output stands in for them, ask for changes and ask for real screenshots. A PR that says plainly why the app could not be run or a screenshot could not be captured meets this rule: do not block on the missing screenshots then. Changes no user sees in a UI need no screenshots.`;

/**
 * What an implement thread is told about docs and comments, so an install with empty owner
 * instructions still keeps them current and free of change history.
 */
export const DOCS_RULES = `# Docs and comments

- Update every doc and comment the change makes stale: docstrings, nearby comments, the README, files under \`docs/\`, and examples. Rewrite the passage in place.
- Docs and comments describe the code as it is now, in present tense. Do not write how it used to work or what changed: that goes in the commit message and the PR body. A changelog, release notes, a decision record, or a migration guide may describe before and after.
- Do not reference issues or PRs in code comments or docs, by number or by link. Do not put links to outside sources in code comments.
- Write a code comment only for a fact the code cannot state, such as why it does something, in at most two lines and with no example. Do not write comments that say what the code does.
- Follow the repository's own documentation rules where they say more.`;

/** What a review thread checks docs and comments against: the rule {@link DOCS_RULES} gives the engineer. */
export const DOCS_CHECK = `Check the docs and comments the diff adds or makes stale. Ask for changes when the diff makes a doc or comment false and leaves it, when a doc or comment describes what changed or how the code used to work instead of how it works now, or when a code comment or doc references an issue or PR. A changelog, release notes, a decision record, or a migration guide may describe before and after. A comment that only says what the code does, or runs past two lines, does not block on its own: put it in advisory.`;

/** Who can ask for compatibility code: {@link DELETION_RULES} and {@link DELETION_CHECK} both name them. */
export const COMPAT_SOURCES = "the issue, the brief, or the repository's rules";

/**
 * What an implement thread is told about removing code, so it replaces old shapes instead of
 * keeping them beside the new ones, while callers outside the repo stay safe.
 */
export const DELETION_RULES = `# Deleting code

- Delete the code, tests, config, and docs the change makes dead or redundant, in the same PR. Do not comment code out or keep it in case it is needed again: git keeps it.
- When the change gives something a new shape, update its callers and remove the old shape. Add no compatibility shim, deprecated alias, re-export, or fallback for the old behavior unless ${COMPAT_SOURCES} ask for one.
- Keep an interface that other systems use, such as a public API, a CLI flag, a config key, or a stored or wire format, unless the issue asks to change it. When it does, list the breaking change under Deploy requirements.`;

/** What a review thread holds removed code to: the rule {@link DELETION_RULES} gives the engineer. */
export const DELETION_CHECK = `Never ask the engineer to keep old code, or to add a compatibility shim, alias, or fallback, that ${COMPAT_SOURCES} do not ask for. Code the change makes dead and leaves in, and compatibility code nobody asked for, are findings that do not block on their own: put them in advisory. A change to an interface other systems use, such as a public API, a CLI flag, a config key, or a stored or wire format, that the issue did not ask for is scope the issue did not ask for.`;

/**
 * The scope rule for consolidation that the implement and review messages and the shipped
 * test-first and review-pr skills all state word for word, so no one of them overrules another.
 */
export const OWNER_SCOPE =
  "Moving duplicated logic the change needs into the module that owns it, and updating that owner's callers, is part of the work, like a test harness the change needs.";

/**
 * The one cleanup outside the task's needs that is part of the work, stated word for word by the
 * implement and review messages and the shipped test-first and review-pr skills.
 */
export const TOUCHED_FILE_CLEANUP =
  'Deleting uncalled code, commented-out blocks, and "just in case" branches in each file the change touches is part of the work too: git history is the backup.';

/**
 * What an implement thread is told about existing code, so a change extends the module that owns
 * a concept instead of adding another copy of its logic.
 */
export const OWNER_RULES = `# Existing owners

- Before you add logic, search the repository for the module that already owns each concept the change touches, such as a key format, a query, a client, or a parser. Extend that owner instead of writing another copy beside it.
- ${OWNER_SCOPE} ${TOUCHED_FILE_CLEANUP} Other cleanup the change does not need goes in the PR body, not in the code.
- Name each owner you extended in the PR body.`;

/** What an implement thread is told about performance, for the code paths that run most often. */
export const PERFORMANCE_RULES = `# Performance

These rules hold for code that runs on a schedule and code that runs on every request:

- Make no query or outside call per row inside a loop: read the rows in one query or one batched call.
- Bound the work each scheduled pass does by the active work, such as open tasks, not by everything ever stored.
- Throttle polling of an outside system to the rate its state changes, instead of polling it on every pass or request.
- Add an index for each new query that looks rows up by a key.`;

/** What a review thread holds a PR's scope to: the rule {@link OWNER_RULES} gives the engineer. */
export const SCOPE_CHECK = `Ask for changes for a change the issue did not ask for and the change does not need. ${OWNER_SCOPE} ${TOUCHED_FILE_CLEANUP}`;

/**
 * The design defects a review blocks on, each with the evidence it needs. {@link DESIGN_CHECK}
 * and the shipped review-pr skill's verdict list both state them word for word.
 */
export const DESIGN_FINDINGS: readonly string[] = [
  "an explicit violation of a repository rule, with the rule quoted",
  "a second implementation of logic an existing module already owns, with the owner named by file:line",
  "a documented invariant the diff breaks, with the doc that states it quoted by file:line",
  "code that runs on a schedule or on every request whose queries or outside calls per pass grow with history instead of with active work, with the count or the query plan shown",
];

/** What a review thread holds a PR's design to: the repository's own rules, and the owner and performance rules the engineer gets. */
export const DESIGN_CHECK = `Read the repository's \`AGENTS.md\`, \`CONTRIBUTING.md\`, and \`CODING-STANDARDS.md\` when they exist, and hold the diff to them. Ask for changes for each of these, and give its evidence in the finding:

${DESIGN_FINDINGS.map((finding) => `- ${finding}.`).join("\n")}

A design finding without its evidence, and a preference about design or style, does not block: put it in advisory. When the change makes one module the only owner of a convention and the repository has a place for a check, such as a lint rule or a test, ask for a check that fails when a caller goes around that owner.`;

/**
 * What an implement thread does when its branch is already on origin before it opened a PR, as
 * after a retry. Its own PR's branch it may rewrite, as a rebase in a conflict round needs.
 */
export function branchRule(branch: string): string {
  return `Before this thread has opened a PR, if \`${branch}\` already exists on origin and a plain push is rejected, run \`gh pr list --head ${branch} --state all\`. Only if every PR from that branch is merged or closed, overwrite it with \`git push --force-with-lease=${branch}:<the SHA you fetched>\`, and say so in your final message. If any PR from it is still open, do not push: report \`blocked\` with the reason. Once this thread's PR is open, push its branch with \`--force-with-lease\` when a rebase needs it.`;
}

const OWNER_HEADING = "## The owner's instructions";
/** The longest run of lines inside a paragraph that is checked for a shipped copy. */
const MAX_RUN_LINES = 20;

function isShipped(text: string, shipped: readonly string[]): boolean {
  // Markdown code marks do not make a copy the owner's own text.
  const plain = text.replace(/`/g, "").replace(/\s+/g, " ").trim();
  const hash = createHash("sha256").update(plain).digest("hex");
  return shipped.includes(hash);
}

/** The instructions this build ships for a role, which the owner cannot edit. */
export function shippedInstructions(role: RoleName): string {
  return readFileSync(`${ROLES}${role}.md`, "utf8").trim();
}

/**
 * The owner's instructions for a role, without the copies of shipped instructions they hold,
 * and how many copies were left out: a paragraph that matches a shipped one, or a run of lines
 * inside a paragraph that does, for an owner who typed straight under a copy. Everything else stays exactly as typed.
 */
export function ownInstructions(
  persona: string,
  shipped: readonly string[] = SHIPPED_PARAGRAPHS,
): { text: string; dropped: number } {
  const lines = persona.replace(/\r\n/g, "\n").split("\n");
  const keep = lines.map(() => true);
  let dropped = 0;
  for (let start = 0; start < lines.length;) {
    if ((lines[start] ?? "").trim() === "") {
      start += 1;
      continue;
    }
    let end = start;
    while (end < lines.length && (lines[end] ?? "").trim() !== "") end += 1;
    if (isShipped(lines.slice(start, end).join("\n"), shipped)) {
      for (let line = start; line < end; line += 1) keep[line] = false;
      dropped += 1;
    } else {
      // Runs of lines, longest first, so a copied block that the owner typed under still goes.
      for (let line = start; line < end;) {
        let run = Math.min(end, line + MAX_RUN_LINES);
        while (run > line && !isShipped(lines.slice(line, run).join("\n"), shipped)) run -= 1;
        if (run === line) {
          line += 1;
          continue;
        }
        for (let index = line; index < run; index += 1) keep[index] = false;
        dropped += 1;
        line = run;
      }
    }
    start = end;
  }
  const kept = lines.filter((_, index) => keep[index]).join("\n");
  // Only gaps that removed text left behind are closed up.
  const text = dropped === 0 ? kept : kept.replace(/\n{3,}/g, "\n\n");
  return { text: text.replace(/^\s*\n/, "").trimEnd(), dropped };
}

/** What a role's Hermes profile gets: the shipped instructions, then the owner's. */
export function rolePrompt(role: RoleName, persona: string): string {
  const shipped = shippedInstructions(role);
  const own = ownInstructions(persona).text;
  return own === "" ? `${shipped}\n` : `${shipped}\n\n${OWNER_HEADING}\n\n${own}\n`;
}

/** Identifies the shipped instructions of every role, so a sync can tell when a build changed them. */
export function shippedDigest(): string {
  const hash = createHash("sha256");
  for (const role of ROLE_NAMES) hash.update(`${role}\n${shippedInstructions(role)}\n`);
  return hash.digest("hex");
}
