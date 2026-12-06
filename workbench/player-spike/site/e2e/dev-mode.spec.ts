import type { Page } from "@playwright/test";
import { expect, openLibrary, openSongFromLibrary, songWithPages, test } from "./fixtures";

// Developer mode (?dev=1) adds debugging views. A normal visit must show none of them, mention none of
// them, and not even ask the server for what they show.

/** Every element a developer view draws carries data-dev-view. */
const devViews = (page: Page) => page.locator("[data-dev-view]");

/** Record the requests the page makes for developer-only data. */
function watchDevRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/health" || /\.before\.[^/]+$/.test(path)) seen.push(path);
  });
  return seen;
}

test.describe("build stamp", () => {
  test("developer mode names the running build in a corner of the library and the player", async ({ page }) => {
    const health = await (await page.request.get("/api/health")).json() as { appVersion: string; appCommit: string | null };
    // test-e2e.ps1 builds from a Git checkout, often with uncommitted work in it.
    expect(health.appCommit, "the build recorded its source commit").toMatch(/^[0-9a-f]{7,}(\+dirty)?$/);
    const expected = `${health.appCommit} ${health.appVersion}`;

    await openLibrary(page, "/?dev=1");
    const stamp = page.locator(".dev-build-stamp");
    await expect(stamp).toHaveText(expected);
    await expect(stamp).toHaveCSS("pointer-events", "none");
    await expect(stamp).toHaveCSS("position", "fixed");

    await openSongFromLibrary(page, songWithPages(3));
    await expect(stamp).toHaveText(expected);
    await expect(stamp).toHaveCSS("pointer-events", "none");
  });

  test("a normal visit shows no developer view and asks for no developer data", async ({ page }) => {
    const requests = watchDevRequests(page);
    await openLibrary(page);
    await openSongFromLibrary(page, songWithPages(3));
    await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeVisible();
    await expect(devViews(page)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/commit|windows-native/);
    expect(requests, "requests for developer-only data").toEqual([]);
  });
});
