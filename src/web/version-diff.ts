import { diffValues, type Change } from "../config/diff.js";
import type { ConfigVersion } from "../config/store.js";
import { edits, type Op } from "../config/text-diff.js";
import { empty, escapeHtml, section } from "./html.js";

function count(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? "" : "s"}`;
}

/** A value as the lines a diff shows: text by its own lines, anything else as JSON. */
function lines(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return JSON.stringify(value, null, 2).split("\n");
  if (value === "") return [];
  const all = value.replace(/\r\n?/g, "\n").split("\n");
  // A final newline ends the last line; it does not start an empty one.
  if (all.at(-1) === "") all.pop();
  return all;
}

function isFolder(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The changes split down to their text leaves. A whole skill added or removed
 * arrives as one change holding an object of files; shown as JSON its text
 * would be one escaped line, so each file gets its own diff instead.
 */
export function diffBlocks(changes: readonly Change[]): Change[] {
  return changes.flatMap((change): Change[] => {
    const { before, after } = change;
    const folders =
      (isFolder(before) || before === undefined) &&
      (isFolder(after) || after === undefined) &&
      (isFolder(before) || isFolder(after));
    if (!folders) return [change];
    const leaves = diffValues(before ?? {}, after ?? {}, change.path);
    return leaves.length === 0 ? [change] : diffBlocks(leaves);
  });
}

/** Unchanged runs between two changes up to this long are shown; longer ones are counted. */
const SHOWN_RUN = 5;

/**
 * A config version's changes, one diff per changed text or value. Each text
 * is compared line by line, so only the lines that differ are marked. Lines
 * that open or close both sides unchanged are counted instead of shown, so a
 * one-line edit to a long instruction text reads as one line.
 */
export function changeDiffs(changes: readonly Change[]): string {
  if (changes.length === 0) return empty("No changes.");
  return diffBlocks(changes)
    .map((change) => {
      const path = escapeHtml(change.path.join("."));
      const ops = edits(lines(change.before), lines(change.after));
      const runs: Op[][] = [];
      for (const op of ops) {
        const last = runs.at(-1);
        if (last?.[0] !== undefined && (last[0].kind === " ") === (op.kind === " ")) last.push(op);
        else runs.push([op]);
      }
      const body = runs
        .map((run, index) => {
          if (run[0]?.kind === " ") {
            const edge = index === 0 || index === runs.length - 1;
            if (edge || run.length > SHOWN_RUN) {
              return `<div class="ln ctx">  ${count(run.length, "unchanged line")}</div>`;
            }
            return run.map((op) => `<div class="ln">  ${escapeHtml(op.text)}</div>`).join("");
          }
          // Removed lines before added ones, as a reader compares old to new.
          const ordered = [
            ...run.filter((op) => op.kind === "-"),
            ...run.filter((op) => op.kind === "+"),
          ];
          return ordered
            .map(
              (op) =>
                `<div class="ln ${op.kind === "-" ? "del" : "add"}">${op.kind} ${escapeHtml(op.text)}</div>`,
            )
            .join("");
        })
        .join("");
      return `<div class="diff"><div class="path">${path}</div>${body === "" ? '<div class="ln ctx">  Empty file.</div>' : body}</div>`;
    })
    .join("");
}

/**
 * What a version does, under its title, unless its message says no more than
 * the title. A rejected version never ran, so its section says what it did.
 */
export function description(version: ConfigVersion): string {
  const message = version.message.trim();
  if (message === "" || message === version.title) return "";
  return section({
    title: version.state === "rejected" ? "What it did" : "What it does",
    body: `<p class="desc">${escapeHtml(message)}</p>`,
  });
}
