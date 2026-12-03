import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sessions } from "../../src/auth.js";
import { SESSION_COOKIE, createDashboardServer } from "../../src/server.js";
import { type Database, openStore } from "../../src/store.js";
import { ASSETS } from "../../src/web/assets.js";
import { MAX_FORM_BYTES, type Route } from "../../src/web/http.js";

let db: Database;
let server: Server;
let base: string;
let cookie: string;
/** The fields the form route read, or "unread" when it got none back. */
let posted: string | undefined;

const routes: Route[] = [
  {
    method: "POST",
    path: /^\/form$/,
    handle: async ({ form, response }) => {
      const fields = await form();
      if (fields === undefined) {
        posted = "unread";
        return;
      }
      posted = fields.get("text") ?? "";
      response.writeHead(204).end();
    },
  },
  {
    method: "GET",
    path: /^\/missing$/,
    handle: ({ notFound }) => {
      notFound("No such thing", "There is no <em>thing</em> here.", {
        section: "/work",
        crumbs: [["Work", "/work"], ["Not found"]],
      });
    },
  },
  {
    method: "GET",
    path: /^\/down$/,
    handle: ({ storeDown }) => {
      storeDown("Task", { heading: "Task 7", section: "/work" });
    },
  },
  {
    method: "GET",
    path: /^\/reads$/,
    handle: ({ store, render }) => {
      const kept = store.value("a number", () => 7, 0);
      const lost = store.value(
        "a broken read",
        (): number => {
          throw new Error("disk gone");
        },
        -1,
      );
      render("Reads", `${store.banner}<p>${String(kept)} ${String(lost)}</p>`, {
        lede: "Two reads.",
      });
    },
  },
  {
    method: "GET",
    path: /^\/clean$/,
    handle: ({ store, render }) => {
      const kept = store.read("a number", () => 7);
      render("Clean", `${store.banner}<p>${kept.ok ? String(kept.value) : ""}</p>`, {
        status: 202,
      });
    },
  },
];

beforeAll(async () => {
  db = openStore(":memory:");
  cookie = `${SESSION_COOKIE}=${new Sessions(db).create()}`;
  server = createDashboardServer({ db, instanceId: "test", routes });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

async function get(path: string): Promise<{ status: number; html: string }> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  return { status: response.status, html: await response.text() };
}

function post(body: string): Promise<Response> {
  return fetch(`${base}/form`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

describe("reading a form", () => {
  it("hands the route the fields of a form up to the size limit", async () => {
    posted = undefined;
    const response = await post(`text=${"x".repeat(MAX_FORM_BYTES - 5)}`);

    expect(response.status).toBe(204);
    expect(posted).toHaveLength(MAX_FORM_BYTES - 5);
  });

  it("answers a larger form with the too-large page and hands the route nothing", async () => {
    posted = undefined;
    const response = await post(`text=${"x".repeat(MAX_FORM_BYTES)}`);
    const html = await response.text();

    expect(response.status).toBe(413);
    expect(posted).toBe("unread");
    expect(html).toContain("<title>Too large - Hephaestus</title>");
    expect(html).toContain("The form is too large to read, so nothing was changed.");
    expect(html).toContain('<aside class="side"');
  });
});

describe("rendering a page", () => {
  it("answers not found with the message under the page heading", async () => {
    const { status, html } = await get("/missing");

    expect(status).toBe(404);
    expect(html).toContain("<title>No such thing - Hephaestus</title>");
    expect(html).toContain(
      '<h1 id="page-title">No such thing</h1></div></div><p class="empty">There is no <em>thing</em> here.</p>',
    );
    expect(html).toContain('<a href="/work" aria-current="page">');
    expect(html).toContain('<nav class="crumbs" aria-label="Breadcrumb">');
  });

  it("answers store-down with the store banner under its own heading", async () => {
    const { status, html } = await get("/down");

    expect(status).toBe(503);
    expect(html).toContain("<title>Task - Hephaestus</title>");
    expect(html).toContain('<h1 id="page-title">Task 7</h1>');
    expect(html).toContain("Hephaestus could not read its store");
  });

  it("answers a path no route has with the not-found page", async () => {
    const { status, html } = await get("/nowhere");

    expect(status).toBe(404);
    expect(html).toContain('This page does not exist. <a href="/">Back to home</a>');
  });
});

describe("store reads", () => {
  it("shows the store banner and the fallback once a read fails", async () => {
    const { status, html } = await get("/reads");

    expect(status).toBe(200);
    expect(html).toContain('<p class="sub">Two reads.</p>');
    expect(html).toContain("Hephaestus could not read its store");
    expect(html).toContain("<p>7 -1</p>");
  });

  it("shows no banner when every read works", async () => {
    const { status, html } = await get("/clean");

    expect(status).toBe(202);
    expect(html).not.toContain("Hephaestus could not read its store");
    expect(html).toContain("<p>7</p>");
  });
});

describe("static assets", () => {
  it.each([...ASSETS].map(([path, asset]) => [path, asset.contentType]))(
    "serves %s from the asset list without a session",
    async (path, contentType) => {
      const response = await fetch(`${base}${path}`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    },
  );

  it("answers a HEAD for an asset without a body", async () => {
    const response = await fetch(`${base}/assets/live.js`, { method: "HEAD" });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });
});
