import type { ServerResponse } from "node:http";
import { BRAND_FILES, brandPath, readBrandFile } from "./brand.js";
import { CHART_TIP_SCRIPT, CHART_TIP_SCRIPT_PATH } from "./chart-tip.js";
import { STYLESHEET_PATH } from "./html.js";
import { send } from "./http.js";
import { LAZY_SCRIPT, LAZY_SCRIPT_PATH } from "./lazy.js";
import { LIGHTBOX_SCRIPT, LIGHTBOX_SCRIPT_PATH } from "./lightbox.js";
import { LIVE_SCRIPT, LIVE_SCRIPT_PATH } from "./live.js";
import { PENDING_SCRIPT, PENDING_SCRIPT_PATH } from "./pending.js";
import { PROJECT_FILTER_SCRIPT, PROJECT_FILTER_SCRIPT_PATH } from "./project-filter.js";
import { PROVIDER_CHOICE_SCRIPT, PROVIDER_CHOICE_SCRIPT_PATH } from "./provider-choice.js";
import { STYLESHEET } from "./style.js";
import { TRIAGE_SCRIPT, TRIAGE_SCRIPT_PATH } from "./triage.js";
import { UNCHANGED_SCRIPT, UNCHANGED_SCRIPT_PATH } from "./unchanged.js";

/** A file the dashboard serves to anyone, signed in or not, at a fixed path. */
export interface Asset {
  contentType: string;
  /** Called when the asset is first served; the result is kept. */
  body: () => string | Buffer;
  /** An image the browser may keep for a day. Scripts and styles are fetched fresh. */
  image?: true;
}

const SCRIPT = "text/javascript; charset=utf-8";

function code(contentType: string, text: string): Asset {
  return { contentType, body: () => text };
}

/**
 * Every static asset, by path. None of them holds anything private, and the
 * login page needs the stylesheet and icons before a session exists.
 */
export const ASSETS: ReadonlyMap<string, Asset> = new Map([
  [STYLESHEET_PATH, code("text/css; charset=utf-8", STYLESHEET)],
  [LIVE_SCRIPT_PATH, code(SCRIPT, LIVE_SCRIPT)],
  [PENDING_SCRIPT_PATH, code(SCRIPT, PENDING_SCRIPT)],
  [UNCHANGED_SCRIPT_PATH, code(SCRIPT, UNCHANGED_SCRIPT)],
  [LAZY_SCRIPT_PATH, code(SCRIPT, LAZY_SCRIPT)],
  [LIGHTBOX_SCRIPT_PATH, code(SCRIPT, LIGHTBOX_SCRIPT)],
  [CHART_TIP_SCRIPT_PATH, code(SCRIPT, CHART_TIP_SCRIPT)],
  [PROJECT_FILTER_SCRIPT_PATH, code(SCRIPT, PROJECT_FILTER_SCRIPT)],
  [PROVIDER_CHOICE_SCRIPT_PATH, code(SCRIPT, PROVIDER_CHOICE_SCRIPT)],
  [TRIAGE_SCRIPT_PATH, code(SCRIPT, TRIAGE_SCRIPT)],
  ...Object.entries(BRAND_FILES).map(([name, contentType]): [string, Asset] => [
    brandPath(name),
    { contentType, body: () => readBrandFile(name), image: true },
  ]),
]);

const bodies = new Map<string, string | Buffer>();

/** Answers a GET or HEAD for the asset at `path`. False when no asset is there. */
export function serveAsset(response: ServerResponse, path: string, method: string): boolean {
  const asset = ASSETS.get(path);
  if (asset === undefined || (method !== "GET" && method !== "HEAD")) return false;
  let body = bodies.get(path);
  if (body === undefined) {
    body = asset.body();
    bodies.set(path, body);
  }
  if (asset.image === true) {
    response.writeHead(200, {
      "content-type": asset.contentType,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    response.end(method === "HEAD" ? undefined : body);
  } else {
    send(response, 200, asset.contentType, body);
  }
  return true;
}
