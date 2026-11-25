import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/bin.ts", "src/**/index.ts"],
      reporter: ["text-summary", "text"],
      thresholds: { lines: 90, functions: 90, statements: 90, branches: 85 },
    },
  },
});
