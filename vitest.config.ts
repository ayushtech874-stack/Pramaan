import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "**/e2e/**"],
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 20_000,
  },
});
