import { afterAll, afterEach } from "vitest";
import { failOnViolations, installSuiteGuard } from "./query-plan-guard.js";

const guard = installSuiteGuard();

// Failing in a hook, not in prepare, keeps code that catches store errors from hiding the scan.
afterEach(() => {
  failOnViolations(guard);
});

afterAll(() => {
  guard.uninstall();
});
