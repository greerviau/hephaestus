import { escapeHtml } from "./html.js";

/*
 * Renders the Markdown an issue author writes as HTML for the dashboard. Every
 * character of the source reaches the page through escapeHtml, so raw HTML in
 * the text shows as text and never becomes markup, and a link keeps only an
 * http, https, or mailto address.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s<>"'`]+$/i;
const BARE_URL = /^https?:\/\/[^\s<>"'`]*[^\s<>"'`.,:;!?)\]*_~]/i;
const PUNCTUATION = /[!-/:-@[-`{-~]/;
// Bounds on nesting and on how far a span looks for its end keep a hostile body from costing quadratic time or the stack.
const MAX_DEPTH = 12;
const SPAN_REACH = 1000;

/** The HTML for `text`, written in Markdown as GitHub issues use it. */
export function markdownHtml(text: string): string {
  return blocks(text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), false, 0);
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isBlank = (line: string): boolean => line.trim() === "";

/** Whether `line` starts a block that ends the paragraph before it. */
function interrupts(line: string): boolean {
  if (FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const item = ITEM.exec(line);
  // A numbered line like "2021. A year" inside a paragraph is text, so only a list from 1 interrupts.
  return item?.[3] !== undefined && (!/\d/.test(item[2] ?? "") || /^1[.)]$/.test(item[2] ?? ""));
}

/** The HTML for `lines`; a tight list item's paragraphs drop their `<p>`. */
function blocks(lines: readonly string[], tight: boolean, depth: number): string {
  if (depth > MAX_DEPTH) return `<p>${escapeHtml(lines.join("\n").trim())}</p>`;
  const out: string[] = [];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at] ?? "";
    if (isBlank(line)) {
      at++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const close = new RegExp(
        `^ {0,3}${marker[0] === "`" ? "`" : "~"}{${String(marker.length)},}[ \\t]*$`,
      );
      const code: string[] = [];
      at++;
      while (at < lines.length && !close.test(lines[at] ?? "")) code.push(lines[at++] ?? "");
      at++;
      out.push(`<pre class="block"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      // The page's own title and section headings take levels 1 to 3.
      const level = Math.min((heading[1] ?? "#").length + 3, 6);
      out.push(`<h${String(level)}>${inline(heading[2] ?? "")}</h${String(level)}>`);
      at++;
      continue;
    }
    if (RULE.test(line)) {
      out.push("<hr>");
      at++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (at < lines.length && !isBlank(lines[at] ?? "")) {
        const current = lines[at] ?? "";
        quoted.push(QUOTE.exec(current)?.[1] ?? current);
        at++;
      }
      out.push(`<blockquote>${blocks(quoted, false, depth + 1)}</blockquote>`);
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      at = list(lines, at, out, depth);
      continue;
    }
    const paragraph = [line.trim()];
    at++;
    while (at < lines.length && !isBlank(lines[at] ?? "") && !interrupts(lines[at] ?? "")) {
      paragraph.push((lines[at] ?? "").trim());
      at++;
    }
    // GitHub keeps each line break an issue author types.
    const html = paragraph.map(inline).join("<br>");
    out.push(tight ? html : `<p>${html}</p>`);
  }
  return out.join("");
}

/** Renders the list that starts at `start` into `out` and returns the index of the line after it. */
function list(lines: readonly string[], start: number, out: string[], depth: number): number {
  const first = ITEM.exec(lines[start] ?? "");
  const base = first?.[1]?.length ?? 0;
  const ordered = /\d/.test(first?.[2] ?? "");
  const items: string[][] = [];
  let loose = false;
  let at = start;
  while (at < lines.length) {
    const item = ITEM.exec(lines[at] ?? "");
    if (!item || (item[1]?.length ?? 0) > base + 1 || /\d/.test(item[2] ?? "") !== ordered) break;
    const content = (item[1]?.length ?? 0) + (item[2]?.length ?? 0) + 1;
    const body = [item[3] ?? ""];
    at++;
    while (at < lines.length) {
      const next = lines[at] ?? "";
      if (isBlank(next)) {
        let ahead = at + 1;
        while (ahead < lines.length && isBlank(lines[ahead] ?? "")) ahead++;
        const following = lines[ahead] ?? "";
        if (ahead >= lines.length || indentOf(following) <= base + 1) break;
        loose = true;
        body.push(...lines.slice(at, ahead).map(() => ""));
        at = ahead;
        continue;
      }
      if (indentOf(next) > base + 1) {
        body.push(next.slice(Math.min(indentOf(next), content)));
      } else if (!ITEM.test(next) && !interrupts(next) && !isBlank(body.at(-1) ?? "")) {
        body.push(next.trim());
      } else {
        break;
      }
      at++;
    }
    items.push(body);
    if (at < lines.length && isBlank(lines[at] ?? "")) {
      let ahead = at;
      while (ahead < lines.length && isBlank(lines[ahead] ?? "")) ahead++;
      const sibling = ITEM.exec(lines[ahead] ?? "");
      if (!sibling || (sibling[1]?.length ?? 0) > base + 1) break;
      if (/\d/.test(sibling[2] ?? "") !== ordered) break;
      loose = true;
      at = ahead;
    }
  }
  const startAt = ordered ? Number.parseInt(first?.[2] ?? "1", 10) : 1;
  const tag = ordered ? "ol" : "ul";
  const open = ordered && startAt !== 1 ? `<ol start="${String(startAt)}">` : `<${tag}>`;
  out.push(
    `${open}${items.map((body) => `<li>${blocks(body, !loose, depth + 1)}</li>`).join("")}</${tag}>`,
  );
  return at;
}

/** The HTML for one line of text: code, links, and emphasis. */
function inline(text: string): string {
  let out = "";
  let plain = "";
  const flush = (): void => {
    out += escapeHtml(plain);
    plain = "";
  };
  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? "";
    const rest = text.slice(at, at + SPAN_REACH);
    if (char === "\\" && PUNCTUATION.test(text[at + 1] ?? "")) {
      plain += text[at + 1] ?? "";
      at += 2;
      continue;
    }
    if (char === "`") {
      const ticks = /^`+/.exec(rest)?.[0] ?? "`";
      const end = rest.indexOf(ticks, ticks.length);
      if (end !== -1 && rest[end + ticks.length] !== "`") {
        let code = rest.slice(ticks.length, end);
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
          code = code.slice(1, -1);
        flush();
        out += `<code>${escapeHtml(code)}</code>`;
        at += end + ticks.length;
        continue;
      }
      plain += ticks;
      at += ticks.length;
      continue;
    }
    const link = linkAt(rest);
    if (link) {
      flush();
      out += link.html;
      at += link.length;
      continue;
    }
    const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
    if (auto && SAFE_URL.test(auto[1] ?? "")) {
      flush();
      out += anchor(auto[1] ?? "", escapeHtml(auto[1] ?? ""));
      at += auto[0].length;
      continue;
    }
    const bare = /[A-Za-z0-9]/.test(text[at - 1] ?? "") ? null : BARE_URL.exec(rest);
    if (bare) {
      flush();
      out += anchor(bare[0], escapeHtml(bare[0]));
      at += bare[0].length;
      continue;
    }
    const emphasis = emphasisAt(text, at);
    if (emphasis) {
      flush();
      out += emphasis.html;
      at += emphasis.length;
      continue;
    }
    plain += char;
    at++;
  }
  flush();
  return out;
}

/** A link opened in a new tab, or the label alone when `url` is not a web or mail address. */
function anchor(url: string, label: string): string {
  if (!SAFE_URL.test(url)) return label;
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

/** The `[label](url)` or `![alt](url)` that starts `text`, if one does. */
function linkAt(text: string): { html: string; length: number } | null {
  const image = text.startsWith("![");
  if (!image && !text.startsWith("[")) return null;
  const open = image ? 1 : 0;
  let depth = 0;
  let close = -1;
  for (let at = open; at < text.length; at++) {
    const char = text[at];
    if (char === "\\") at++;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) {
      close = at;
      break;
    }
  }
  if (close === -1) return null;
  const target = /^\(\s*<?([^\s()<>]*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/.exec(
    text.slice(close + 1),
  );
  if (!target) return null;
  const label = text.slice(open + 1, close);
  // The page's policy loads images only from the dashboard itself, so an image shows as a link to it.
  const html = anchor(target[1] ?? "", image ? escapeHtml(label || "image") : inline(label));
  return { html, length: close + 1 + target[0].length };
}

/** The bold, italic, or struck-through span that starts at `at` in `text`, if one does. */
function emphasisAt(text: string, at: number): { html: string; length: number } | null {
  const char = text[at] ?? "";
  if (char !== "*" && char !== "_" && char !== "~") return null;
  // An underscore inside a word, as in snake_case, is text.
  if (char === "_" && /[A-Za-z0-9]/.test(text[at - 1] ?? "")) return null;
  const run = text.slice(at).startsWith(char.repeat(2)) ? 2 : 1;
  if (char === "~" && run === 1) return null;
  const marker = char.repeat(run);
  const from = at + run;
  if (/\s/.test(text[from] ?? " ")) return null;
  const reach = text.slice(0, at + SPAN_REACH);
  let end = reach.indexOf(marker, from + 1);
  while (end !== -1) {
    const after = text[end + run] ?? "";
    const closes =
      !/\s/.test(text[end - 1] ?? " ") &&
      (char !== "_" || !/[A-Za-z0-9]/.test(after)) &&
      (run === 2 || after !== char);
    if (closes) break;
    end = reach.indexOf(marker, end + 1);
  }
  if (end === -1) return null;
  const tag = char === "~" ? "del" : run === 2 ? "strong" : "em";
  return { html: `<${tag}>${inline(text.slice(from, end))}</${tag}>`, length: end + run - at };
}
