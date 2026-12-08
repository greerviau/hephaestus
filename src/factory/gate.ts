import type { PolicySettings } from "../config/policy.js";
import type { CheckState } from "./github.js";

interface ImplementResult {
  status: "done" | "blocked";
  pr?: number;
  headSha?: string;
  reason?: string;
}

export interface ReviewResult {
  verdict: "approve" | "changes";
  headSha: string;
  /** The findings that block, which the engineer must fix. */
  findings: string;
  /** Findings that do not block, given with either verdict. */
  advisory: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** The JSON in the last ```hephaestus-result block of a message, or undefined. */
function lastBlock(text: string): Record<string, unknown> | undefined {
  const blocks = [...text.matchAll(/```hephaestus-result\s*\n([\s\S]*?)```/g)];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return undefined;
  try {
    const value = JSON.parse(body) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** An implement thread's result. A malformed block counts as no result. */
export function parseImplementResult(text: string): ImplementResult | undefined {
  const block = lastBlock(text);
  if (block === undefined) return undefined;
  if (block.status === "blocked") {
    return {
      status: "blocked",
      reason: typeof block.reason === "string" ? block.reason : "no reason given",
    };
  }
  if (block.status !== "done") return undefined;
  if (!Number.isInteger(block.pr) || (block.pr as number) <= 0) return undefined;
  if (typeof block.headSha !== "string" || !SHA.test(block.headSha)) return undefined;
  return { status: "done", pr: block.pr as number, headSha: block.headSha };
}

/** A review thread's verdict. A malformed block counts as no result. */
export function parseReviewResult(text: string): ReviewResult | undefined {
  const block = lastBlock(text);
  if (block === undefined) return undefined;
  if (block.verdict !== "approve" && block.verdict !== "changes") return undefined;
  if (typeof block.headSha !== "string" || !SHA.test(block.headSha)) return undefined;
  const field = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  return {
    verdict: block.verdict,
    headSha: block.headSha,
    findings: field(block.findings),
    advisory: field(block.advisory),
  };
}

/**
 * Whether `path` matches a glob: `**` matches any run of path segments, `*`
 * anything within one segment, and `?` one character. A pattern without a
 * slash also matches the file name anywhere.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] ?? "";
    if (char === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const expression = new RegExp(`^${source}$`);
  if (expression.test(path)) return true;
  return !pattern.includes("/") && expression.test(path.split("/").at(-1) ?? "");
}

type DeployRequirements =
  | { kind: "none" }
  | { kind: "items"; items: string[] }
  | { kind: "missing" }
  | { kind: "unparseable"; why: string };

const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const FENCE = /^ {0,3}(?:```|~~~)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

interface SectionPatterns {
  /** A heading that opens the section, such as `## Deploy requirements`. */
  heading: RegExp;
  /** A label that opens it, with the content after it or on the lines below: `**Deploy requirements:** none`. */
  label: RegExp;
  /** A plain label, which needs its colon. */
  plain: RegExp;
}

function sectionPatterns(name: string): SectionPatterns {
  const words = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return {
    heading: new RegExp(
      `^ {0,3}#{1,6}[ \\t]+(?:\\*\\*|__)?${words}:?(?:\\*\\*|__)?:?[ \\t]*#*[ \\t]*$`,
      "i",
    ),
    label: new RegExp(
      `^ {0,3}(?:(?:\\*\\*|__)${words}:?(?:\\*\\*|__)|${words})[ \\t]*:?[ \\t]*(.*)$`,
      "i",
    ),
    plain: new RegExp(`^ {0,3}${words}[ \\t]*:`, "i"),
  };
}

/**
 * The text after the line that opens the section, or undefined when the line
 * does not open it. A plain label needs its colon, so a sentence that starts
 * with the words does not open the section.
 */
function sectionStart(line: string, patterns: SectionPatterns): string | undefined {
  if (patterns.heading.test(line)) return "";
  const label = patterns.label.exec(line);
  if (label === null) return undefined;
  const marked = /^ {0,3}(?:\*\*|__)/.test(line) || patterns.plain.test(line);
  return marked ? (label[1] ?? "").trim() : undefined;
}

/**
 * The lines of each section of a PR body with this name, blank lines kept. A
 * section may sit anywhere in the body, outside code blocks, and runs to the next heading.
 */
function bodySections(body: string, name: string): string[][] {
  const patterns = sectionPatterns(name);
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const sections: string[][] = [];
  let current: string[] | undefined;
  let fenced = false;
  for (const line of lines) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      current?.push(line);
      continue;
    }
    if (!fenced) {
      const rest = sectionStart(line, patterns);
      if (rest !== undefined) {
        current = rest === "" ? [] : [rest];
        sections.push(current);
        continue;
      }
      if (HEADING.test(line)) {
        current = undefined;
        continue;
      }
    }
    current?.push(line);
  }
  return sections;
}

function filled(content: string[]): string[] {
  return content.filter((line) => line.trim() !== "");
}

/**
 * A section's list items; a line that is not an item continues the one before it,
 * and the list ends at a paragraph that is not indented under it, such as a footer.
 * Undefined when a line before the first item is not one.
 */
function sectionItems(content: string[]): string[] | undefined {
  const items: string[] = [];
  let afterBlank = false;
  for (const line of content) {
    if (line.trim() === "") {
      afterBlank = true;
      continue;
    }
    const item = RULE.test(line) ? null : LIST_ITEM.exec(line);
    if (item !== null) items.push((item[1] ?? "").trim());
    else if (items.length === 0) return undefined;
    else if (RULE.test(line) || (afterBlank && !/^\s/.test(line))) break;
    else items[items.length - 1] = `${items.at(-1) ?? ""} ${line.trim()}`;
    afterBlank = false;
  }
  return items;
}

/**
 * True when the section opens with a paragraph that is only `none` and no list
 * follows it, so a footer under the section does not hide the answer.
 */
function opensWithNone(content: string[]): boolean {
  const start = content.findIndex((line) => line.trim() !== "");
  const next = content[start + 1];
  return (
    start >= 0 &&
    saysNone(content[start] ?? "") &&
    (next === undefined || next.trim() === "" || RULE.test(next)) &&
    !content.slice(start + 1).some((line) => !RULE.test(line) && LIST_ITEM.test(line))
  );
}

/** True for `none` as a PR body may write it: `None.`, `` `none` ``, `**none**`. */
function saysNone(text: string): boolean {
  return /^[`*_\s]*none[`*_\s]*\.?[`*_\s]*$/i.test(text);
}

/** The "Deploy requirements" section of a PR body: `none`, or a list of what the change needs outside the code. */
export function parseDeployRequirements(body: string): DeployRequirements {
  const sections = bodySections(body, "deploy requirements");
  if (sections.length === 0) return { kind: "missing" };
  if (sections.length > 1) return { kind: "unparseable", why: "the body has more than one" };
  const content = sections[0] ?? [];
  if (filled(content).length === 0) return { kind: "unparseable", why: "it is empty" };
  if (opensWithNone(content)) return { kind: "none" };
  const items = sectionItems(content);
  if (items === undefined) return { kind: "unparseable", why: "it is neither none nor a list" };
  const declared = items.filter((item) => item !== "" && !saysNone(item));
  return declared.length === 0 ? { kind: "none" } : { kind: "items", items: declared };
}

/**
 * The items of a PR body's "Found, not fixed" sections: defects the engineer saw
 * and left. Text that is not a list counts as one item.
 */
export function parseFoundNotFixed(body: string): string[] {
  return bodySections(body, "found, not fixed").flatMap((content) => {
    const items = sectionItems(content) ?? [
      filled(content)
        .map((line) => line.trim())
        .join(" "),
    ];
    return items.filter((item) => item !== "" && !saysNone(item));
  });
}

export interface GateInput {
  policy: PolicySettings;
  checks: CheckState;
  failedChecks: string[];
  files: string[];
  /** Every check on the head, as `check:<name>` or `status:<context>`. */
  checkIds?: string[];
  /** False when the file list is incomplete; the escalation paths then cannot be checked. */
  filesComplete?: boolean;
  /** A review thread approved this exact head commit. */
  approvedAtHead: boolean;
  /** The owner approved this exact head commit on the dashboard. */
  ownerApprovedAtHead: boolean;
  /** The PR's body, whose Deploy requirements section the policy may check; undefined skips it. */
  body?: string;
  /** The owner holds the task for their merge approval, as the strict preset holds every task. */
  holdMerge?: boolean;
}

type GateDecision =
  | { action: "merge" }
  | { action: "wait"; reason: string }
  | { action: "escalate"; to: "lead" | "owner"; reason: string };

/**
 * How each reason the gate gives for an escalation that follows the checks
 * starts. The gate reaches these only once the head commit's checks passed,
 * or none ran in a project whose policy allows that, so a page can tell from
 * a stored reason that the checks no longer hold the merge back.
 */
export const PAST_CHECKS = {
  noReview: "no approving review for the head commit",
  filesIncomplete: "the PR changes more files than GitHub lists",
  deployRequirements: "the PR declares deploy requirements",
  deployMissing: "the PR body has no Deploy requirements section",
  deployUnparseable: "the PR's Deploy requirements section cannot be read",
  escalationPath: "the PR touches an escalation path",
  held: "the task is held for the owner's merge approval, whatever the project's policy",
  ownerApproves: "the policy has the owner approve every merge",
  noAutoMerge: "the policy does not allow auto-merge",
} as const;

/** The gate's wait while the head commit's checks are still running. */
export const CHECKS_RUNNING = "checks are running";

/** Decides, in code, whether Hephaestus may merge a PR now. */
export function decideMerge(input: GateInput): GateDecision {
  const { policy } = input;
  if (input.checks === "pending") return { action: "wait", reason: CHECKS_RUNNING };
  if (input.checks === "none" && !policy.allowNoChecks) {
    return { action: "wait", reason: "no checks have run on the head commit yet" };
  }
  const ids = input.checkIds ?? [];
  // A bare name means a check run; `status:<context>` names a commit status.
  const absent = policy.requiredChecks.filter(
    (name) => !ids.includes(name.includes(":") ? name : `check:${name}`),
  );
  if (input.checks !== "failure" && absent.length > 0) {
    return { action: "wait", reason: `required checks have not run: ${absent.join(", ")}` };
  }
  if (input.checks === "failure") {
    return {
      action: "escalate",
      to: "lead",
      reason: `checks failed on the head commit: ${input.failedChecks.join(", ") || "unknown"}`,
    };
  }
  if (policy.requireReview && !input.approvedAtHead) {
    return {
      action: "escalate",
      to: "lead",
      reason: PAST_CHECKS.noReview,
    };
  }
  if (input.ownerApprovedAtHead) return { action: "merge" };
  if (policy.escalateDeployRequirements && input.body !== undefined) {
    const declared = parseDeployRequirements(input.body);
    const reason =
      declared.kind === "missing"
        ? PAST_CHECKS.deployMissing
        : declared.kind === "unparseable"
          ? `${PAST_CHECKS.deployUnparseable}: ${declared.why}`
          : declared.kind === "items"
            ? `${PAST_CHECKS.deployRequirements}: ${declared.items.join("; ")}`
            : undefined;
    if (reason !== undefined) return { action: "escalate", to: "owner", reason };
  }
  if (input.filesComplete === false) {
    return {
      action: "escalate",
      to: "owner",
      reason: `${PAST_CHECKS.filesIncomplete}, so its escalation paths cannot be checked`,
    };
  }
  const touched = input.files.filter((file) =>
    policy.escalationPaths.some((pattern) => matchesGlob(pattern, file)),
  );
  if (touched.length > 0) {
    return {
      action: "escalate",
      to: "owner",
      reason: `${PAST_CHECKS.escalationPath}: ${touched.join(", ")}`,
    };
  }
  // Before the policy's own hold, so the owner learns the task waits because they held it.
  if (input.holdMerge === true)
    return { action: "escalate", to: "owner", reason: PAST_CHECKS.held };
  if (policy.ownerApprovesEveryMerge) {
    return {
      action: "escalate",
      to: "owner",
      reason: PAST_CHECKS.ownerApproves,
    };
  }
  if (!policy.autoMerge) {
    return { action: "escalate", to: "owner", reason: PAST_CHECKS.noAutoMerge };
  }
  return { action: "merge" };
}
