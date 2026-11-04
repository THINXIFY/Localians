import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";
import { FIDELITY_PORTS } from "./tests/fidelity/ports";

/**
 * Preview fidelity: the same realistic apps opened on localhost and through a real Localians tunnel (gateway with
 * production default limits + CLI agent), compared request by request in Chromium. No database needed.
 *   npx playwright test -c playwright.fidelity.config.ts
 */
export default defineConfig({
  testDir: "tests/fidelity",
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: {
      executablePath: base.use?.launchOptions?.executablePath,
      // Visitors open http://<label>.preview.test:<gateway port>; resolve it to this machine.
      args: ["--host-resolver-rules=MAP *.preview.test 127.0.0.1"],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // The documented setup: the preview domain in allowedDevOrigins.
      command: `npx next dev tests/fidelity/apps/next -p ${FIDELITY_PORTS.next}`,
      url: `http://localhost:${FIDELITY_PORTS.next}/api/items`,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      env: { LOCALIANS_FIDELITY_ALLOWED_DEV_ORIGINS: "*.preview.test" },
    },
    {
      // A stock next.config, as most developers have it: the CLI must say what to change. Separate build directory,
      // since two dev servers can't share one .next folder.
      command: `npx next dev tests/fidelity/apps/next -p ${FIDELITY_PORTS.nextStock}`,
      url: `http://localhost:${FIDELITY_PORTS.nextStock}/api/items`,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      env: { LOCALIANS_FIDELITY_DIST_DIR: ".next-stock" },
    },
    {
      command: "npx vite tests/fidelity/apps/vite",
      url: `http://localhost:${FIDELITY_PORTS.vite}/`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { FIDELITY_VITE_PORT: String(FIDELITY_PORTS.vite) },
    },
    {
      command: "node tests/fidelity/apps/node/server.mjs",
      url: `http://127.0.0.1:${FIDELITY_PORTS.node}/api/items`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { PORT: String(FIDELITY_PORTS.node) },
    },
  ],
});
