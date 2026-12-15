import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDashboardServer } from "../src/server.js";
import { type Database, openStore } from "../src/store.js";
import { ASSETS } from "../src/web/assets.js";
import { CHART_TIP_SCRIPT, CHART_TIP_SCRIPT_PATH } from "../src/web/chart-tip.js";
import { STYLESHEET_PATH } from "../src/web/html.js";
import { LAZY_SCRIPT, LAZY_SCRIPT_PATH } from "../src/web/lazy.js";
import { LIGHTBOX_SCRIPT, LIGHTBOX_SCRIPT_PATH } from "../src/web/lightbox.js";
import { LIVE_SCRIPT, LIVE_SCRIPT_PATH } from "../src/web/live.js";
import { minifyScript, minifyStyle } from "../src/web/minify.js";
import { OVERRIDES_SCRIPT, OVERRIDES_SCRIPT_PATH } from "../src/web/overrides.js";
import { PENDING_SCRIPT, PENDING_SCRIPT_PATH } from "../src/web/pending.js";
import { PROJECT_FILTER_SCRIPT, PROJECT_FILTER_SCRIPT_PATH } from "../src/web/project-filter.js";
import { PROVIDER_CHOICE_SCRIPT, PROVIDER_CHOICE_SCRIPT_PATH } from "../src/web/provider-choice.js";
import { SCHEDULE_PICKER_SCRIPT, SCHEDULE_PICKER_SCRIPT_PATH } from "../src/web/schedule-picker.js";
import { STYLESHEET } from "../src/web/style.js";
import { SUGGEST_SCRIPT, SUGGEST_SCRIPT_PATH } from "../src/web/suggest.js";
import { TIMES_SCRIPT, TIMES_SCRIPT_PATH } from "../src/web/times.js";
import { TRIAGE_SCRIPT, TRIAGE_SCRIPT_PATH } from "../src/web/triage.js";
import { UNCHANGED_SCRIPT, UNCHANGED_SCRIPT_PATH } from "../src/web/unchanged.js";

const SCRIPT_TYPE = "text/javascript; charset=utf-8";
const STYLE_TYPE = "text/css; charset=utf-8";

// Listed apart from ASSETS, so a script dropped from ASSETS fails here.
const SERVED: [path: string, type: string, body: string][] = [
  [STYLESHEET_PATH, STYLE_TYPE, minifyStyle(STYLESHEET)],
  ...(
    [
      [LIVE_SCRIPT_PATH, LIVE_SCRIPT],
      [PENDING_SCRIPT_PATH, PENDING_SCRIPT],
      [UNCHANGED_SCRIPT_PATH, UNCHANGED_SCRIPT],
      [LAZY_SCRIPT_PATH, LAZY_SCRIPT],
      [LIGHTBOX_SCRIPT_PATH, LIGHTBOX_SCRIPT],
      [CHART_TIP_SCRIPT_PATH, CHART_TIP_SCRIPT],
      [PROJECT_FILTER_SCRIPT_PATH, PROJECT_FILTER_SCRIPT],
      [PROVIDER_CHOICE_SCRIPT_PATH, PROVIDER_CHOICE_SCRIPT],
      [TRIAGE_SCRIPT_PATH, TRIAGE_SCRIPT],
      [TIMES_SCRIPT_PATH, TIMES_SCRIPT],
      [OVERRIDES_SCRIPT_PATH, OVERRIDES_SCRIPT],
      [SUGGEST_SCRIPT_PATH, SUGGEST_SCRIPT],
      [SCHEDULE_PICKER_SCRIPT_PATH, SCHEDULE_PICKER_SCRIPT],
    ] as const
  ).map(([path, text]): [string, string, string] => [path, SCRIPT_TYPE, minifyScript(text)]),
];

let db: Database;
let server: Server;
let base: string;

beforeAll(async () => {
  db = openStore(":memory:");
  server = createDashboardServer({ db, instanceId: "test-instance", routes: [] });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

describe("dashboard scripts and stylesheet", () => {
  it.each(SERVED)(
    "serves %s without a session as its minified source",
    async (path, type, body) => {
      const response = await fetch(`${base}${path}`, { redirect: "manual" });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(await response.text()).toBe(body);
    },
  );

  it("lists every script and stylesheet in ASSETS", () => {
    const textAssets = [...ASSETS]
      .filter(([, asset]) => asset.image !== true)
      .map(([path]) => path);

    expect(textAssets.sort()).toEqual(SERVED.map(([path]) => path).sort());
  });
});
