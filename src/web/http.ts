import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { MAX_CONFIG_BYTES } from "../config/document.js";
import type { LayoutOptions, Shell } from "./html.js";
import type { Read } from "./factory.js";

export const HTML = "text/html; charset=utf-8";

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; form-action 'self'",
};

/** A body smaller than this fits in one packet anyway, so gzip would only cost time. */
const GZIP_MIN_BYTES = 1024;

/** Whether the request's Accept-Encoding takes gzip, with no `q=0` turning it down. */
function takesGzip(request: Pick<IncomingMessage, "headers"> | undefined): boolean {
  const header = request?.headers["accept-encoding"];
  if (header === undefined) return false;
  return header.split(",").some((part) => {
    const [name = "", ...params] = part.split(";").map((piece) => piece.trim().toLowerCase());
    const weight = params.find((param) => param.startsWith("q="));
    return name === "gzip" && (weight === undefined || Number(weight.slice(2)) > 0);
  });
}

/**
 * Sends a response. A body of a kilobyte or more goes gzipped to a browser that
 * takes gzip, which shrinks a dashboard page several times over.
 */
export function send(
  response: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
): void {
  const gzip = Buffer.byteLength(body) >= GZIP_MIN_BYTES && takesGzip(response.req);
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    vary: "accept-encoding",
    ...(gzip ? { "content-encoding": "gzip" } : {}),
    ...SECURITY_HEADERS,
  });
  response.end(gzip ? gzipSync(body) : body);
}

/** A strong ETag made from a hash of `body`'s bytes. */
export function contentTag(body: string | Buffer): string {
  return `"${createHash("sha256").update(body).digest("base64url")}"`;
}

/** Whether an If-None-Match header names `etag`, compared weakly as a GET's check is. */
function namesTag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);
}

/** A body with its ETag, as sent in one encoding. */
interface Variant {
  body: string | Buffer;
  etag: string;
}

/** A fixed body as sent plain and, when it is worth compressing, gzipped. */
export interface Encoded {
  plain: Variant;
  gzip?: Variant;
}

/** Both encodings of a fixed body, each with its own ETag, made once for every request to share. */
export function encodings(body: string | Buffer, compress: boolean): Encoded {
  const plain = { body, etag: contentTag(body) };
  if (!compress || Buffer.byteLength(body) < GZIP_MIN_BYTES) return { plain };
  const gzipped = gzipSync(body);
  return { plain, gzip: { body: gzipped, etag: contentTag(gzipped) } };
}

/**
 * A script or stylesheet, gzipped to a browser that takes gzip. The browser
 * keeps it but asks again on each use, so a new build's asset shows at once,
 * and a request that still holds the sent encoding's ETag gets 304 with no body.
 */
export function sendAsset(
  request: Pick<IncomingMessage, "method" | "headers">,
  response: ServerResponse,
  contentType: string,
  served: Encoded,
): void {
  const gzip = served.gzip !== undefined && takesGzip(request) ? served.gzip : undefined;
  const { body, etag } = gzip ?? served.plain;
  const headers = {
    "cache-control": "no-cache",
    etag,
    vary: "accept-encoding",
    ...(gzip === undefined ? {} : { "content-encoding": "gzip" }),
    ...SECURITY_HEADERS,
  };
  if (namesTag(request.headers["if-none-match"], etag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  response.writeHead(200, { ...headers, "content-type": contentType });
  response.end(request.method === "HEAD" ? undefined : body);
}

/**
 * An image the dashboard serves, such as a screenshot from a PR. `cache` is
 * the Cache-Control value: an image that does not change can be kept by the
 * browser, so the task page's reloads do not fetch it again.
 */
export function sendImage(
  response: ServerResponse,
  contentType: string,
  data: Buffer | string,
  cache: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(200, {
    ...headers,
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(data)),
    "cache-control": cache,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  response.end(data);
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  send(response, status, "application/json", JSON.stringify(body));
}

export function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location, "cache-control": "no-store" });
  response.end();
}

/**
 * The size every dashboard form is read up to. The config editor's form is the
 * largest: form encoding at most triples a config's UTF-8 bytes, and the rest
 * of the form fits in the margin.
 */
export const MAX_FORM_BYTES = 3 * MAX_CONFIG_BYTES + 64 * 1024;

/** Reads a request body up to `limit` bytes, or returns undefined when it is larger. */
export async function readBody(
  request: IncomingMessage,
  limit: number,
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The value of the request cookie `name`, still encoded, or undefined when it was not sent. */
export function cookie(
  request: Pick<IncomingMessage, "headers">,
  name: string,
): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** How a page renders: the sidebar options, plus its status and the heading over its body. */
export interface PageOptions extends Omit<LayoutOptions, "shell"> {
  /** 200 when absent. */
  status?: number;
  /** The h1, when it differs from the title in the browser tab. */
  heading?: string;
  /** Safe HTML for the h1 in place of `heading`, such as a title that leads with a link. */
  headingHtml?: string;
  /** Shows the project picker beside the heading, on the pages it filters. */
  picker?: boolean;
  /** Safe HTML under the heading. */
  lede?: string;
  /** Safe HTML at the right of the heading, such as buttons. */
  actions?: string;
}

/**
 * The store reads one request makes. Each read that fails is logged and
 * counted, and `banner` then holds the error banner for the page.
 */
export interface StoreReads {
  /** Runs a read; a failure is logged and comes back as not ok. */
  read: <T>(what: string, run: () => T) => Read<T>;
  /** Runs a read; a failure is logged and comes back as `fallback`. */
  value: <T>(what: string, run: () => T, fallback: T) => T;
  /** Whether any read so far failed. */
  readonly failed: boolean;
  /** The store error banner when a read failed, or nothing. */
  readonly banner: string;
}

export interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  /** Capture groups from the route's path pattern. */
  params: string[];
  url: URL;
  /**
   * What the sidebar shows. It is read from the store when first asked for.
   * Undefined when the server was given no source.
   */
  readonly shell: Shell | undefined;
  /** The store reads of this request, with the banner for any that failed. */
  readonly store: StoreReads;
  /** Sends a page with the sidebar: `body` is safe HTML under the page's heading. */
  render: (title: string, body: string, options?: PageOptions) => void;
  /** Sends a 404 page whose body is `message`, safe HTML that says what is missing. */
  notFound: (title: string, message: string, options?: PageOptions) => void;
  /** Sends a 503 page that says the store could not be read. */
  storeDown: (title: string, options?: PageOptions) => void;
  /**
   * A posted form's fields, read up to MAX_FORM_BYTES. A larger form gets a
   * 413 page and undefined, so the caller only returns.
   */
  form: () => Promise<URLSearchParams | undefined>;
}

/** Reads what the sidebar shows for one request. */
export type ShellSource = (request: IncomingMessage, url: URL) => Shell;

/** A dashboard route. Every route sits behind the session check. */
export interface Route {
  method: "GET" | "POST";
  path: RegExp;
  handle: (context: RouteContext) => void | Promise<void>;
}
