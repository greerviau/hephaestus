import { expect } from "vitest";
import type { Dashboard } from "./dashboard.js";

/** The fields a browser sends from the page's form that posts to `action`, as the page renders them. */
function formFields(html: string, action: string): [string, string][] {
  const start = html.indexOf(`<form class="form wide" method="post" action="${action}">`);
  expect(start).toBeGreaterThan(-1);
  const form = html.slice(start, html.indexOf("</form>", start));
  const fields: [string, string][] = [];
  const tags =
    /<input ([^>]*)>|<select [^>]*name="([^"]+)"[^>]*>(.*?)<\/select>|<textarea [^>]*name="([^"]+)"[^>]*>(.*?)<\/textarea>/gs;
  for (const match of form.matchAll(tags)) {
    if (match[1] !== undefined) {
      const attrs = match[1];
      const name = /name="([^"]*)"/.exec(attrs)?.[1];
      if (name === undefined) continue;
      const value = /value="([^"]*)"/.exec(attrs)?.[1] ?? "";
      const type = /type="([^"]*)"/.exec(attrs)?.[1] ?? "text";
      if ((type === "checkbox" || type === "radio") && !/ checked\b/.test(attrs)) continue;
      fields.push([name, unescape(value)]);
    } else if (match[2] !== undefined) {
      const options = match[3] ?? "";
      const chosen =
        /<option value="([^"]*)" selected>/.exec(options)?.[1] ??
        /<option value="([^"]*)"/.exec(options)?.[1] ??
        "";
      fields.push([match[2], unescape(chosen)]);
    } else if (match[4] !== undefined) {
      fields.push([match[4], unescape((match[5] ?? "").replace(/^\n/, ""))]);
    }
  }
  return fields;
}

function unescape(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Posts a project page's form with `changes` applied, as a browser would after the owner edits
 * it. A null change leaves the field out, as an unticked box does. `html` is the page the form
 * was loaded from; the current page of `repo` when absent.
 */
export async function postProject(
  dashboard: Dashboard,
  changes: Record<string, string | string[] | null>,
  html?: string,
  repo = "octo/app",
): Promise<Response> {
  const page = html ?? (await dashboard.get(`/projects/${repo}`)).html;
  return postForm(dashboard, page, "/projects/save", changes);
}

/**
 * Posts an audit page's form with `changes` applied, as `postProject` does. `path` is the page
 * the form is loaded from, such as a project's new-audit page.
 */
export async function postAudit(
  dashboard: Dashboard,
  path: string,
  changes: Record<string, string | string[] | null>,
): Promise<Response> {
  const page = (await dashboard.get(path)).html;
  return postForm(dashboard, page, "/projects/audits/save", changes);
}

function postForm(
  dashboard: Dashboard,
  page: string,
  action: string,
  changes: Record<string, string | string[] | null>,
): Promise<Response> {
  const fields = formFields(page, action).filter(([name]) => !(name in changes));
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) continue;
    for (const one of Array.isArray(value) ? value : [value]) fields.push([name, one]);
  }
  return fetch(`${dashboard.base}${action}`, {
    method: "POST",
    headers: { cookie: dashboard.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}
