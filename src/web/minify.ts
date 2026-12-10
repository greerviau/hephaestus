/** Characters a space may be dropped beside in CSS without joining two tokens into one. */
const TIGHT_BEFORE = new Set(["{", "}", ";", ",", ">"]);
const TIGHT_AFTER = new Set(["{", "}", ";", ",", ">", ":"]);

function isSpace(char: string | undefined): boolean {
  return char === " " || char === "\n" || char === "\t" || char === "\r" || char === "\f";
}

/**
 * The stylesheet without comments and without the spaces no rule needs. Quoted
 * strings are kept as written. A space before a colon stays, since it starts a
 * descendant selector such as "a :hover".
 */
export function minifyStyle(css: string): string {
  let out = "";
  let at = 0;
  while (at < css.length) {
    const char = css.charAt(at);
    if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < css.length && css.charAt(end) !== char) end += css.charAt(end) === "\\" ? 2 : 1;
      out += css.slice(at, end + 1);
      at = end + 1;
    } else if (char === "/" && css.charAt(at + 1) === "*") {
      const end = css.indexOf("*/", at + 2);
      at = end < 0 ? css.length : end + 2;
    } else if (isSpace(char)) {
      let end = at;
      while (isSpace(css.charAt(end))) end += 1;
      const before = out.at(-1);
      const next = css.charAt(end);
      if (
        before !== undefined &&
        before !== " " &&
        next !== "" &&
        !TIGHT_AFTER.has(before) &&
        !TIGHT_BEFORE.has(next)
      ) {
        out += " ";
      }
      at = end;
    } else {
      if (char === "}" && out.endsWith(";")) out = out.slice(0, -1);
      out += char;
      at += 1;
    }
  }
  return out;
}

/**
 * A dashboard script without its indentation, blank lines, and whole-line
 * comments. Line breaks stay, so automatic semicolon insertion reads the
 * script as before. The scripts hold no template literals or continued
 * strings, so no line starts inside a string.
 */
export function minifyScript(source: string): string {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"))
    .join("\n");
}
