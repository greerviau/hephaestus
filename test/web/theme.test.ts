import { describe, expect, it } from "vitest";
import { layout, page, type Shell } from "../../src/web/html.js";
import { STYLESHEET } from "../../src/web/style.js";
import { THEME_COOKIE, themeOf } from "../../src/web/theme.js";

const SHELL: Shell = {
  paused: false,
  runningThreads: 0,
  counts: { home: 0, work: 0, triage: 0, settings: 0, machines: 0 },
  projects: [],
  project: undefined,
  back: "/work?tab=active",
};

function request(cookie?: string): { headers: { cookie?: string } } {
  return { headers: cookie === undefined ? {} : { cookie } };
}

/** The attributes of the page's html tag. */
function htmlTag(html: string): string {
  return /<html[^>]*>/.exec(html)?.[0] ?? "";
}

/** The rules the stylesheet applies under a selector, up to the closing brace. */
function block(selector: string): string {
  const start = STYLESHEET.indexOf(`${selector} {`);
  return start === -1 ? "" : STYLESHEET.slice(start, STYLESHEET.indexOf("}", start));
}

describe("the theme cookie", () => {
  it.each([
    ["light", "light"],
    ["dark", "dark"],
    ["system", "system"],
  ] as const)("reads %s", (value, theme) => {
    expect(themeOf(request(`a=b; ${THEME_COOKIE}=${value}`))).toBe(theme);
  });

  it.each([undefined, "", "blue", "Light", "dark%20", "constructor"])(
    "falls back to System for %s",
    (value) => {
      expect(themeOf(request(value === undefined ? "a=b" : `${THEME_COOKIE}=${value}`))).toBe(
        "system",
      );
    },
  );

  it("falls back to System with no cookie header", () => {
    expect(themeOf(request())).toBe("system");
  });
});

describe("theme rendering", () => {
  it("marks no theme on the page for System, so the browser's setting decides", () => {
    expect(htmlTag(page("Home", ""))).toBe('<html lang="en">');
    expect(htmlTag(layout("Home", "", { shell: { ...SHELL, theme: "system" } }))).toBe(
      '<html lang="en">',
    );
  });

  it.each(["light", "dark"] as const)("forces %s on the page root", (theme) => {
    expect(htmlTag(layout("Home", "", { shell: { ...SHELL, theme } }))).toBe(
      `<html lang="en" data-theme="${theme}">`,
    );
    expect(htmlTag(page("Sign in", "", undefined, undefined, theme))).toBe(
      `<html lang="en" data-theme="${theme}">`,
    );
  });

  it("keeps the theme on the root, outside the regions a live refresh swaps", () => {
    const html = layout("Home", "", { shell: { ...SHELL, theme: "dark" }, refreshSeconds: 5 });

    expect(htmlTag(html)).toContain('data-theme="dark"');
    const main = /<main id="main"[\s\S]*<\/main>/.exec(html)?.[0] ?? "";
    expect(main).not.toContain("data-theme");
  });

  it("offers Auto, Light, and Dark in the sidebar footer, each a button that posts its choice", () => {
    const html = layout("Work", "", { section: "/work", shell: { ...SHELL, theme: "dark" } });

    const form = /<form class="theme-pick".*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(form).toContain('method="post" action="/theme"');
    expect(form).toContain('<input type="hidden" name="back" value="/work?tab=active">');
    expect(form).toContain(
      '<button type="submit" name="theme" value="system" aria-pressed="false">Auto</button><button type="submit" name="theme" value="light" aria-pressed="false">Light</button><button type="submit" name="theme" value="dark" aria-pressed="true">Dark</button>',
    );
    const foot = /<div class="side-foot">[\s\S]*<\/aside>/.exec(html)?.[0] ?? "";
    expect(foot).toContain(form);
  });

  it("marks Auto when no theme is chosen", () => {
    const html = layout("Work", "", { shell: SHELL });

    const form = /<form class="theme-pick".*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(form).toContain('value="system" aria-pressed="true">Auto</button>');
  });
});

/** The declarations a rule sets, each property mapped to its value. */
function declarations(rule: string): Record<string, string> {
  const body = rule.slice(rule.indexOf("{") + 1);
  return Object.fromEntries(
    body
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((part) => {
        const colon = part.indexOf(":");
        return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()];
      }),
  );
}

describe("the theme stylesheet", () => {
  const light = declarations(block(":root"));
  const dark = declarations(block(':root[data-theme="dark"]'));
  const media = declarations(block(':root:not([data-theme="light"])'));

  it("follows the browser's dark setting only when no theme is forced", () => {
    expect(STYLESHEET).toContain(
      '@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {',
    );
  });

  it("gives forced Dark the same colors as the browser's dark setting", () => {
    expect(dark["color-scheme"]).toBe("dark");
    expect(media["color-scheme"]).toBe("dark");
    expect(dark).toEqual(media);
  });

  it("keeps the light colors on the root, so forced Light and System on a light browser match", () => {
    expect(light["color-scheme"]).toBe("light");
    const darkColors = Object.keys(dark).filter((name) => name.startsWith("--"));
    expect(darkColors.length).toBeGreaterThan(0);
    expect(Object.keys(light)).toEqual(expect.arrayContaining(darkColors));
  });
});
