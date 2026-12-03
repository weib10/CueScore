import {
  chooseWholePage, expect, expectKnownIssue, expectPageImageLoaded, horizontalScrollers,
  openLibrary, openSong, readOnlySongs, songCard, songWithPages, test, visiblePlayButton,
} from "./fixtures";

// Library -> open the three-page song -> play / pause -> next page -> no sideways scrolling.
// Each step is its own test so an expected failure in one project cannot hide another step.

// Only the read-only songs: the scratch songs of the writing flows may already be deleted by another project.
test("library lists every read-only synthetic song", async ({ page }) => {
  await openLibrary(page);
  for (const song of readOnlySongs()) {
    await expect(songCard(page, song), song.title).toBeVisible();
  }
});

test("library has no horizontal overflow", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-no-horizontal-overflow");
  await openLibrary(page);
  expect(await horizontalScrollers(page)).toEqual([]);
});

test("opening the three-page song loads page 1", async ({ page }) => {
  const song = songWithPages(3);
  // The page turner is whole-page mode's; an iPad held sideways opens in fit width unless whole page is chosen.
  await chooseWholePage(page, song);
  await openSong(page, song);
  await expect(page.getByRole("navigation", { name: "分頁切換" })).toContainText(`第 1 / ${song.pages} 頁`);
});

test("play then pause switches the transport state", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "play-pause");
  await openSong(page, songWithPages(3));
  // Playwright's WebKit build for Windows ships without Web Audio; real iPad Safari has it.
  const hasWebAudio = await page.evaluate(() => typeof window.AudioContext === "function");
  test.skip(!hasWebAudio, "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  const playButton = visiblePlayButton(page);
  // While the instrument samples load the button reads "load then play"; it becomes "pause" once playing.
  await expect(playButton).toHaveAttribute("aria-label", /播放樂譜|開始播放/);
  await playButton.click();
  await expect(playButton).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await expect(page.locator(".audio-status")).toHaveClass(/is-ready/);
  await playButton.click();
  await expect(playButton).toHaveAttribute("aria-label", "播放樂譜");
});

test("next page shows page 2", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "page-turn");
  const song = songWithPages(3);
  await chooseWholePage(page, song);
  await openSong(page, song);
  const pager = page.getByRole("navigation", { name: "分頁切換" });
  await expect(pager).toContainText(`第 1 / ${song.pages} 頁`);
  await pager.getByRole("button", { name: "下一頁" }).click();
  await expect(pager).toContainText(`第 2 / ${song.pages} 頁`);
  await expectPageImageLoaded(page, 2);
  await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeHidden();
});

test("player has no horizontal overflow", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "player-no-horizontal-overflow");
  await openSong(page, songWithPages(3));
  expect(await horizontalScrollers(page)).toEqual([]);
});
