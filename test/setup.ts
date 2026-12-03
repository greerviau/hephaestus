import { afterAll, afterEach } from "vitest";
import { describeViolations, installQueryPlanGuard } from "./query-plan-guard.js";

const guard = installQueryPlanGuard();

// Failing in a hook, not in prepare, keeps code that catches store errors from hiding the scan.
afterEach(() => {
  const found = guard.violations.splice(0);
  if (found.length > 0) throw new Error(describeViolations(found));
});

afterAll(() => {
  guard.uninstall();
});
