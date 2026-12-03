import type { IncomingMessage, ServerResponse } from "node:http";
import { STORE_ERROR, read, type Read } from "./factory.js";
import { callout, empty, layout, pageHead, projectPicker, type Shell } from "./html.js";
import {
  HTML,
  MAX_FORM_BYTES,
  readBody,
  send,
  type PageOptions,
  type RouteContext,
  type StoreReads,
} from "./http.js";

class Reads implements StoreReads {
  failed = false;

  // Arrow fields, so a read handed on as a function keeps its collector.
  read = <T>(what: string, run: () => T): Read<T> => {
    const result = read(what, run);
    if (!result.ok) this.failed = true;
    return result;
  };

  value = <T>(what: string, run: () => T, fallback: T): T => {
    const result = this.read(what, run);
    return result.ok ? result.value : fallback;
  };

  get banner(): string {
    return this.failed ? STORE_ERROR : "";
  }
}

const TOO_LARGE = callout(
  "err",
  "Too large",
  "The form is too large to read, so nothing was changed. Go back in your browser to get what you typed.",
);

/**
 * The context a route handles a request with. `shell` reads the sidebar's
 * state; it is called at most once, and only when a page is rendered, so a
 * route that only redirects never reads the store for it.
 */
export function routeContext(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  params: string[],
  shell: () => Shell | undefined,
): RouteContext {
  let shown: Shell | undefined;
  let asked = false;
  const store = new Reads();
  const context: RouteContext = {
    request,
    response,
    url,
    params,
    store,
    get shell() {
      if (!asked) {
        shown = shell();
        asked = true;
      }
      return shown;
    },
    render: (title, body, options: PageOptions = {}) => {
      const {
        status = 200,
        heading,
        headingHtml,
        picker,
        lede,
        actions,
        ...layoutOptions
      } = options;
      const head = pageHead({
        title: heading ?? title,
        ...(headingHtml === undefined ? {} : { titleHtml: headingHtml }),
        ...(picker === true ? { scope: projectPicker(context.shell) } : {}),
        ...(lede === undefined ? {} : { lede }),
        ...(actions === undefined ? {} : { actions }),
      });
      send(
        response,
        status,
        HTML,
        layout(title, `${head}${body}`, { ...layoutOptions, shell: context.shell }),
      );
    },
    notFound: (title, message, options = {}) => {
      context.render(title, empty(message), { status: 404, ...options });
    },
    storeDown: (title, options = {}) => {
      context.render(title, STORE_ERROR, { status: 503, ...options });
    },
    form: async () => {
      const body = await readBody(request, MAX_FORM_BYTES);
      if (body !== undefined) return new URLSearchParams(body);
      context.render("Too large", TOO_LARGE, { status: 413 });
      return undefined;
    },
  };
  return context;
}
