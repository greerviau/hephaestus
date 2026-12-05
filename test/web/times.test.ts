import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { dayIn } from "../../src/time.js";
import { TIMES_SCRIPT, ZONE_COOKIE, zoneOf } from "../../src/web/times.js";
import { startDashboard, type Dashboard } from "./dashboard.js";

function request(cookie?: string): { headers: { cookie?: string } } {
  return { headers: cookie === undefined ? {} : { cookie } };
}

describe("the viewer's zone", () => {
  it("reads the zone the times script stored", () => {
    expect(zoneOf(request(`a=b; ${ZONE_COOKIE}=America%2FNew_York`))).toBe("America/New_York");
  });

  it.each([
    ["no cookie", undefined],
    ["an empty cookie", `${ZONE_COOKIE}=`],
    ["a zone no runtime knows", `${ZONE_COOKIE}=Mars%2FOlympus`],
    ["a cookie that does not decode", `${ZONE_COOKIE}=%E0%A4%A`],
  ])("falls back to UTC for %s", (_, cookie) => {
    expect(zoneOf(request(cookie))).toBe("UTC");
  });

  it("puts a time on the day it falls on in the zone", () => {
    expect(dayIn("2026-11-25T03:00:00Z", "UTC")).toBe("2026-11-25");
    expect(dayIn("2026-11-25T03:00:00Z", "America/New_York")).toBe("2026-11-24");
    expect(dayIn(Date.parse("2026-11-25T20:00:00Z"), "Asia/Tokyo")).toBe("2026-11-26");
  });
});

describe("the times script", () => {
  let dashboard: Dashboard | undefined;

  afterEach(async () => {
    await dashboard?.close();
    dashboard = undefined;
  });

  it("is on every page and served as a script", async () => {
    dashboard = await startDashboard();

    const { html } = await dashboard.get("/activity");
    const response = await fetch(`${dashboard.base}/assets/times.js`);

    expect(html).toContain('<script src="/assets/times.js" defer></script>');
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toBe(TIMES_SCRIPT);
  });
});

describe("the times script in the browser", () => {
  interface FakeElement {
    tagName: string;
    textContent: string;
    title: string;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    setAttribute(name: string, value: string): void;
  }

  function element(
    tagName: string,
    attributes: Record<string, string>,
    textContent = "",
  ): FakeElement {
    const values = new Map(Object.entries(attributes));
    return {
      tagName,
      textContent,
      title: "",
      getAttribute: (name) => values.get(name) ?? null,
      hasAttribute: (name) => values.has(name),
      setAttribute: (name, value) => values.set(name, value),
    };
  }

  /** Whether `el` matches `selector`, a tag with `[attr]` and `:not([attr])` parts; any other selector throws. */
  function matches(el: FakeElement, selector: string): boolean {
    const parsed = /^([a-z]+)?((?:\[[a-z-]+\]|:not\(\[[a-z-]+\]\))*)$/.exec(selector.trim());
    if (!parsed) throw new Error(`the fake document does not read the selector ${selector}`);
    if (parsed[1] !== undefined && parsed[1] !== el.tagName) return false;
    for (const [, not, name] of (parsed[2] ?? "").matchAll(/(:not\()?\[([a-z-]+)\]\)?/g)) {
      if (el.hasAttribute(name ?? "") === (not !== undefined)) return false;
    }
    return true;
  }

  /**
   * Runs the script in `zone` over `elements` in a fake document whose cookie
   * keeps each write's name=value, as a browser does, and gives the cookie header.
   */
  function run(zone: string, elements: FakeElement[]): string {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    const cookies = new Map<string, string>();
    const document = {
      get cookie(): string {
        return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
      },
      set cookie(written: string) {
        const pair = written.split(";")[0] ?? "";
        const at = pair.indexOf("=");
        cookies.set(pair.slice(0, at), pair.slice(at + 1));
      },
      documentElement: {},
      querySelectorAll: (selector: string) => elements.filter((el) => matches(el, selector)),
    };
    try {
      runInNewContext(TIMES_SCRIPT, { document, window: {} });
      return document.cookie;
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  }

  /** Runs the script in `zone` over times at `isos`, each with its data-local mode, and gives their text. */
  function shown(zone: string, times: [string, string][]): string[] {
    const elements = times.map(([iso, mode]) =>
      element(
        "time",
        { datetime: iso, "data-local": mode },
        mode === "title" ? "resets in 3h" : "",
      ),
    );
    run(zone, elements);
    return elements.map((el) =>
      el.getAttribute("data-local") === "title"
        ? `${el.textContent} | ${el.title}`
        : el.textContent,
    );
  }

  it("stores the browser's zone in the cookie the server reads", () => {
    const header = run("Asia/Tokyo", []);

    expect(zoneOf(request(header))).toBe("Asia/Tokyo");
  });

  it("rewrites only the times the server marked and has not shown yet", () => {
    const iso = "2026-11-25T15:00:00.000Z";
    const marked = element("time", { datetime: iso, "data-local": "hm" });
    const unmarked = element("time", { datetime: iso }, "server text");
    const shownBefore = element(
      "time",
      { datetime: iso, "data-local": "hm", "data-shown": "" },
      "shown before",
    );
    const other = element("span", { datetime: iso, "data-local": "hm" }, "not a time");

    run("America/New_York", [marked, unmarked, shownBefore, other]);

    expect([marked, unmarked, shownBefore, other].map((el) => el.textContent)).toEqual([
      "10:00",
      "server text",
      "shown before",
      "not a time",
    ]);
  });

  it("puts the exact time in the viewer's zone in the title of a title-only time, and keeps its text", () => {
    expect(shown("America/New_York", [["2026-11-25T15:00:00.000Z", "title"]])).toEqual([
      "resets in 3h | Nov 25, 2026, 10:00:00 Eastern Standard Time",
    ]);
  });

  it("names the zone on a time in the hour repeated when daylight saving ends, and only there", () => {
    expect(
      shown("America/New_York", [
        ["2026-11-01T05:00:00.000Z", ""],
        ["2026-11-01T06:00:00.000Z", ""],
        ["2026-11-01T06:30:00.000Z", "hm"],
        ["2026-11-01T07:00:00.000Z", ""],
        ["2026-11-01T04:00:00.000Z", ""],
        ["2026-11-01T06:00:00.000Z", "day"],
      ]),
    ).toEqual([
      "Nov 1 01:00 EDT",
      "Nov 1 01:00 EST",
      "01:30 EST",
      "Nov 1 02:00",
      "Nov 1 00:00",
      "Nov 1",
    ]);
  });
});
