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

  it("stores the browser's zone in the cookie the server reads", () => {
    expect(TIMES_SCRIPT).toContain(`"${ZONE_COOKIE}=" + encodeURIComponent(zone)`);
    expect(TIMES_SCRIPT).toContain("time[data-local]");
  });
});

describe("the times script in the browser", () => {
  /** Runs the script in `zone` over times at `isos`, each with its data-local mode, and gives their text. */
  function shown(zone: string, times: [string, string][]): string[] {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      const elements = times.map(([iso, mode]) => {
        const attributes = new Map([
          ["datetime", iso],
          ["data-local", mode],
        ]);
        return {
          textContent: mode === "title" ? "resets in 3h" : "",
          title: "",
          getAttribute: (name: string) => attributes.get(name) ?? null,
          setAttribute: (name: string, value: string) => attributes.set(name, value),
        };
      });
      runInNewContext(TIMES_SCRIPT, {
        document: {
          cookie: "",
          documentElement: {},
          querySelectorAll: () => elements,
        },
        window: {},
      });
      return elements.map((element) =>
        element.getAttribute("data-local") === "title"
          ? `${element.textContent} | ${element.title}`
          : element.textContent,
      );
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  }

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
