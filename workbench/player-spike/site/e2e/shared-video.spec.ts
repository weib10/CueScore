import type { Page, TestInfo } from "@playwright/test";
import { formatDisplayTitle } from "../app/libraryFilter";
import {
  expect, expectPageImageLoaded, isTouchProject, openDrawerTab, scratchSong, test, type FixtureSong,
} from "./fixtures";

// One recording serves a song of each instrument: pairing it with the cello's song leaves Clarinet 3's pairing alone,
// and so does unpairing it there. The real server answers; the project's own video is in the library from the start.

async function openYouTube(page: Page, testInfo: TestInfo, song: FixtureSong): Promise<void> {
  await page.goto("about:blank"); // so that the next line loads the page, and with it the server's pairings
  await page.goto(`/#song=${song.id}`);
  await expect(page.getByRole("heading", { level: 1, name: formatDisplayTitle(song.title), exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
  if (isTouchProject(testInfo)) await openDrawerTab(page, "YouTube");
}

test("one video is paired with a song of each instrument, and unpairing one keeps the other", async ({ page }, testInfo) => {
  const clarinet = scratchSong(testInfo, "shared-video");
  const cello = scratchSong(testInfo, "shared-video-cello");
  const title = `Synthetic Video - ${testInfo.project.name}`;
  // The embedded player never gets past loading: no request leaves the machine.
  await page.route("https://www.youtube.com/iframe_api", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
  const paired = page.locator(".youtube-section-toggle");
  const pair = async () => {
    await page.getByRole("combobox", { name: "選擇要配對的 YouTube 影片", exact: true }).selectOption({ label: title });
    await page.getByRole("button", { name: "配對到這份樂譜", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: `已將「${title}」配對到這份樂譜` })).toBeVisible();
    await expect(paired).toContainText("已配對 1 支");
  };

  await openYouTube(page, testInfo, clarinet);
  await pair();
  await openYouTube(page, testInfo, cello);
  await expect(paired, "the cello's song has no video yet").toContainText("尚未配對");
  await pair();
  await openYouTube(page, testInfo, clarinet);
  await expect(paired, "Clarinet 3's song still has it").toContainText("已配對 1 支");

  await openYouTube(page, testInfo, cello);
  await page.getByRole("combobox", { name: "選擇 YouTube 影片", exact: true }).selectOption({ label: title });
  await page.getByRole("button", { name: "解除配對", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: `已解除「${title}」與這份樂譜的配對` })).toBeVisible();
  await openYouTube(page, testInfo, cello);
  await expect(paired, "gone for the cello's song").toContainText("尚未配對");
  await openYouTube(page, testInfo, clarinet);
  await expect(paired, "and kept for Clarinet 3's").toContainText("已配對 1 支");
});
