import { defineConfig, devices } from "@playwright/test";

const DATA_DIR = process.env.E2E_DATA_DIR ?? "./.e2e-data";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://localhost:3000", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  // Runs the production builds (`pnpm build` first).
  webServer: [
    {
      command: `rm -rf ${DATA_DIR} && DATA_DIR=${DATA_DIR} PORT=2567 LOG_LEVEL=warn node apps/server/dist/main.js`,
      url: "http://localhost:2567/healthz",
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "pnpm --filter @game/web start",
      url: "http://localhost:3000",
      reuseExistingServer: !process.env.CI,
    },
  ],
});
