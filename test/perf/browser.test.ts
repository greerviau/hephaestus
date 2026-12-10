import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserTimings, loadTiming } from "./browser.js";

describe("load timing", () => {
  it("takes time to interactive from the last long task when it ends after DOMContentLoaded", () => {
    expect(loadTiming({ domContentLoaded: 300, load: 320, longTaskEnds: [250, 900, 610] })).toEqual(
      { domContentLoaded: 300, load: 320, interactive: 900 },
    );
  });

  it("takes time to interactive from DOMContentLoaded when no long task ends later", () => {
    expect(loadTiming({ domContentLoaded: 300, load: 320, longTaskEnds: [] })).toEqual({
      domContentLoaded: 300,
      load: 320,
      interactive: 300,
    });
    expect(loadTiming({ domContentLoaded: 300, load: 320, longTaskEnds: [120] }).interactive).toBe(
      300,
    );
  });
});

const chrome = process.env.PERF_CHROME ?? "";

// Needs a Chrome binary, which CI does not have; PERF_CHROME names one.
describe.skipIf(chrome === "")("browser timings", () => {
  /** Milliseconds after the load event the page starts blocking its main thread, and for how long. */
  const DELAY_MS = 200;
  const BUSY_MS = 600;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const busy =
        request.url === "/busy"
          ? `<script>addEventListener("load", function () { setTimeout(function () {
  var s = performance.now(); while (performance.now() - s < ${String(BUSY_MS)}) {}
}, ${String(DELAY_MS)}); });</script>`
          : "";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>t</title><p>page</p>${busy}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it(
    "ends time to interactive after a long task that runs after load",
    { timeout: 60_000 },
    async () => {
      const [busy, quiet] = await browserTimings({
        chrome,
        base,
        cookie: "perf=1",
        paths: ["/busy", "/quiet"],
        runs: 1,
      });

      expect(busy?.path).toBe("/busy");
      expect((busy?.interactive ?? 0) - (busy?.load ?? 0)).toBeGreaterThanOrEqual(
        DELAY_MS + BUSY_MS - 50,
      );
      expect(quiet?.path).toBe("/quiet");
      expect(quiet?.load).toBeGreaterThan(0);
      expect(quiet?.interactive).toBe(quiet?.domContentLoaded);
    },
  );
});
