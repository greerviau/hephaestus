import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDashboardCertificate } from "../src/tls.js";

/** The folder holding the test CA and certificate. */
export const TEST_TLS_DIR = join(mkdtempSync(join(tmpdir(), "hephaestus-tls-")), "tls");

/** A certificate for test dashboards on loopback; test/setup.ts makes fetch trust its CA. */
export const TEST_TLS = ensureDashboardCertificate(TEST_TLS_DIR, ["localhost", "127.0.0.1"]);
