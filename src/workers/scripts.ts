import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThreadItem } from "../t3/adapter.js";

/** `templates/` in the repo; the same relative path works from `src/` and `dist/`. */
const TEMPLATES = fileURLToPath(new URL("../../templates/", import.meta.url));

/** A worker script, with each `# @<name>.py` line replaced by that Python file from the same folder. */
function script(name: string): string {
  return readFileSync(join(TEMPLATES, "worker", name), "utf8").replace(
    /^# @([\w-]+\.py)\n/gm,
    (_line, module: string) => readFileSync(join(TEMPLATES, "worker", module), "utf8"),
  );
}

const RUN_EXACTLY =
  "Do not change, inspect, or second-guess the script, and do not run anything else.";

/** The first message of a deploy thread: the fixed script inline, and the version to install. */
export function deployMessage(version: number, sha: string, repoUrl: string, tag: string): string {
  return `Hephaestus deploy thread. Save the script below exactly as \`deploy.sh\` in the current directory, then run \`bash deploy.sh ${String(version)} ${sha} ${repoUrl} ${tag}\` once. ${RUN_EXACTLY} Reply with the script's full output in one fenced block, and nothing else.

\`\`\`bash
${script("deploy.sh")}\`\`\``;
}

export function claudeSignInMessage(): string {
  return `Hephaestus sign-in thread for the factory's Claude provider instance on this machine. Do exactly these two steps and nothing else.

1. Call the \`request_secret\` tool with label "Claude token", reason "Run \`claude setup-token\` on any machine and paste the token it prints. It signs in Claude for the factory on this machine.", and delivery "file". Wait for the owner to submit it.
2. Save the script below exactly as \`set-claude-token.sh\` in the current directory and run \`bash set-claude-token.sh <path of the file that request_secret returned>\`. Do not print, read, or inspect the secret file yourself, and do not change the script.

Reply with the script's output in one fenced block, and nothing else.

\`\`\`bash
${script("set-claude-token.sh")}\`\`\``;
}

/** Waiting on the device login, in 5-second checks; the code itself expires after 15 minutes. */
const CODEX_WAIT_CHECKS = 115;

export function codexSignInMessage(): string {
  return `Hephaestus sign-in thread for the factory's Codex provider instance on this machine. Make exactly two shell calls, in this order, in this one turn, without changing the commands. The owner approves the code that the first call prints while the second call waits, so do not end your turn between them.

First shell call:

\`\`\`bash
export CODEX_HOME=$HOME/.hephaestus/codex
log=$HOME/.hephaestus/codex-login.log
setsid nohup codex login --device-auth > "$log" 2>&1 < /dev/null & disown
sleep 8
sed -e 's/\\x1b\\[[0-9;]*m//g' "$log" | grep -E 'https://|^ +[A-Z0-9]{4}-[A-Z0-9]{4,}'
\`\`\`

Second shell call, with a timeout of at least 600000 ms:

\`\`\`bash
for i in $(seq 1 ${String(CODEX_WAIT_CHECKS)}); do
  if CODEX_HOME=$HOME/.hephaestus/codex codex login status 2>&1 | grep -q 'Logged in'; then break; fi
  sleep 5
done
if CODEX_HOME=$HOME/.hephaestus/codex codex login status 2>&1 | grep -q 'Logged in'; then echo CODEX-SIGNED-IN; else echo CODEX-NOT-SIGNED-IN; fi
\`\`\`

Reply with the second call's output in one fenced block, nothing else.`;
}

/**
 * The first message of a usage read thread. The Claude model is the one a factory Claude thread
 * runs, for the one-token request that reports usage when the usage endpoint refuses the read.
 */
export function usageReadMessage(claudeModel: string): string {
  const model = claudeModel.replace(/\[.*\]$/, "").replace(/'/g, "'\\''");
  return `Hephaestus usage read thread. Save the script below exactly as \`read-usage.sh\` in the current directory, then run \`bash read-usage.sh '${model}'\` once. ${RUN_EXACTLY} Reply with the script's full output in one fenced block, and nothing else.

\`\`\`bash
${script("read-usage.sh")}\`\`\``;
}

export function cleanupMessage(): string {
  return `Hephaestus cleanup thread. The owner is uninstalling Hephaestus. Save the script below exactly as \`cleanup.sh\` in the current directory and run \`bash cleanup.sh\` once. It removes only what Hephaestus added to this machine. ${RUN_EXACTLY} Reply with its full output in one fenced block, and nothing else.

\`\`\`bash
${script("cleanup.sh")}\`\`\``;
}

/** A finished task's worktrees to remove from one project clone on a worker. */
export interface WorktreeCleanup {
  clone: string;
  /** The task's name in its branches, such as abcd1234-task-7. */
  ref: string;
  /** The head commit the task's PR last had, which counts as pushed even once GitHub drops the branch. */
  head: string | null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function worktreesMessage(cleanups: readonly WorktreeCleanup[]): string {
  const args = cleanups
    .flatMap(({ clone, ref, head }) => [clone, ref, head ?? "-"])
    .map(shellQuote)
    .join(" ");
  return `Hephaestus worktree cleanup thread. Save the script below exactly as \`remove-worktrees.sh\` in the current directory, then run \`bash remove-worktrees.sh ${args}\` once. ${RUN_EXACTLY} Reply with the script's full output in one fenced block, and nothing else.

\`\`\`bash
${script("remove-worktrees.sh")}\`\`\``;
}

export interface WorktreesResult {
  /** Whether the script reached its end. */
  done: boolean;
  removed: string[];
  /** The work that keeps each task's worktrees for good, by ref. */
  kept: Record<string, string>;
  /** The git failure that stopped each task's removal, by ref, for a later run to finish. */
  retry: Record<string, string>;
}

/** Reads what remove-worktrees.sh did for each task. */
export function parseWorktrees(text: string): WorktreesResult {
  const removed: string[] = [];
  const kept: Record<string, string> = {};
  const retry: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const gone = /^WORKTREE-REMOVED (\S+)\s*$/.exec(line);
    if (gone?.[1] !== undefined) removed.push(gone[1]);
    const stayed = /^WORKTREE-KEPT (\S+) (.+)$/.exec(line);
    if (stayed?.[1] !== undefined && stayed[2] !== undefined) kept[stayed[1]] = stayed[2].trim();
    const failed = /^WORKTREE-RETRY (\S+) (.+)$/.exec(line);
    if (failed?.[1] !== undefined && failed[2] !== undefined) retry[failed[1]] = failed[2].trim();
  }
  return { done: /^WORKTREES-DONE\s*$/m.test(text), removed, kept, retry };
}

export const TEST_REPLY = "FACTORY-READY";

export function testTurnMessage(): string {
  return `Hephaestus sign-in check. Reply with exactly ${TEST_REPLY} and nothing else. Do not run any tools.`;
}

/**
 * The provider's message when a thread ended on a usage or rate limit, such
 * as "You've hit your usage limit ... try again at 8:02 AM", else undefined.
 */
export function usageLimit(items: ThreadItem[]): string | undefined {
  const last = items.filter((item) => item.type === "error").at(-1);
  return limitText(last?.text ?? "");
}

/** The text, trimmed, when it reports a provider's usage or rate limit, else undefined. */
export function limitText(text: string): string | undefined {
  const trimmed = text.trim();
  // Claude Code says "You've hit your limit · resets 8pm" or "5-hour limit reached"; Codex says
  // "You've hit your usage limit".
  return /usage limit|rate limit|quota|too many requests|hit your (\w+ )?limit|limit reached|\blimit\b[^\n]{0,40}\bresets?\b/i.test(
    trimmed,
  )
    ? trimmed.slice(0, 300)
    : undefined;
}

/** The text of the thread's last assistant message. */
export function finalMessage(items: ThreadItem[]): string | undefined {
  return items.filter((item) => item.type === "assistant_message").at(-1)?.text;
}

export interface DeployResult {
  version: number;
  head: string;
  home: string;
  instances: string;
}

/** Reads the `DEPLOYED ...` line that deploy.sh prints last, or the reason it gave for failing. */
export function parseDeploy(text: string): DeployResult | { failure: string } {
  const failed = /DEPLOY-FAILED (.+)/.exec(text);
  if (failed?.[1] !== undefined) return { failure: failed[1].trim() };
  const match = /DEPLOYED version=(\d+) head=([0-9a-f]{40}) home=(\S+) instances=(\S+)/.exec(text);
  if (match === null) return { failure: "the deploy thread did not report a result" };
  return {
    version: Number(match[1]),
    head: match[2] ?? "",
    home: match[3] ?? "",
    instances: match[4] ?? "",
  };
}

export interface DeviceCode {
  url: string;
  code: string;
}

/** The device-login link and code from the Codex sign-in thread's first shell call. */
export function parseDeviceCode(items: ThreadItem[]): DeviceCode | undefined {
  for (const item of items) {
    if (item.type !== "command_execution") continue;
    const url = /https:\/\/auth\.openai\.com\/\S+/.exec(item.text)?.[0];
    const code = /^\s+([A-Z0-9]{4}-[A-Z0-9]{4,})\s*$/m.exec(item.text)?.[1];
    if (url !== undefined && code !== undefined) return { url, code };
  }
  return undefined;
}
