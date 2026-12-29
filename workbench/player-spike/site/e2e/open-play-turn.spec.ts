import type { Page } from "@playwright/test";
import {
  chooseWholePage, expect, expectKnownIssue, expectPageImageLoaded, horizontalScrollers, isTouchProject,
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

/** What follows playback: the line on the score (and the measure it is in), the clock and the slider. */
const playhead = (page: Page) => page.evaluate(() => {
  const line = document.querySelector<HTMLElement>(".measure-hotspot.is-current .playhead-line");
  return {
    line: line ? `${line.parentElement?.dataset.measureId} ${line.style.left}` : "none",
    clock: document.querySelector(".time-readout strong")?.textContent,
    beat: Number(document.querySelector<HTMLInputElement>(".timeline-slider")?.value),
  };
});

for (const view of ["original", "recognized"] as const) {
  test(`playing moves the line on the ${view} score, the clock and the slider, and pausing stops them`, async ({ page }, testInfo) => {
    test.skip(view === "recognized" && isTouchProject(testInfo), "the desktop toolbar switches to it; the iPad and phone do it in the 譜面 menu");
    await openSong(page, songWithPages(3), view === "recognized" ? { path: "/?dev=1" } : undefined);
    const hasWebAudio = await page.evaluate(() => typeof window.AudioContext === "function");
    test.skip(!hasWebAudio, "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
    if (view === "recognized") {
      await page.getByRole("group", { name: "樂譜來源切換", exact: true }).getByRole("button", { name: "辨識樂譜", exact: true }).click();
      await expect(page.locator(".recognized-score-document .playhead-line")).toBeAttached();
    }
    const start = await playhead(page);
    expect(start.beat).toBe(0);
    const playButton = visiblePlayButton(page);
    await playButton.click();
    await expect(playButton).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
    await expect.poll(async () => (await playhead(page)).beat, { message: "the slider" }).toBeGreaterThan(2.5);
    const later = await playhead(page);
    expect(later.line).not.toBe(start.line);
    expect(later.clock).not.toBe(start.clock);
    await playButton.click();
    await expect(playButton).toHaveAttribute("aria-label", "播放樂譜");
    const paused = await playhead(page);
    await page.waitForTimeout(300);
    expect(await playhead(page)).toEqual(paused);
  });
}

test("next page shows page 2", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "page-turn");
  const song = songWithPages(3);
  await chooseWholePage(page, song);
  await openSong(page, song);
  const pager = page.getByRole("navigation", { name: "分頁切換" });
  await expect(pager).toContainText(`第 1 / ${song.pages} 頁`);
  const phone = testInfo.project.name.endsWith("-phone");
  await expect(page.locator(".pager-host .page-turn-bar")).toHaveCount(phone ? 0 : 1);
  await expect(pager.getByRole("button", { name: "上一頁" })).toBeDisabled();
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
