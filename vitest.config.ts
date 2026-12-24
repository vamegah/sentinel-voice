import { defineConfig } from "vitest/config";

// Default test run is offline only. Live tests live under tests/live/ and run only
// when SENTINEL_LIVE_TESTS=1 is set explicitly (steering rule 40, design Testing Strategy).
const liveTestsEnabled = process.env["SENTINEL_LIVE_TESTS"] === "1";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    exclude: liveTestsEnabled ? ["node_modules/**"] : ["node_modules/**", "tests/live/**"],
    environment: "node",
    restoreMocks: true,
  },
});
