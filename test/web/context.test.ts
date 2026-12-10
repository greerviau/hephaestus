import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sessions } from "../../src/auth.js";
import { SESSION_COOKIE, createDashboardServer } from "../../src/server.js";
import { type Database, openStore } from "../../src/store.js";
import { ASSETS } from "../../src/web/assets.js";
import { MAX_FORM_BYTES, contentTag, redirect, type Route } from "../../src/web/http.js";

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
    method: "POST",
    path: /^\/moved$/,
    handle: ({ response }) => {
      redirect(response, "/clean");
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

/** A raw GET, so the test sees the bytes on the wire rather than what fetch decodes. */
function raw(
  path: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    request(`${base}${path}`, { headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      });
    })
      .on("error", reject)
      .end();
  });
}

describe("compression", () => {
  it("sends a page gzipped to a browser that takes gzip, and plain to one that does not", async () => {
    const zipped = await raw("/clean", { cookie, "accept-encoding": "gzip, deflate, br" });
    const plain = await raw("/clean", { cookie });
    const refused = await raw("/clean", { cookie, "accept-encoding": "br, gzip;q=0" });

    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.headers.vary).toBe("accept-encoding");
    expect(gunzipSync(zipped.body).toString()).toBe(plain.body.toString());
    expect(zipped.body.length).toBeLessThan(plain.body.length / 2);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toContain("<html");
    expect(refused.headers["content-encoding"]).toBeUndefined();
  });

  it("sends an image as it is, since it is compressed already", async () => {
    const response = await raw("/assets/brand/favicon-32.png", { "accept-encoding": "gzip" });

    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
  });

  it("gives an asset's gzip copy an ETag of its own, and answers each tag in its own encoding", async () => {
    const zipped = await raw("/assets/app.css", { "accept-encoding": "gzip" });
    const plain = await raw("/assets/app.css", {});
    const zipTag = String(zipped.headers.etag);

    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(zipped.body).toString()).toBe(plain.body.toString());
    expect(zipTag).not.toBe(String(plain.headers.etag));
    expect(
      (await raw("/assets/app.css", { "accept-encoding": "gzip", "if-none-match": zipTag })).status,
    ).toBe(304);
    expect((await raw("/assets/app.css", { "if-none-match": zipTag })).status).toBe(200);
  });
});

describe("asset caching", () => {
  const path = "/assets/live.js";

  async function tagOf(assetPath: string): Promise<string> {
    const response = await fetch(`${base}${assetPath}`);
    const tag = response.headers.get("etag");
    expect(tag).not.toBeNull();
    return tag ?? "";
  }

  it("serves scripts and the stylesheet with an ETag the browser revalidates", async () => {
    for (const [assetPath, asset] of ASSETS) {
      if (asset.image === true) continue;
      const response = await fetch(`${base}${assetPath}`);

      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("etag")).toMatch(/^"[A-Za-z0-9_-]+"$/);
    }
  });

  it("answers a request that names the asset's ETag with 304 and no body", async () => {
    const tag = await tagOf(path);
    const response = await fetch(`${base}${path}`, { headers: { "if-none-match": tag } });

    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    expect(response.headers.get("etag")).toBe(tag);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("answers 304 when the ETag is weak or one of a list", async () => {
    const tag = await tagOf(path);

    for (const header of [`W/${tag}`, `"other", ${tag}`, "*"]) {
      const response = await fetch(`${base}${path}`, { headers: { "if-none-match": header } });
      expect(response.status).toBe(304);
    }
  });

  it("sends the body again when the ETag is stale", async () => {
    const response = await fetch(`${base}${path}`, {
      headers: { "if-none-match": '"stale", W/"older"' },
    });

    expect(response.status).toBe(200);
    expect((await response.text()).length).toBeGreaterThan(0);
  });

  it("gives each asset an ETag of its own content", async () => {
    expect(await tagOf(path)).not.toBe(await tagOf("/assets/pending.js"));
    expect(contentTag("a")).toBe(contentTag(Buffer.from("a")));
    expect(contentTag("a")).not.toBe(contentTag("b"));
  });

  it("keeps pages and redirects out of the cache", async () => {
    const page = await fetch(`${base}/clean`, { headers: { cookie } });
    const moved = await fetch(`${base}/moved`, {
      method: "POST",
      headers: { cookie, origin: base },
      redirect: "manual",
    });

    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("etag")).toBeNull();
    expect(moved.status).toBe(303);
    expect(moved.headers.get("cache-control")).toBe("no-store");
  });
});
