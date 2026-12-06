import { readFileSync } from "node:fs";
import { tlsFiles } from "../src/tls.js";

/** The folder test/global-setup.ts made the test CA and certificate in. */
export const TEST_TLS_DIR = process.env.HEPHAESTUS_TEST_TLS_DIR ?? "";

const files = tlsFiles(TEST_TLS_DIR);

/** The certificate for test dashboards on loopback, from the CA every test worker trusts. */
export const TEST_TLS = {
  key: readFileSync(files.key, "utf8"),
  cert: readFileSync(files.cert, "utf8"),
  ca: readFileSync(files.ca, "utf8"),
};
