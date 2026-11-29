import { defineConfig, devices, type Project } from "@playwright/test";

// test-e2e.ps1 at the repository root builds the release, starts its server on
// 127.0.0.1 with a synthetic library and sets these variables.
const baseURL = process.env.CUESCORE_E2E_BASE_URL;
if (!baseURL) {
  throw new Error("CUESCORE_E2E_BASE_URL is not set: run the browser tests through test-e2e.ps1 at the repository root.");
}

const viewports = {
  desktop: { viewport: { width: 1440, height: 900 } },
  "ipad-landscape": { viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  "ipad-portrait": { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
};

const browsers = {
  chromium: devices["Desktop Chrome"],
  webkit: devices["Desktop Safari"],
};

// Project names are "<browser>-<viewport>", e.g. "webkit-phone"; e2e/knownIssues.ts uses them.
const projects: Project[] = Object.entries(browsers).flatMap(([browser, device]) => (
  Object.entries(viewports).map(([name, view]) => ({
    name: `${browser}-${name}`,
    use: { ...device, ...view },
  }))
));

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    locale: "zh-TW",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects,
});
