import { describe, expect, it } from "vitest";
import { changeDiffs, diffBlocks } from "../../src/web/version-diff.js";
import { STYLESHEET } from "../../src/web/style.js";

const skill = (body: string): string => `---\nname: write-brief\n---\n\n${body}`;

describe("changeDiffs", () => {
  it("diffs a changed text file by its lines and marks only the lines that differ", () => {
    const before = skill("# Write a brief\n\nOne.\nTwo.\nThree.\nFour.\nFive.\nSix.\nSeven.\n");
    const after = skill(
      "# Write a brief\n\nOne.\nTwo, changed.\nThree.\nFour.\nFive.\nSix.\nSeven!\n",
    );

    const html = changeDiffs([{ path: ["skills", "write-brief", "SKILL.md"], before, after }]);

    expect(html).toContain('<div class="path">skills.write-brief.SKILL.md</div>');
    expect(html).toContain(
      '<div class="ln ctx">  7 unchanged lines</div><div class="ln del">- Two.</div><div class="ln add">+ Two, changed.</div><div class="ln">  Three.</div><div class="ln">  Four.</div><div class="ln">  Five.</div><div class="ln">  Six.</div><div class="ln del">- Seven.</div><div class="ln add">+ Seven!</div></div>',
    );
    expect(html).not.toContain("\\n");
  });

  it("shows a new skill's file under its own header, one line per source line", () => {
    const text = "---\r\nname: probe-edge-cases\r\n---\r\n\r\n# probe-edge-cases\r\n";
    const changes = [
      { path: ["skills", "probe-edge-cases"], before: undefined, after: { "SKILL.md": text } },
    ];

    const html = changeDiffs(changes);

    expect(diffBlocks(changes)).toHaveLength(1);
    expect(html).toBe(
      '<div class="diff"><div class="path">skills.probe-edge-cases.SKILL.md</div><div class="ln add">+ ---</div><div class="ln add">+ name: probe-edge-cases</div><div class="ln add">+ ---</div><div class="ln add">+ </div><div class="ln add">+ # probe-edge-cases</div></div>',
    );
  });

  it("gives each file of a removed skill its own diff", () => {
    const html = changeDiffs([
      {
        path: ["skills", "old"],
        before: { "SKILL.md": "a\nb", "notes.md": "c" },
        after: undefined,
      },
    ]);

    expect(html).toContain(
      '<div class="path">skills.old.SKILL.md</div><div class="ln del">- a</div><div class="ln del">- b</div>',
    );
    expect(html).toContain(
      '<div class="path">skills.old.notes.md</div><div class="ln del">- c</div>',
    );
  });

  it("shows other values as JSON and an empty file as empty", () => {
    const html = changeDiffs([
      { path: ["projects", "o/r", "skills"], before: undefined, after: ["probe"] },
      { path: ["skills", "s", "empty.md"], before: undefined, after: "" },
    ]);

    expect(html).toContain('<div class="ln add">+   &quot;probe&quot;</div>');
    expect(html).toContain(
      '<div class="path">skills.s.empty.md</div><div class="ln ctx">  Empty file.</div>',
    );
  });

  it("wraps long diff lines instead of scrolling sideways", () => {
    const rule = /\.diff \.ln \{([^}]*)\}/.exec(STYLESHEET)?.[1] ?? "";

    // The suite cannot run a browser layout, so this pins the declarations that make lines wrap.
    expect(rule).toMatch(/white-space: pre-wrap;.*overflow-wrap: anywhere;/);
  });
});
