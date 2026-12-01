import { describe, expect, it } from "vitest";
import { layout, page, type Shell } from "../../src/web/html.js";
import { STYLESHEET } from "../../src/web/style.js";
import { THEME_COOKIE, themeOf } from "../../src/web/theme.js";

const SHELL: Shell = {
  paused: false,
  runningThreads: 0,
  needsYou: 0,
  triage: 0,
  proposals: 0,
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

  it("offers System, Light, and Dark in the sidebar with the current one selected", () => {
    const html = layout("Work", "", { section: "/work", shell: { ...SHELL, theme: "dark" } });

    const form = /<form class="theme-pick".*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(form).toContain('method="post" action="/theme"');
    expect(form).toContain('<input type="hidden" name="back" value="/work?tab=active">');
    expect(form).toContain('<label class="nav-label" for="shell-theme">Theme</label>');
    expect(form).toContain('<select id="shell-theme" name="theme" data-submit-on-change>');
    expect(form).toContain(
      '<option value="system">System</option><option value="light">Light</option><option value="dark" selected>Dark</option>',
    );
    expect(form).toContain('<noscript><button type="submit">Apply</button></noscript>');
    expect(html).toContain('<script src="/assets/project-filter.js" defer></script>');
    const side = /<aside[\s\S]*<\/aside>/.exec(html)?.[0] ?? "";
    expect(side).toContain(form);
  });

  it("selects System when no theme is chosen", () => {
    const html = layout("Work", "", { shell: SHELL });

    const form = /<form class="theme-pick".*?<\/form>/s.exec(html)?.[0] ?? "";
    expect(form).toContain('<option value="system" selected>System</option>');
  });
});

describe("the theme stylesheet", () => {
  const dark = block(':root[data-theme="dark"]');

  it("follows the browser's dark setting only when no theme is forced", () => {
    expect(STYLESHEET).toContain(
      '@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {',
    );
  });

  it("gives forced Dark the same colors as the browser's dark setting", () => {
    const media = block(':root:not([data-theme="light"])');
    expect(dark).toContain("color-scheme: dark;");
    expect(dark).toContain("--bg: #0c0d0d;");
    expect(dark).toContain("--series-1: #3987e5;");
    expect(dark).toContain("--grid: #232423;");
    expect(media.replace(/\s+/g, " ")).toContain(
      dark
        .replace(/^[^{]*\{/, "")
        .replace(/\s+/g, " ")
        .trim(),
    );
  });

  it("keeps the light colors on the root, so forced Light and System on a light browser match", () => {
    const light = block(":root");
    expect(light).toContain("color-scheme: light;");
    expect(light).toContain("--bg: #f9f9f7;");
    expect(light).toContain("--series-1: #2a78d6;");
  });
});
