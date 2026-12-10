import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { ASSETS } from "../../src/web/assets.js";
import { STYLESHEET_PATH } from "../../src/web/html.js";
import { minifyScript, minifyStyle } from "../../src/web/minify.js";
import { STYLESHEET } from "../../src/web/style.js";

function served(path: string): string {
  const body = ASSETS.get(path)?.body();
  if (typeof body !== "string") throw new Error(`no text asset at ${path}`);
  return body;
}

/** The text outside comments with every space gone, which minifying must leave as it was. */
function tokens(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, "")
    .replace(/;}/g, "}");
}

describe("the stylesheet minifier", () => {
  it("drops comments and the spaces around braces, semicolons, commas, and child combinators", () => {
    expect(
      minifyStyle(`/* a note */
.a > .b, .c {
  color: red;
  margin: 0 auto;
}
@media (max-width: 600px) {
  .a { display: none; }
}
`),
    ).toBe(".a>.b,.c{color:red;margin:0 auto}@media (max-width:600px){.a{display:none}}");
  });

  it("keeps quoted strings and the space that starts a descendant pseudo-class", () => {
    expect(
      minifyStyle(`.x::before { content: "Model:  a; }"; }
.y :hover { content: ' - '; }
.z { font-family: "JetBrains Mono", monospace; width: calc(100% - 8px); }`),
    ).toBe(
      `.x::before{content:"Model:  a; }"}.y :hover{content:' - '}.z{font-family:"JetBrains Mono",monospace;width:calc(100% - 8px)}`,
    );
  });

  it("serves the dashboard stylesheet with only comments and spaces taken out, and smaller", () => {
    const css = served(STYLESHEET_PATH);

    expect(css).toBe(minifyStyle(STYLESHEET));
    expect(tokens(css)).toBe(tokens(STYLESHEET));
    expect(css.length).toBeLessThan(STYLESHEET.length * 0.85);
    expect(css).toContain('.projects .grid-row>.c-active:not(:empty)::after{content:" active";');
  });
});

describe("the script minifier", () => {
  it("drops indentation, blank lines, and whole-line comments, and keeps each line break", () => {
    expect(
      minifyScript(`(function () {
  // why this is here

  var url = "https://example.test/a"; // kept, since it ends a line of code
  var a = 1
  ;[a].forEach(function () {});
})();
`),
    ).toBe(`(function () {
var url = "https://example.test/a"; // kept, since it ends a line of code
var a = 1
;[a].forEach(function () {});
})();`);
  });

  it("serves every dashboard script minified, still a script that compiles", () => {
    const scripts = [...ASSETS].filter(([, asset]) => asset.contentType.includes("javascript"));

    expect(scripts.length).toBeGreaterThan(10);
    for (const [path] of scripts) {
      const body = served(path);
      expect(body, path).toBe(minifyScript(body));
      expect(() => new Script(body, { filename: path }), path).not.toThrow();
      expect(body, path).not.toMatch(/^\s|\n\s/);
    }
  });
});
