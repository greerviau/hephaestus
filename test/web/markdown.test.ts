import { describe, expect, it } from "vitest";
import { markdownHtml } from "../../src/web/markdown.js";

describe("markdownHtml", () => {
  it("renders a heading, a nested list, and inline code without their raw marks", () => {
    const html = markdownHtml(
      [
        "## Problem",
        "",
        "The `factory_threads` row stays open.",
        "",
        "- First",
        "  - Nested `code`",
        "  - Second nested",
        "- Last",
      ].join("\n"),
    );

    expect(html).toBe(
      "<h5>Problem</h5><p>The <code>factory_threads</code> row stays open.</p><ul><li>First<ul><li>Nested <code>code</code></li><li>Second nested</li></ul></li><li>Last</li></ul>",
    );
    expect(html).not.toContain("##");
    expect(html).not.toContain("`");
    expect(html).not.toMatch(/>\s*- /);
  });

  it("escapes raw HTML, so a script tag shows as text", () => {
    const html = markdownHtml(
      'Steps:\n1. Type <script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n# <b>Bold</b>',
    );

    expect(html).toBe(
      "<p>Steps:</p><ol><li>Type &lt;script&gt;alert(1)&lt;/script&gt;</li></ol><p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p><h4>&lt;b&gt;Bold&lt;/b&gt;</h4>",
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
  });

  it("renders a code block as written, with its markup escaped", () => {
    expect(markdownHtml("Run:\n\n```sh\nnpm test -- **x** <y>\n  - kept\n```\nAfter")).toBe(
      '<p>Run:</p><pre class="block"><code>npm test -- **x** &lt;y&gt;\n  - kept</code></pre><p>After</p>',
    );
  });

  it("renders links, and keeps only web and mail addresses", () => {
    expect(markdownHtml('See [the docs](https://example.com/a?b=1&c=2 "Docs").')).toBe(
      '<p>See <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">the docs</a>.</p>',
    );
    expect(
      markdownHtml(
        "[click](javascript:alert`1`) [x](JaVaScRiPt:void0) [y](/triage) [z](data:text/html,hi)",
      ),
    ).toBe("<p>click x y z</p>");
    expect(markdownHtml("Mail <mailto:a@example.com> or https://example.com/x.")).toBe(
      '<p>Mail <a href="mailto:a@example.com" target="_blank" rel="noopener noreferrer">mailto:a@example.com</a> or <a href="https://example.com/x" target="_blank" rel="noopener noreferrer">https://example.com/x</a>.</p>',
    );
    expect(markdownHtml('[a"><script>](https://x.test/"onmouseover=alert(1))')).toBe(
      '<p>[a&quot;&gt;&lt;script&gt;](<a href="https://x.test/" target="_blank" rel="noopener noreferrer">https://x.test/</a>&quot;onmouseover=alert(1))</p>',
    );
  });

  it("shows an image as a link, since the page loads no outside images", () => {
    expect(markdownHtml("![shot.png](https://example.com/shot.png?raw=true)")).toBe(
      '<p><a href="https://example.com/shot.png?raw=true" target="_blank" rel="noopener noreferrer">shot.png</a></p>',
    );
  });

  it("renders bold, italic, and struck text, and leaves snake_case alone", () => {
    expect(markdownHtml("**bold** and *italic* and _also_ and ~~gone~~ in snake_case_name")).toBe(
      "<p><strong>bold</strong> and <em>italic</em> and <em>also</em> and <del>gone</del> in snake_case_name</p>",
    );
    expect(markdownHtml("2 * 3 * 4 and \\*not em\\*")).toBe("<p>2 * 3 * 4 and *not em*</p>");
  });

  it("keeps line breaks, numbered lists, quotes, and rules", () => {
    expect(markdownHtml("One\ntwo\n\n3. third\n4. fourth\n\n> quoted\n> more\n\n---")).toBe(
      '<p>One<br>two</p><ol start="3"><li>third</li><li>fourth</li></ol><blockquote><p>quoted<br>more</p></blockquote><hr>',
    );
  });

  it("wraps a loose list's items in paragraphs", () => {
    expect(markdownHtml("- one\n\n- two\n\n  more of two\n\nAfter")).toBe(
      "<ul><li><p>one</p></li><li><p>two</p><p>more of two</p></li></ul><p>After</p>",
    );
  });

  it("renders a hostile body quickly and without running out of stack", () => {
    const started = performance.now();
    const deep = markdownHtml("- * ".repeat(20_000));
    const spans = markdownHtml("*a ".repeat(20_000) + "[".repeat(20_000));

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(deep.match(/<ul>/g)?.length).toBe(13);
    expect(spans.startsWith("<p>*a *a")).toBe(true);
  });
});
