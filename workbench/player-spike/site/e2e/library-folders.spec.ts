import type { Page } from "@playwright/test";
import {
  expect, expectKnownIssue, fixtureFolder, folderButton, openLibrary, practicePill, scratchSong, serverSong, songCard,
  songWithPages, test, type FixtureSong,
} from "./fixtures";

// The folder row, the search and BUG-4, in every project. Nothing here changes folders.json:
// the synthetic folders are only read (the "folders-*" projects own the writing flow, see
// folders-flow.spec.ts). The BUG-4 check writes only its project's own "hold-still" song,
// which sits in the synthetic folder 合奏 A and is never deleted by any test.

const searchBox = (page: Page) => page.getByRole("searchbox", { name: "搜尋曲名" });
const cardTitles = (page: Page) => page.locator("article.song-card:not(.empty-card) h3").allTextContents();

test("the folder row lists the synthetic folders with their song counts and filters the cards", async ({ page }) => {
  await openLibrary(page);
  const ensemble = fixtureFolder("合奏 A");
  const solo = fixtureFolder("獨奏");
  await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(folderButton(page, "合奏 A").locator("b")).toHaveText(String(ensemble.songs.length));
  await expect(folderButton(page, "獨奏").locator("b")).toHaveText(String(solo.songs.length));
  await expect(folderButton(page, "空資料夾").locator("b")).toHaveText("0");
  await expect(folderButton(page, "未分類")).toBeVisible();

  await folderButton(page, "獨奏").click();
  await expect(folderButton(page, "獨奏")).toHaveAttribute("aria-pressed", "true");
  expect(await cardTitles(page)).toEqual([songWithPages(1).title]);
  await expect(songCard(page, songWithPages(1)).getByRole("combobox", { name: `${songWithPages(1).title} 的資料夾` })).toHaveValue(solo.id);

  // The folder is remembered on this device.
  await page.reload();
  await expect(folderButton(page, "獨奏")).toHaveAttribute("aria-pressed", "true");
  expect(await cardTitles(page)).toEqual([songWithPages(1).title]);

  // An empty folder says how to fill it.
  await folderButton(page, "空資料夾").click();
  const empty = page.locator("article.empty-card");
  await expect(empty).toContainText("「空資料夾」目前沒有符合的曲目");
  await expect(empty).toContainText("在其他曲目卡片的「資料夾」選單選這個資料夾");
  await empty.getByRole("button", { name: "顯示全部曲目" }).click();
  await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
});

test("the search matches titles ignoring case and full-width forms, together with the folder and the pills", async ({ page }) => {
  await openLibrary(page);
  await folderButton(page, "合奏 A").click();
  // Full-width, upper case, extra spaces: still the read-only three-page etude.
  await searchBox(page).fill("ＳＹＮＴＨＥＴＩＣ　ＥＴＵＤＥ");
  expect(await cardTitles(page)).toEqual([songWithPages(3).title]);
  await expect(practicePill(page, "全部").locator("b"), "the pills count what the search finds").toHaveText("1");
  await expect(folderButton(page, "合奏 A").locator("b"), "the folder buttons count every song").toHaveText(String(fixtureFolder("合奏 A").songs.length));

  // The one-page etude is in 獨奏: not found here, found from 在全部資料夾找, search kept.
  await searchBox(page).fill("etude on one");
  const empty = page.locator("article.empty-card");
  await expect(empty).toContainText("「合奏 A」裡找不到「etude on one」");
  await empty.getByRole("button", { name: "在全部資料夾找" }).click();
  await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(searchBox(page)).toHaveValue("etude on one");
  expect(await cardTitles(page)).toEqual([songWithPages(1).title]);

  await page.getByRole("button", { name: "清除搜尋" }).click();
  await expect(searchBox(page)).toHaveValue("");
  await expect(songCard(page, songWithPages(3))).toBeVisible();
});

test("the search waits for the IME to finish composing", async ({ page }) => {
  await openLibrary(page);
  const before = await cardTitles(page);
  const box = searchBox(page);
  await box.focus();
  // What an IME does while the user picks a character: compositionstart, input events marked isComposing, compositionend.
  await box.evaluate((input: HTMLInputElement) => {
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, "ㄗ");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, data: "ㄗ", inputType: "insertCompositionText" }));
  });
  await expect(box).toHaveValue("ㄗ");
  await expect(page.locator("article.empty-card"), "no filtering mid-composition").toHaveCount(0);
  expect(await cardTitles(page)).toEqual(before);
  await box.evaluate((input: HTMLInputElement) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, "Synthetic Etude on One");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "Synthetic Etude on One" }));
  });
  await expect.poll(() => cardTitles(page)).toEqual([songWithPages(1).title]);
});

test("a device that may not write can switch folders and search, without any folder controls", async ({ page }) => {
  await page.route("**/api/songs", async (route) => {
    const response = await route.fetch();
    const body = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, canWrite: false } });
  });
  await openLibrary(page);
  await expect(page.getByRole("button", { name: "管理資料夾" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "＋ 新增樂譜" })).toHaveCount(0);
  await expect(page.locator("article.song-card select")).toHaveCount(0);
  await folderButton(page, "獨奏").click();
  const card = songCard(page, songWithPages(1));
  await expect(card.locator(".card-folder-row")).toContainText("獨奏");
  await searchBox(page).fill("nothing has this title");
  await expect(page.locator("article.empty-card")).toContainText("「獨奏」裡找不到「nothing has this title」");
});

/** Each card's box and the page height, after any busy line or toast has settled. */
async function layoutSnapshot(page: Page) {
  return page.evaluate(() => ({
    cards: Array.from(document.querySelectorAll("article.song-card")).map((card) => {
      const box = card.getBoundingClientRect();
      return `${card.querySelector("h3")?.textContent} ${Math.round(box.left)},${Math.round(box.top + window.scrollY)} ${Math.round(box.width)}×${Math.round(box.height)}`;
    }),
    scrollY: Math.round(window.scrollY),
    scrollHeight: document.documentElement.scrollHeight,
  }));
}

const statusButton = (page: Page, song: FixtureSong, label: string) => (
  songCard(page, song).getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button", { name: label, exact: true })
);

test("BUG-4: changing a card's practice status moves no card and pushes nothing; a new filter sorts again", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-holds-still");
  const song = scratchSong(testInfo, "hold-still");
  const etude = songWithPages(3);
  await openLibrary(page);
  await folderButton(page, "合奏 A").click();
  await expect(songCard(page, song)).toBeVisible();
  // Scroll the card to the middle of the screen, the way a finger reaches it.
  await songCard(page, song).evaluate((card) => window.scrollTo(0, card.getBoundingClientRect().top + window.scrollY - window.innerHeight / 3));
  await statusButton(page, song, "不練了").scrollIntoViewIfNeeded();
  const before = await layoutSnapshot(page);

  await statusButton(page, song, "不練了").click();
  await expect(statusButton(page, song, "不練了")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("archived");
  // The toast: floating, letting taps through, and gone by itself.
  const toast = page.locator(".library-toast");
  await expect(toast).toHaveClass(/\bshow\b/);
  await expect(toast).toContainText(song.title);
  expect(await toast.evaluate((element) => [getComputedStyle(element).position, getComputedStyle(element).pointerEvents])).toEqual(["fixed", "none"]);
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  expect(await layoutSnapshot(page), "card positions, scroll position and page height").toEqual(before);
  await expect(toast).not.toHaveClass(/\bshow\b/, { timeout: 6_000 });
  await expect(toast).toBeHidden();
  expect(await layoutSnapshot(page)).toEqual(before);

  // Under a pill, a card that no longer matches stays until the filter changes.
  await practicePill(page, "不練了").click();
  await expect(songCard(page, song)).toBeVisible();
  await statusButton(page, song, "練習中").scrollIntoViewIfNeeded();
  const underPill = await layoutSnapshot(page);
  await statusButton(page, song, "練習中").click();
  await expect(statusButton(page, song, "練習中")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("practicing");
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  expect(await layoutSnapshot(page), "the card stays under 不練了 for now").toEqual(underPill);

  // A new filter sorts again: back under 全部 and archived once more, the card follows the practicing etude.
  await practicePill(page, "全部").click();
  await statusButton(page, song, "不練了").click();
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("archived");
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  await folderButton(page, "全部").click();
  await folderButton(page, "合奏 A").click();
  const titles = await cardTitles(page);
  expect(titles.indexOf(song.title), "sorted after the practicing etude").toBeGreaterThan(titles.indexOf(etude.title));
});
