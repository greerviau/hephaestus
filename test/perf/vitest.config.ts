import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/perf/**/*.perf.ts"],
    setupFiles: ["test/setup.ts"],
    // The report is the output, so vitest shows the test's console lines.
    silent: false,
  },
});
