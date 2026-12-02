import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ROLE_NAMES, type RoleName } from "./document.js";

/** `templates/roles/` in the repo; the same relative path works from `src/` and `dist/`. */
const ROLES = fileURLToPath(new URL("../../templates/roles/", import.meta.url));

/**
 * SHA-256 of every paragraph, without backticks and with its whitespace collapsed, that any build shipped in a role's
 * instructions. Install once copied the shipped text into config version 1, so a config can
 * still hold a copy of an older build's paragraphs; those are left out of what a role gets.
 * Add the hashes of a changed paragraph here, and keep the old ones.
 */
export const SHIPPED_PARAGRAPHS: readonly string[] = [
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
  "9b7205975789fe05a542f7a3469ae96a9a66eda168a1a799f0b0e7b899b7ad4d",
  "4f9c55cf4aa7cd79620576941620805c1b5d6c28ac9fd4682368fe12c8159c4f",
  "534cb7336af9633a594752921692c0f3c43b4d756b8e1754782184ce8198d3fa",
  "2dedcdf60f4ce0786b9e504456d970e6f104af82e9401241ff6194cd58f2b2c5",
  "59d1461ee57d8c89ae61e85f929a3f7af31d91e3b8a4b33d298b5f8e51dc4d1e",
  "059c03cae45d6b36326c7147fdef0aeaf07367fafddba98b67f0292ba43ef884",
  "baa86733a1f8e744521a78b57e2408b4094668dac57c0a9085e482d257a12580",
  "02d475ce50278e36fe5f18d60f8e97c40a7bda5b4a0087c4af013eabdb5a57de",
  "7a25d0c84daffddf09dfffd86b5caa1b35b06bae56135e96bfcfae2c3802088e",
  "0de9a75c129683d7f28d3b51b0b15915c90e9ec58208cee448e43da9dea30fa0",
  "b2f1c7193fc1b2c522a65241c77fcba32ea4052baf4eaf07ec6718ea812c13ef",
  "e9f28d3c3c76a27844ba303032b02cd7064a56b7b1769a918f80653aa1b545e0",
  "19241a6bb4a2bf66bda5fb37371db7c785f1046589cd983424a4338459283471",
  "5251c851ad9e35eb688d7d4aacd1d9f43b82ddd22716027df871a2a757d12d37",
  "f52ccd5f7a05ec90332641a48a1f084290120e08503a3d654785abf8fa22bb6c",
  "53c1231a6b515bc258ba3959d4a13ebef2075d72e517809aa8c876a4411ce2df",
  "e92c1dd30166b7bd4c67f0f9208956ca9596fac3c97a5ad93afcc8175e4c5b56",
  "b5ca5d972150053ada4561f14bef678c025ff6103c0514fedd9b1de2e48e0472",
  "cd2f03d4d291365f70ad7b9023f4930bef0ed8d07b6b01b9cb7277e46ac3afa7",
  "e0b4fceafa83474c5535059c9a33ee749aa60a4c7a01e49d47771af5af950491",
  "5b2aaa032866f2b8e9938df5ecfabd007a492cf1181ce46197b3d9f120ffc4ae",
  "c5a6ff372d8608f5be15e1232f59f9b6640641a1d1ae2af256ae5ec27c8f705f",
  "3fccfcfc5567840b8f55477ca9c0edb454216c50b9264cbad60d6042294c1c57",
  "e24ae17eac421bc0cc55734e128f41871b649fbcd1fa25eb2454dc9102206990",
  "cb468468a6f0c73cb6d6e77ac8a6093a198fc57362a3e8f99aac0a8535ac0416",
  "b7b8ab959c70c5823c87d291052bd33ef5df99c811e4f59199c2e25831b005d5",
  "b884477996e192f84176882447dd5aef2f6cba5846c9f3864d3a1728164e7535",
  "3709c6bb9654630444dd234e92806bb232eeb6fee357c9d3c15afad44291a9c8",
  "583ba6fac57dd515d6f14724deb41b2d9fb1e390ff0029cace0f76eefff07731",
  "3d6ae57e34c8ed10cd6ff9d844f9b67c2fd10adf15ae61b6a234d079f4d027dd",
  "e97bd78ba49e22dca3f7f791efcb061881d4186548b96f459421ce84884060f9",
  "9278bd4b5153a26ab0f7f99334d6707d31065e83cc08be71d2328f6b7deca179",
  "1807edc77247d1ae186c3b846984e62680d4cd1c23c3888ed813dc8366031da4",
  "b74fc275d82a55a7a2e1874b44f321b3f1cc2c6d0b822760b3850cebe6087c54",
  "7b28f4ff1fadf7fc13d3905cb358a12481fa5e5d874bd4172bbba95c7acd49cb",
  "0517ef6dc5c7cdad06a278bfebfc08d943740f477be69d65f40102eef01f9004",
  "15aa8624dc019e93da928bb2e63448ba49c0de773edb6440bb528098e2a7996b",
  "fda7450ad4b9f4e974186ed06c7346d6aa624f56cea9b94c8e820ec249ac08b1",
  "5a698b580d1c53c96a45fa28f8c69b360c9c95638fbdf3430797543353afb8a6",
  "9e347ffe97ec79cfdfd30f2307a54f1ed04408d1be7d4275b07ec62fcd96a64b",
  "3ae7bffe49d61d1a295d994312f40b723094a28c3c9f172c1bd137b8e804a5d5",
  "0c389c120e1674d1e112f9d3dbd3b37f205437aab583912796dbefc5ab9ab77f",
  "da76e5d0917e03350ef0036e7d3b9e3796ce2c5736d7a9472ef37cb0b1d07db6",
  "00d8097276be93cc0e357f3d4302d213fff804c374200fe359e4bdfec2e5ac3f",
  "c95851d08c248ec0d43f064d79c94346879b098b20c79fc7c2266a5d847efdde",
  "3ca8ef5219ea0af7161f15300475fc10887e2bc02ae4f385d8b81d7014afd226",
  "54412a315a90763ab42eed65c0cd4fde09d564a2b4ab2d942ec6e4b81d350aa4",
  "8b4496e978e8bff26591179ace4db999253b9dac05847b4e4af625dd3f3dd938",
  "f52d9f0639d987a92f067cc340fbe8142c4272650e34275c61d98160308762c6",
  "1841483162f5774a8372e7d2f704bb0fb6520e6281cf4666db591ca203f07b30",
  "b8defdc8cb14c764e4f2506f57345858da4a5bc75c0c9b7953df219bae5c80e6",
  "f7dd25b38e7ae9bd601722f6b84fb4e9fbd114e849ca6c02cf8a8f5a7cbf46ae",
  "01b175f7fdf88dc62e41a9755c27caaa2eb9a556511db4d59e5cbefe6440950f",
  "b96f15abf7f0949933559bb3814d4604e75621918e4b5e970bdcfdbd642ae8f0",
  "853077ab6597bd1b35045b8a88fc941f9d4bfd9b66e2dfba055831d63c05125a",
  "55f4d66a84ebdb27d9734834e6f3dca3e2d8aeb8fd33b06ba1c61081127cb6e3",
  "318df4d6ad33024d72a72cb86496de9ce5ea8945c81489d1302c63c861937800",
  "05793c9398daa99c1027f0b1abd71789883ca789fef2b46f58ed44eced149c0a",
  "d9dbc498cf277699872a25e2b180cb55c7ae4354713ae403c71635a49aa50e50",
  "51629d2433ff622e12159930c5617993d7af52c34f6f3fc24ecfbdec98019980",
  "2341e1ae18c1d561e6aa7eeaadc432b65440296a369fba0ad6bce11f2c92b3f1",
  "19cd733edc6e11d8f74f62c805e5792991d6c5747811d179126fab638966aa60",
  "baaab92525e34720c8d2fc7c454eee85aa47da5cb17932420414671309ac6ee1",
  "9fa142f3e29a34fb13a71e54f4060e3689a3bde3c3a88352a59c847688a87945",
  "cbfa9293f1595f277dc752dcea19bc9b3bf539d0d17ea235f9f8ca9507222abd",
  "309340c693900d8e423e71e43bc673d6bc10e471bf5dd51342a74ab66ded9a23",
  "16a63fd94495fa4427658e1cf24ea379816fa37843cdd6f5380100776c9fd06d",
  "906d21b5028a9e8e470a760cbf635bfca94beebd64bd8e0917ed4452dbf8594f",
  "64de4aa582655e78fbfc5dea440377f6d2016506386eca5ac83b2c5653d594c4",
  "4810491da7ee260b6d5736fcb2ef9badcb95872c8355eea4fb2293834d675201",
  "0088da6c3cba4596deedc474834eb26489db477a7bb0e9129c5c9cac7f6237b5",
  "48cf7f84330914bc535059b3321aa96efec830f201010317a7e97c12a0878eba",
  "78805c28b1c9711a09d7dbd215d1947519e809a9cc64ee430feb48010ddb3b05",
  "2a917bd86028fae8e6abd6ce02adb8c2cd9e41532f24d0f9783585c3aa8c9938",
  "bc3618ffce2dfb3e2c6f114872148fb738b0c940423d1163c59fd131460ed640",
  "7d4922362ef078334e89f0b70fe7b36b86687f0865b1342dece8371a72b2eabb",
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
export const DOCS_CHECK = `Check the docs and comments the diff adds or makes stale. Ask for changes when the diff makes a doc or comment false and leaves it, when a doc or comment describes what changed or how the code used to work instead of how it works now, or when a code comment or doc references an issue or PR. A changelog, release notes, a decision record, or a migration guide may describe before and after. A comment that only says what the code does, or runs past two lines, does not block on its own: list it after the other findings.`;

/**
 * What an implement thread is told about removing code, so it replaces old shapes instead of
 * keeping them beside the new ones, while callers outside the repo stay safe.
 */
export const DELETION_RULES = `# Deleting code

- Delete the code, tests, config, and docs the change makes dead or redundant, in the same PR. Do not comment code out or keep it in case it is needed again: git keeps it.
- When the change gives something a new shape, update its callers and remove the old shape. Add no compatibility shim, deprecated alias, re-export, or fallback for the old behavior unless the issue, the brief, or the repository's rules ask for one.
- Keep an interface that other systems use, such as a public API, a CLI flag, a config key, or a stored or wire format, unless the issue asks to change it. When it does, list the breaking change under Deploy requirements.`;

/** What a review thread holds removed code to: the rule {@link DELETION_RULES} gives the engineer. */
export const DELETION_CHECK = `Never ask the engineer to keep old code, or to add a compatibility shim, alias, or fallback, that the issue or the repository's rules do not ask for. Code the change makes dead and leaves in, and compatibility code nobody asked for, are findings: list them after the blocking findings, since they do not block on their own. A change to an interface other systems use, such as a public API, a CLI flag, a config key, or a stored or wire format, that the issue did not ask for is scope the issue did not ask for.`;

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
