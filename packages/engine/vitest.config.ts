import { defineConfig } from "vitest/config";

// `pnpm --filter @game/engine coverage` is the Stage 2 gate: engine coverage above 90%.
export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // src/testing is the random-play driver and invariant checker: test helpers, not rules.
      exclude: ["src/types.ts", "src/index.ts", "src/testing/**"],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
