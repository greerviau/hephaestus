import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDashboardCertificate } from "../src/tls.js";

/** A certificate for test dashboards on loopback; test/setup.ts makes fetch trust its CA. */
export const TEST_TLS = ensureDashboardCertificate(
  join(mkdtempSync(join(tmpdir(), "hephaestus-tls-")), "tls"),
  ["localhost", "127.0.0.1"],
);
