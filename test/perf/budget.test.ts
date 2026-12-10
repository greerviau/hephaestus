import { describe, expect, it } from "vitest";
import {
  BUDGET,
  formatReport,
  measurePages,
  overBudget,
  pageAssets,
  sized,
  type PageBytes,
} from "./measure.js";
import { seededDashboard } from "./seed.js";

function page(name: string, scripts: number[], styles: number[]): PageBytes {
  return {
    name,
    path: `/${name.toLowerCase()}`,
    html: { path: "/", bytes: 100, gzip: 50 },
    scripts: scripts.map((bytes, i) => ({ path: `/s${String(i)}.js`, bytes, gzip: bytes / 2 })),
    styles: styles.map((bytes, i) => ({ path: `/c${String(i)}.css`, bytes, gzip: bytes / 2 })),
    serverMs: 12,
  };
}

describe("dashboard byte budget", () => {
  it("finds each same-origin script and stylesheet once, in document order", () => {
    const html = `<link rel="stylesheet" href="/assets/app.css"><link rel="icon" href="/assets/icon.png">
<script src="/assets/pending.js" defer></script><script src="https://cdn.example/x.js"></script>
<script src="/assets/times.js" defer></script><script src="/assets/pending.js" defer></script>`;

    expect(pageAssets(html)).toEqual({
      scripts: ["/assets/pending.js", "/assets/times.js"],
      styles: ["/assets/app.css"],
    });
  });

  it("sizes a body as served and gzipped", () => {
    const file = sized("/a.js", "x".repeat(10_000));

    expect(file.bytes).toBe(10_000);
    expect(file.gzip).toBeGreaterThan(0);
    expect(file.gzip).toBeLessThan(100);
  });

  it("names each page whose scripts or styles together pass the budget, and passes at the budget", () => {
    const budget = { scriptBytes: 1000, styleBytes: 2000 };
    const pages = [
      page("Home", [600, 400], [2000]),
      page("Work", [600, 401], [1000]),
      page("Triage", [10], [1500, 501]),
    ];

    expect(overBudget(pages, budget)).toEqual([
      "Work (/work) loads 1001 bytes of script, over the budget of 1000",
      "Triage (/triage) loads 2001 bytes of CSS, over the budget of 2000",
    ]);
  });

  it("reports each page's bytes, server time, and browser timings when a browser ran", () => {
    const report = formatReport(
      [page("Home", [1500], [2500]), page("Work", [500], [])],
      [{ path: "/home", domContentLoaded: 210.4, load: 230, interactive: 480.6 }],
    );
    const [header, home, work] = report.split("\n");

    expect(header).toMatch(
      /^Page\s+HTML\s+HTML gzip\s+Script\s+Script gzip\s+CSS\s+CSS gzip\s+Server\s+DCL\s+Load\s+TTI$/,
    );
    expect(home).toMatch(
      /^Home \(\/home\)\s+0\.1 KB\s+0\.1 KB\s+1\.5 KB\s+0\.8 KB\s+2\.5 KB\s+1\.3 KB\s+12 ms\s+210 ms\s+230 ms\s+481 ms$/,
    );
    expect(work).toMatch(/^Work \(\/work\)\s+.*\s+0\.0 KB\s+0\.0 KB\s+12 ms\s+-\s+-\s+-$/);
  });

  it("holds every page of the seeded dashboard to the budget, and sends each page and file gzipped", async () => {
    const { dashboard, pages, get } = await seededDashboard();
    try {
      const measured = await measurePages(get, pages, 1);

      expect(measured.map((p) => p.name)).toEqual([
        "Home",
        "Work",
        "Work, finished",
        "Task",
        "Analytics",
        "Triage",
      ]);
      for (const p of measured) {
        expect(p.styles.map((s) => s.path)).toEqual(["/assets/app.css"]);
        expect(p.scripts.length).toBeGreaterThan(0);
      }
      expect(overBudget(measured, BUDGET)).toEqual([]);
      const files = [
        ...measured.map((p) => p.path),
        ...new Set(
          measured.flatMap((p) =>
            // A file under a kilobyte goes plain, since gzip would not save a packet.
            [...p.scripts, ...p.styles].filter((f) => f.bytes >= 1024).map((f) => f.path),
          ),
        ),
      ];
      for (const path of files) {
        const response = await fetch(`${dashboard.base}${path}`, {
          headers: { cookie: dashboard.cookie, "accept-encoding": "gzip" },
        });
        expect(response.headers.get("content-encoding"), path).toBe("gzip");
      }
    } finally {
      await dashboard.close();
    }
  });
});
