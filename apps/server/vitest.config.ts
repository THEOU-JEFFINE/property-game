import { defineConfig } from "vitest/config";
// Each test boots a real server; run files serially so ports and the matchmaker stay isolated.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 } });
