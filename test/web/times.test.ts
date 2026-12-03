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
