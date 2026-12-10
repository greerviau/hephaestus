import type { IncomingMessage, ServerResponse } from "node:http";
import { BRAND_FILES, brandPath, readBrandFile } from "./brand.js";
import { CHART_TIP_SCRIPT, CHART_TIP_SCRIPT_PATH } from "./chart-tip.js";
import { STYLESHEET_PATH } from "./html.js";
import { encodings, sendAsset, type Encoded } from "./http.js";
import { LAZY_SCRIPT, LAZY_SCRIPT_PATH } from "./lazy.js";
import { LIGHTBOX_SCRIPT, LIGHTBOX_SCRIPT_PATH } from "./lightbox.js";
import { LIVE_SCRIPT, LIVE_SCRIPT_PATH } from "./live.js";
import { minifyScript, minifyStyle } from "./minify.js";
import { OVERRIDES_SCRIPT, OVERRIDES_SCRIPT_PATH } from "./overrides.js";
import { PENDING_SCRIPT, PENDING_SCRIPT_PATH } from "./pending.js";
import { PROJECT_FILTER_SCRIPT, PROJECT_FILTER_SCRIPT_PATH } from "./project-filter.js";
import { PROVIDER_CHOICE_SCRIPT, PROVIDER_CHOICE_SCRIPT_PATH } from "./provider-choice.js";
import { SCHEDULE_PICKER_SCRIPT, SCHEDULE_PICKER_SCRIPT_PATH } from "./schedule-picker.js";
import { STYLESHEET } from "./style.js";
import { SUGGEST_SCRIPT, SUGGEST_SCRIPT_PATH } from "./suggest.js";
import { TIMES_SCRIPT, TIMES_SCRIPT_PATH } from "./times.js";
import { TRIAGE_SCRIPT, TRIAGE_SCRIPT_PATH } from "./triage.js";
import { UNCHANGED_SCRIPT, UNCHANGED_SCRIPT_PATH } from "./unchanged.js";

/** A file the dashboard serves to anyone, signed in or not, at a fixed path. */
interface Asset {
  contentType: string;
  /** Called when the asset is first served; the result is kept. */
  body: () => string | Buffer;
  /** An image the browser may keep for a day. Scripts and styles are revalidated by ETag. */
  image?: true;
}

function script(text: string): Asset {
  return { contentType: "text/javascript; charset=utf-8", body: () => minifyScript(text) };
}

function style(text: string): Asset {
  return { contentType: "text/css; charset=utf-8", body: () => minifyStyle(text) };
}

/**
 * Every static asset, by path. None of them holds anything private, and the
 * login page needs the stylesheet and icons before a session exists.
 */
export const ASSETS: ReadonlyMap<string, Asset> = new Map([
  [STYLESHEET_PATH, style(STYLESHEET)],
  [LIVE_SCRIPT_PATH, script(LIVE_SCRIPT)],
  [PENDING_SCRIPT_PATH, script(PENDING_SCRIPT)],
  [UNCHANGED_SCRIPT_PATH, script(UNCHANGED_SCRIPT)],
  [LAZY_SCRIPT_PATH, script(LAZY_SCRIPT)],
  [LIGHTBOX_SCRIPT_PATH, script(LIGHTBOX_SCRIPT)],
  [CHART_TIP_SCRIPT_PATH, script(CHART_TIP_SCRIPT)],
  [PROJECT_FILTER_SCRIPT_PATH, script(PROJECT_FILTER_SCRIPT)],
  [PROVIDER_CHOICE_SCRIPT_PATH, script(PROVIDER_CHOICE_SCRIPT)],
  [TRIAGE_SCRIPT_PATH, script(TRIAGE_SCRIPT)],
  [TIMES_SCRIPT_PATH, script(TIMES_SCRIPT)],
  [OVERRIDES_SCRIPT_PATH, script(OVERRIDES_SCRIPT)],
  [SUGGEST_SCRIPT_PATH, script(SUGGEST_SCRIPT)],
  [SCHEDULE_PICKER_SCRIPT_PATH, script(SCHEDULE_PICKER_SCRIPT)],
  ...Object.entries(BRAND_FILES).map(([name, contentType]): [string, Asset] => [
    brandPath(name),
    { contentType, body: () => readBrandFile(name), image: true },
  ]),
]);

const bodies = new Map<string, Encoded>();

/** Answers a GET or HEAD for the asset at `path`. False when no asset is there. */
export function serveAsset(
  request: Pick<IncomingMessage, "method" | "headers">,
  response: ServerResponse,
  path: string,
  method: string,
): boolean {
  const asset = ASSETS.get(path);
  if (asset === undefined || (method !== "GET" && method !== "HEAD")) return false;
  let served = bodies.get(path);
  if (served === undefined) {
    // An image is compressed already, so only scripts and styles get a gzip copy.
    served = encodings(asset.body(), asset.image !== true);
    bodies.set(path, served);
  }
  if (asset.image === true) {
    response.writeHead(200, {
      "content-type": asset.contentType,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    response.end(method === "HEAD" ? undefined : served.plain.body);
  } else {
    sendAsset(request, response, asset.contentType, served);
  }
  return true;
}
