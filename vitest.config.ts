import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    restoreMocks: true,
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "text"],
      include: ["src/**/*.ts"],
      exclude: [
        // Only wires the real services together; the smoke test in the README covers it.
        "src/server.ts",
        "src/**/*.d.ts",
        // Needs a real MongoDB. tests/stores.contract.test.ts runs against it when
        // MONGO_TEST_URI is set; without a database it cannot be measured here.
        "src/stores/mongo.ts",
        "src/stores/index.ts",
      ],
      thresholds: { statements: 90, branches: 80, functions: 85, lines: 90 },
    },
  },
});
