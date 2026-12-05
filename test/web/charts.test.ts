import { describe, expect, it } from "vitest";
import { columns, line } from "../../src/web/charts.js";
import { STYLESHEET } from "../../src/web/style.js";

/** Each hover target's tip text, in order, as written in the attribute. */
function tips(svg: string): string[] {
  return [...svg.matchAll(/data-tip="([^"]*)"/g)].map((match) => match[1] ?? "");
}

describe("columns", () => {
  it("gives each day a hover target that names the day and every series' count", () => {
    const svg = columns({
      id: "c",
      labels: ["Nov 1", "Nov 2"],
      series: [
        { name: "Merged", values: [2, 0], color: "red" },
        { name: "Reverted", values: [1, 0], color: "blue", hatch: true },
      ],
      aria: "a",
    });

    // The wide and the narrow drawing each have one target per day.
    expect(tips(svg)).toEqual([
      "Nov 1\nMerged 2\nReverted 1",
      "Nov 2\nMerged 0\nReverted 0",
      "Nov 1\nMerged 2\nReverted 1",
      "Nov 2\nMerged 0\nReverted 0",
    ]);
    // The target spans the whole band, so an empty day can be hovered too.
    expect(svg.match(/<g class="hit"/g)).toHaveLength(4);
  });

  it("spaces longer labels further apart so they do not collide", () => {
    const labels = Array.from(
      { length: 13 },
      (_, index) => `M${String(index).padStart(2, "0")} 2026`,
    );
    const svg = columns({
      id: "c",
      labels,
      series: [{ name: "Merged", values: labels.map(() => 1), color: "red" }],
      aria: "a",
    });
    const wide = svg.slice(0, svg.indexOf('<svg class="narrow"'));

    // Every other label of thirteen fits in the wide drawing's 828px plot.
    expect(wide.match(/<text [^>]*text-anchor="(?:middle|end)">M\d\d 2026/g)).toHaveLength(7);
    expect(wide).toContain(">M12 2026</text>");
  });

  it("draws no hover targets when there are no days", () => {
    const svg = columns({ id: "c", labels: [], series: [], aria: "a" });

    expect(svg).not.toContain("data-tip");
    expect(svg).toContain("<svg");
  });

  it("escapes what it puts in the tip", () => {
    const svg = columns({
      id: "c",
      labels: ['<b>"x"'],
      series: [{ name: "A&B", values: [1], color: "red" }],
      aria: "a",
    });

    expect(svg).not.toContain("<b>");
    expect(tips(svg)).toEqual([
      "&lt;b&gt;&quot;x&quot;\nA&amp;B 1",
      "&lt;b&gt;&quot;x&quot;\nA&amp;B 1",
    ]);
  });

  it("fits a narrow screen with a drawing in screen pixels instead of a region that scrolls", () => {
    const labels = Array.from({ length: 30 }, (_, index) => `Nov ${String(index + 1)}`);
    const svg = columns({
      id: "c",
      labels,
      series: [{ name: "Merged", values: labels.map(() => 1), color: "red", hatch: true }],
      aria: "a",
    });
    const narrow = svg.slice(svg.indexOf('<svg class="narrow"'));

    expect(svg).not.toContain("chart-scroll");
    expect(svg).toContain('<svg class="wide" viewBox="0 0 860 220"');
    // No viewBox, so the drawing is as wide as its box and its text stays at its own size.
    expect(narrow).toMatch(/^<svg class="narrow" height="220" role="img" aria-label="a">/);
    expect(narrow).not.toContain("viewBox");
    expect(narrow).toContain('<rect x="0.667%" y="');
    expect(narrow).toContain('<pattern id="hatch-c-narrow"');
    expect(narrow).toContain('fill="url(#hatch-c-narrow)"');
    // Few enough day labels that they do not collide at a phone's width, always the last.
    expect(narrow.match(/<text [^>]*text-anchor="(?:middle|end)">Nov/g)).toHaveLength(5);
    expect(narrow).toContain(">Nov 30</text>");
    // Only one drawing shows at a time; the narrow one below the sidebar's breakpoint.
    expect(STYLESHEET).toContain(".chart svg.narrow { display: none;");
    expect(STYLESHEET).toMatch(
      /@media \(max-width: 860px\) \{[^@]*\.chart svg\.wide \{ display: none; \}[^@]*\.chart svg\.narrow \{ display: block; \}/,
    );
    expect(STYLESHEET).not.toContain("min-width: 860px");
    expect(STYLESHEET).not.toContain(".chart-scroll");
  });
});

describe("line", () => {
  it("gives each day a hover target with the reading formatted, and says when there is none", () => {
    const svg = line({
      labels: ["Nov 1", "Nov 2", "Nov 3"],
      values: [4, null, 1.25],
      color: "red",
      aria: "a",
      name: "Median cycle time",
      format: (value) => `${value.toFixed(1)} h`,
    });

    expect(tips(svg)).toEqual([
      "Nov 1\nMedian cycle time 4.0 h",
      "Nov 2\nMedian cycle time: no reading",
      "Nov 3\nMedian cycle time 1.3 h",
    ]);
    // A day with a reading marks its point while hovered; a day without has no point to mark.
    expect(svg.match(/<circle class="pt"/g)).toHaveLength(2);
  });

  it("prints whole counts without a format", () => {
    const svg = line({
      labels: ["Nov 1", "Nov 2"],
      values: [3, 0],
      color: "red",
      aria: "a",
      name: "PRs",
      integer: true,
    });

    expect(tips(svg)).toEqual(["Nov 1\nPRs 3", "Nov 2\nPRs 0"]);
  });

  it("covers the whole plot with one target for a single day", () => {
    const svg = line({ labels: ["Nov 1"], values: [2], color: "red", aria: "a", name: "PRs" });

    expect(tips(svg)).toEqual(["Nov 1\nPRs 2"]);
    expect(svg).toMatch(/<rect x="32\.0" y="8\.0" width="240\.0" height="92\.0"/);
  });

  it("spaces longer labels further apart so they do not collide", () => {
    const labels = Array.from(
      { length: 13 },
      (_, index) => `M${String(index).padStart(2, "0")} 2026`,
    );
    const svg = columns({
      id: "c",
      labels,
      series: [{ name: "Merged", values: labels.map(() => 1), color: "red" }],
      aria: "a",
    });
    const wide = svg.slice(0, svg.indexOf('<svg class="narrow"'));

    // Every other label of thirteen fits in the wide drawing's 828px plot.
    expect(wide.match(/<text [^>]*text-anchor="(?:middle|end)">M\d\d 2026/g)).toHaveLength(7);
    expect(wide).toContain(">M12 2026</text>");
  });

  it("draws no hover targets when there are no days", () => {
    const svg = line({ labels: [], values: [], color: "red", aria: "a", name: "PRs" });

    expect(svg).not.toContain("data-tip");
  });
});
