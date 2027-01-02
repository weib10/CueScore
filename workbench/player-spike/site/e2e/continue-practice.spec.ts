import type { Page } from "@playwright/test";
import { backToLibrary, chooseWholePage, drawer, expect, isTouchProject, openDrawerTab, openLibrary, openSong, songCard, songSection, songWithPages, test, visiblePlayButton } from "./fixtures";

// What a device remembers of the last practice: the song comes first in its group, and opens at the measure it was left at.

const song = () => songWithPages(3);
const current = (page: Page) => page.locator(".pdf-page-slot:not([hidden]) .measure-hotspot.is-current");
const bar = (page: Page, number: number) => page.locator(`.pdf-page-slot:not([hidden]) .measure-hotspot[aria-label="跳到第 ${number} 小節"]`);
const firstPractising = (page: Page) => songSection(page, "practicing").locator("article.song-card").first();

async function playAndPause(page: Page) {
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜");
}

/** Open the song again: openSong waits for page 1, and it may open further on. */
async function reopen(page: Page) {
  await songCard(page, song()).locator(".song-row-open").click();
  await expect(current(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  // Safari on the iPad does not follow a card that moves (scroll anchoring), and Chromium does: switch that off.
  await page.addInitScript(() => addEventListener("DOMContentLoaded", () => {
    document.head.append(Object.assign(document.createElement("style"), { textContent: "* { overflow-anchor: none !important; }" }));
  }));
  await chooseWholePage(page, song());
  await openLibrary(page);
  test.skip(!await page.evaluate(() => typeof window.AudioContext === "function"), "this browser build has no Web Audio, so nothing can play");
});

test("a song that was played comes first in its group and opens at the measure it was left at", async ({ page }) => {
  await expect(firstPractising(page), "the test song starts further down").not.toHaveAttribute("data-song-id", song().id);

  // Only looking changes nothing.
  await openSong(page, song());
  await bar(page, 5).click();
  await backToLibrary(page);
  await expect(firstPractising(page)).not.toHaveAttribute("data-song-id", song().id);
  await openSong(page, song());
  await expect(current(page)).toHaveAttribute("aria-label", "跳到第 1 小節");

  await page.keyboard.press("PageDown");
  await expect(page.locator(".page-turn-pill")).toHaveText("2 / 3");
  await bar(page, 13).click();
  await playAndPause(page);
  const left = await current(page).getAttribute("aria-label");
  await backToLibrary(page);
  await expect(firstPractising(page)).toHaveAttribute("data-song-id", song().id);
  await expect(firstPractising(page), "and is on the screen").toBeInViewport({ ratio: .9 });

  await page.reload();
  await expect(firstPractising(page), "also after the library is loaded again").toHaveAttribute("data-song-id", song().id);

  await reopen(page);
  await expect(current(page), "on its own page, with nothing playing").toHaveAttribute("aria-label", left!);
  await expect(current(page)).toBeInViewport();
  await expect(page.locator(".page-turn-pill")).toHaveText("2 / 3");
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜");

  await page.reload();
  await expect(current(page), "also after a reload").toHaveAttribute("aria-label", left!);
  await backToLibrary(page);
  await expect(firstPractising(page)).toHaveAttribute("data-song-id", song().id);
});

test("with the switch off songs open at the start; the place is kept for when it is on again", async ({ page }, testInfo) => {
  const flip = async () => {
    if (isTouchProject(testInfo)) {
      await page.locator(".score-menu-button").click();
      const menu = page.getByRole("dialog", { name: "譜面設定" });
      await menu.getByRole("switch", { name: "記住上次小節" }).click();
      const on = await menu.getByRole("switch", { name: "記住上次小節" }).isChecked();
      await menu.getByText("完成").click();
      await openDrawerTab(page, "練習與譜面");
      await expect(drawer(page).getByRole("switch", { name: "記住上次小節" }), "the drawer shows the same").toBeChecked({ checked: on });
      await page.keyboard.press("Escape");
      return on;
    }
    const button = drawer(page).getByRole("button", { name: /記住上次小節/ });
    await button.click();
    return await button.getAttribute("aria-pressed") === "true";
  };
  await openSong(page, song());
  await bar(page, 5).click();
  await playAndPause(page);
  const left = await current(page).getAttribute("aria-label");
  expect(await flip(), "it was on").toBe(false);
  await backToLibrary(page);
  await openSong(page, song());
  await expect(current(page)).toHaveAttribute("aria-label", "跳到第 1 小節");
  expect(await flip()).toBe(true);
  await backToLibrary(page);
  await openSong(page, song());
  await expect(current(page)).toHaveAttribute("aria-label", left!);
});

test("a song played to its end opens at the start", async ({ page }) => {
  await openSong(page, song());
  await page.getByRole("slider", { name: "樂譜播放位置", includeHidden: true }).evaluate((input: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, String(Number(input.max) - 1));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(current(page)).not.toHaveAttribute("aria-label", "跳到第 1 小節");
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜", { timeout: 15_000 });
  await backToLibrary(page);
  await openSong(page, song());
  await expect(current(page)).toHaveAttribute("aria-label", "跳到第 1 小節");
});
