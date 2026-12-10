import { afterAll, beforeAll, expect, it } from "vitest";
import type { Dashboard } from "../web/dashboard.js";
import { browserTimings } from "./browser.js";
import { BUDGET, formatReport, measurePages, overBudget, type Get, type Visit } from "./measure.js";
import { seededDashboard } from "./seed.js";

// Run by npm run perf:dashboard, not npm test, since its browser run needs a local
// Chrome and takes minutes; PERF_CHROME names the binary.

let dashboard: Dashboard;
let pages: Visit[];
let get: Get;

beforeAll(async () => {
  ({ dashboard, pages, get } = await seededDashboard());
});

afterAll(async () => {
  await dashboard.close();
});

it("reports the dashboard's bytes and timings", { timeout: 900_000 }, async () => {
  const measured = await measurePages(get, pages);
  const chrome = process.env.PERF_CHROME;
  const timings =
    chrome === undefined || chrome === ""
      ? []
      : await browserTimings({
          chrome,
          base: dashboard.base,
          cookie: dashboard.cookie,
          paths: pages.map((page) => page.path),
        });
  console.log(`\n${formatReport(measured, timings)}\n`);
  if (timings.length === 0) console.log("Set PERF_CHROME to a Chrome binary for browser timings.");
  expect(overBudget(measured, BUDGET)).toEqual([]);
});
