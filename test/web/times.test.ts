import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { dayIn } from "../../src/time.js";
import { minifyScript } from "../../src/web/minify.js";
import { TIMES_SCRIPT, ZONE_CHECK_KEY, ZONE_COOKIE, zoneOf } from "../../src/web/times.js";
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
    expect(await response.text()).toBe(minifyScript(TIMES_SCRIPT));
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
    closest(selector: string): FakeElement | null;
  }

  function element(
    tagName: string,
    attributes: Record<string, string>,
    textContent = "",
  ): FakeElement {
    const values = new Map(Object.entries(attributes));
    const el: FakeElement = {
      tagName,
      textContent,
      title: "",
      getAttribute: (name) => values.get(name) ?? null,
      hasAttribute: (name) => values.has(name),
      setAttribute: (name, value) => values.set(name, value),
      closest: (selector) => (matches(el, selector) ? el : null),
    };
    return el;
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

  interface Ran {
    /** The cookie header the document holds after the run. */
    cookie: string;
    /** How many times the script reached for Intl. */
    intlReads: number;
    /** Sends an event of `type` from `target` to the document's listeners. */
    fire(type: string, target: FakeElement): void;
  }

  /**
   * Runs the script in `zone` over `elements` in a fake document whose cookie
   * keeps each write's name=value, as a browser does. `cookie` is the header the
   * document starts with and `storage`, when given, is its localStorage.
   */
  function run(
    zone: string,
    elements: FakeElement[],
    options: { cookie?: string; storage?: Map<string, string> } = {},
  ): Ran {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    const cookies = new Map<string, string>();
    for (const pair of (options.cookie ?? "").split("; ").filter(Boolean)) {
      const at = pair.indexOf("=");
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const listeners = new Map<string, ((event: { target: FakeElement }) => void)[]>();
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
      addEventListener: (type: string, listener: (event: { target: FakeElement }) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
    };
    const storage = options.storage;
    const window =
      storage === undefined
        ? {}
        : {
            localStorage: {
              getItem: (key: string) => storage.get(key) ?? null,
              setItem: (key: string, value: string) => storage.set(key, value),
            },
          };
    let intlReads = 0;
    const counted = new Proxy(Intl, {
      get(target, key: keyof typeof Intl) {
        intlReads += 1;
        return target[key];
      },
    });
    try {
      runInNewContext(TIMES_SCRIPT, { document, window, Intl: counted });
      return {
        cookie: document.cookie,
        intlReads,
        fire: (type, target) => {
          const previous = process.env.TZ;
          process.env.TZ = zone;
          try {
            for (const listener of listeners.get(type) ?? []) listener({ target });
          } finally {
            if (previous === undefined) delete process.env.TZ;
            else process.env.TZ = previous;
          }
        },
      };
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
    const ran = run(zone, elements);
    for (const el of elements) ran.fire("pointerover", el);
    return elements.map((el) =>
      el.getAttribute("data-local") === "title"
        ? `${el.textContent} | ${el.title}`
        : el.textContent,
    );
  }

  it("stores the browser's zone in the cookie the server reads", () => {
    const { cookie } = run("Asia/Tokyo", []);

    expect(zoneOf(request(cookie))).toBe("Asia/Tokyo");
  });

  it("skips Intl once the stored zone and the clock's offsets are noted, and reads it again when they change", () => {
    const storage = new Map<string, string>();
    const first = run("Asia/Tokyo", [], { storage });
    const noted = storage.get(ZONE_CHECK_KEY);
    const again = run("Asia/Tokyo", [], { cookie: first.cookie, storage });
    const moved = run("America/New_York", [], { cookie: first.cookie, storage });
    const cleared = run("America/New_York", [], { storage });

    expect(first.intlReads).toBeGreaterThan(0);
    expect(noted).toMatch(/^Asia%2FTokyo\|-540(,-540){23}$/);
    expect(again.intlReads).toBe(0);
    expect(again.cookie).toBe(first.cookie);
    expect(moved.intlReads).toBeGreaterThan(0);
    expect(zoneOf(request(moved.cookie))).toBe("America/New_York");
    expect(cleared.intlReads).toBeGreaterThan(0);
    expect(zoneOf(request(cleared.cookie))).toBe("America/New_York");
  });

  it("puts the full time in a time's title, over the server's UTC one, when the pointer or focus first reaches it", () => {
    const iso = "2026-11-25T15:00:00.000Z";
    const hovered = element("time", { datetime: iso, "data-local": "hm" });
    hovered.title = "2026-11-25 15:00:00 UTC";
    const focused = element("time", { datetime: iso, "data-local": "" });
    const other = element("span", { datetime: iso, "data-local": "hm" });

    const ran = run("America/New_York", [hovered, focused, other]);

    expect([hovered.title, focused.title]).toEqual(["2026-11-25 15:00:00 UTC", ""]);
    ran.fire("pointerover", hovered);
    ran.fire("focusin", focused);
    ran.fire("pointerover", other);
    expect(hovered.title).toBe("Nov 25, 2026, 10:00:00 Eastern Standard Time");
    expect(focused.title).toBe(hovered.title);
    expect(other.title).toBe("");
    hovered.title = "kept";
    ran.fire("pointerover", hovered);
    expect(hovered.title).toBe("kept");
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
