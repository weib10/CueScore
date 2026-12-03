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

// The folder flow changes library/folders.json, which the whole library shares: two runs at once
// would see each other's folders (and a reorder of a list that just changed is refused). So it is
// left out of the normal projects and runs in its own "folders-<browser>-<viewport>" projects, each
// depending on the one before, so they run one after another. The first one waits for all the normal
// projects: those only read folders, but their layout checks (BUG-4 measures every card) would see the
// row grow if the flow's folder appeared mid-test. The cost: a failure in a normal project skips the
// folder flow, and asking for a folders-* project alone runs the normal projects first.
const FOLDER_FLOW = /folders-flow\.spec\.ts$/;

// Project names are "<browser>-<viewport>", e.g. "webkit-phone"; e2e/knownIssues.ts uses them.
const combinations = Object.entries(browsers).flatMap(([browser, device]) => (
  Object.entries(viewports).map(([name, view]) => ({ name: `${browser}-${name}`, use: { ...device, ...view } }))
));
const projects: Project[] = [
  ...combinations.map((combination) => ({ ...combination, testIgnore: FOLDER_FLOW })),
  ...combinations.map((combination, index) => ({
    ...combination,
    name: `folders-${combination.name}`,
    testMatch: FOLDER_FLOW,
    dependencies: index > 0 ? [`folders-${combinations[index - 1].name}`] : combinations.map((first) => first.name),
  })),
];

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
