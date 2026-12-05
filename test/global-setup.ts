import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDashboardCertificate, tlsFiles } from "../src/tls.js";

/**
 * Makes the test CA before the test workers start. Node reads NODE_EXTRA_CA_CERTS
 * only when a process starts, so each worker's fetch then checks test dashboards
 * against it like a browser that trusts the CA.
 */
export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), "hephaestus-tls-"));
  const dir = join(root, "tls");
  ensureDashboardCertificate(dir, ["localhost", "127.0.0.1"]);
  process.env.HEPHAESTUS_TEST_TLS_DIR = dir;
  process.env.NODE_EXTRA_CA_CERTS = tlsFiles(dir).ca;
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
}
