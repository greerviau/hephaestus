import type { Task } from "../factory/tasks.js";
import { fileName, type Evidence, type EvidenceImage } from "../factory/pr-evidence.js";
import { type FactoryPages, read } from "./factory.js";
import { escapeHtml, externalLink, statusText } from "./html.js";
import { send, sendImage, type Route } from "./http.js";
import { LAZY_SCRIPT_TAG } from "./lazy.js";
import { LIGHTBOX_SCRIPT_TAG, PLACEHOLDER_SIZE } from "./lightbox.js";

/** Shown in place of a screenshot the host could not fetch, so the collage keeps its shape. */
const { width: W, height: H } = PLACEHOLDER_SIZE;
const UNAVAILABLE = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(W)}" height="${String(H)}" viewBox="0 0 ${String(W)} ${String(H)}"><rect width="${String(W)}" height="${String(H)}" fill="#8884"/><text x="${String(W / 2)}" y="${String(H / 2 + 4)}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#888">Image unavailable</text></svg>`;

/** A screenshot's address only changes when the image does, so the browser keeps it a day. */
const IMAGE_CACHE = "private, max-age=86400";

function evidencePath(id: number): string {
  return `/work/${String(id)}/evidence`;
}

function plural(count: number, one: string): string {
  return `${String(count)} ${one}${count === 1 ? "" : "s"}`;
}

const REFRESH = '<button type="button" class="link" data-lazy-refresh>Refresh</button>';

/**
 * The Evidence row in a task's Proof, filled in after the page loads: the
 * PR is read from GitHub, which can be slow, and the page reloads often.
 */
export function evidenceRow(factory: FactoryPages, item: Task): string {
  if (factory.evidence === undefined || item.prNumber === null) return "";
  return `<li class="row evidence" data-lazy-url="${evidencePath(item.id)}" aria-busy="true"><div class="main"><span class="title">Evidence</span><span class="subline">Reading the screenshots on PR #${String(item.prNumber)}...</span></div></li>`;
}

/** The script that fills the Evidence row, for a page that has one. */
export function evidenceScript(factory: FactoryPages, item: Task): string {
  return factory.evidence === undefined || item.prNumber === null
    ? ""
    : `${LAZY_SCRIPT_TAG}${LIGHTBOX_SCRIPT_TAG}`;
}

/** What a screenshot shows: the text the PR gave it, or its file name when it has none. */
function shotTitle(image: EvidenceImage): string {
  if (image.alt !== "") return image.alt;
  try {
    return fileName(new URL(image.src));
  } catch {
    return "Screenshot";
  }
}

// Letters on either side would make it another word, such as "afterwards" or "beforehand".
const BEFORE = /(?<![a-z])before(?![a-z])/i;
const AFTER = /(?<![a-z])after(?![a-z])/i;

/** "before" or "after" when the title says which one it is, and undefined when it does not say or says both. */
export function shotLabel(title: string): "before" | "after" | undefined {
  const before = BEFORE.test(title);
  const after = AFTER.test(title);
  if (before === after) return undefined;
  return before ? "before" : "after";
}

function tile(id: number, image: EvidenceImage): string {
  const src = `${evidencePath(id)}/${image.key}`;
  const title = escapeHtml(shotTitle(image));
  const label = shotLabel(shotTitle(image));
  const badge =
    label === undefined
      ? ""
      : `<span class="shot-label ${label}">${label === "before" ? "Before" : "After"}</span>`;
  // The link opens the full-size image in a new tab without scripts; the lightbox script opens it in a popup instead.
  return `<a href="${src}" target="_blank" rel="noopener noreferrer" title="${title}" data-shot data-title="${title}"${label === undefined ? "" : ` data-label="${label}"`}><img src="${src}" alt="${title}" loading="lazy" decoding="async">${badge}</a>`;
}

/** What the Evidence row shows once the PR is read. */
function filled(id: number, prNumber: number, evidence: Evidence): string {
  const { images, links } = evidence;
  if (images.length === 0 && links.length === 0) {
    return `<div class="main"><span class="title">Evidence</span><span class="subline">No screenshots or evidence links on PR #${String(prNumber)}.</span></div><div class="aside">${statusText("off", "No evidence")}${REFRESH}</div>`;
  }
  const counts = [
    images.length === 0 ? "" : plural(images.length, "screenshot"),
    links.length === 0 ? "" : plural(links.length, "link"),
  ]
    .filter((part) => part !== "")
    .join(", ");
  const shots =
    images.length === 0
      ? ""
      : `<div class="shots">${images.map((image) => tile(id, image)).join("")}</div>`;
  const list =
    links.length === 0
      ? ""
      : `<ul class="ev-links">${links.map((link) => `<li>${externalLink(link.href, link.label)}</li>`).join("")}</ul>`;
  return `<div class="main"><span class="title">Evidence</span><span class="subline">${counts} from PR #${String(prNumber)}.</span>${shots}${list}</div><div class="aside">${REFRESH}</div>`;
}

/** The Evidence row's fragment and the screenshots in it. */
export function evidenceRoutes(factory: FactoryPages): Route[] {
  const taskWithPr = (id: number): (Task & { prNumber: number }) | undefined => {
    const found = read("the task", () => factory.tasks.find(id));
    const item = found.ok ? found.value : undefined;
    return item === undefined || item.prNumber === null
      ? undefined
      : { ...item, prNumber: item.prNumber };
  };
  return [
    {
      method: "GET",
      path: /^\/work\/(\d+)\/evidence$/,
      handle: async ({ response, url, params }) => {
        const id = Number(params[0]);
        const item = taskWithPr(id);
        if (factory.evidence === undefined || item === undefined) {
          send(response, 404, "text/html; charset=utf-8", "");
          return;
        }
        let html: string;
        try {
          const evidence = await factory.evidence.list(
            item.repo,
            item.prNumber,
            url.searchParams.get("refresh") === "1",
          );
          html = filled(id, item.prNumber, evidence);
        } catch (error) {
          console.error(
            `Reading the evidence on ${item.repo}#${String(item.prNumber)} failed`,
            error,
          );
          html = `<div class="main"><span class="title">Evidence</span><span class="subline">The screenshots on PR #${String(item.prNumber)} could not be read from GitHub.</span></div><div class="aside">${statusText("bad", "Could not read the PR")}${REFRESH}</div>`;
        }
        send(response, 200, "text/html; charset=utf-8", html);
      },
    },
    {
      method: "GET",
      path: /^\/work\/(\d+)\/evidence\/([0-9a-f]{16})$/,
      handle: async ({ response, params }) => {
        const item = taskWithPr(Number(params[0]));
        let image;
        try {
          image =
            factory.evidence === undefined || item === undefined
              ? undefined
              : await factory.evidence.image(item.repo, item.prNumber, params[1] ?? "");
        } catch (error) {
          console.error("Fetching an evidence image failed", error);
        }
        if (image === undefined) {
          // A placeholder, not an error status, so the collage shows a tile that says what happened.
          // The header lets the lightbox tell the placeholder from a screenshot and skip it.
          sendImage(response, "image/svg+xml", UNAVAILABLE, "no-store", {
            "x-evidence": "unavailable",
          });
          return;
        }
        sendImage(response, image.contentType, image.data, IMAGE_CACHE);
      },
    },
  ];
}
