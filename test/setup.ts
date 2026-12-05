import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, afterEach } from "vitest";
import { failOnViolations, installSuiteGuard } from "./query-plan-guard.js";
import { TEST_TLS } from "./tls.js";

// Test dashboards serve HTTPS with the test CA, and fetch checks their certificate like a browser.
setDefaultCACertificates([...getCACertificates("default"), TEST_TLS.ca]);

const guard = installSuiteGuard();

// Failing in a hook, not in prepare, keeps code that catches store errors from hiding the scan.
afterEach(() => {
  failOnViolations(guard);
});

afterAll(() => {
  guard.uninstall();
});
