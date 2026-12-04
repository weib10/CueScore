import type { Page } from "@playwright/test";
import {
  expect, expectKnownIssue, fixtureFolder, folderButton, horizontalScrollers, isTouchProject, openArchivedSection, openLibrary, openSongMenu,
  practicePill, rewriteSongsResponse, scratchSong, serverSong, songCard, songMenuButton, songSection, songWithPages, statusChip, test,
  type FixtureSong,
} from "./fixtures";

// The folder row, the search and BUG-4, in every project. Nothing here changes folders.json:
// the synthetic folders are only read (the "folders-*" projects own the writing flow, see
// folders-flow.spec.ts). The BUG-4 check writes only its project's own "hold-still" song,
// which sits in the synthetic folder 合奏 A and is never deleted by any test.

const searchBox = (page: Page) => page.getByRole("searchbox", { name: "搜尋曲名" });
const cardTitles = (page: Page) => page.locator("article.song-row h3").allTextContents();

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
  // The row names its folder; the sheet's folder menu has it selected.
  await expect(songCard(page, songWithPages(1)).locator(".song-row-meta")).toContainText("獨奏");
  const sheet = await openSongMenu(page, songWithPages(1));
  await expect(sheet.getByRole("combobox", { name: `${songWithPages(1).title} 的資料夾` })).toHaveValue(solo.id);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  // The folder is remembered on this device.
  await page.reload();
  await expect(folderButton(page, "獨奏")).toHaveAttribute("aria-pressed", "true");
  expect(await cardTitles(page)).toEqual([songWithPages(1).title]);

  // An empty folder says how to fill it.
  await folderButton(page, "空資料夾").click();
  const empty = page.locator("article.empty-card");
  await expect(empty).toContainText("「空資料夾」目前沒有符合的曲目");
  await expect(empty).toContainText("在其他曲目的「⋯」選單選這個資料夾");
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
  await expect(page.locator("article.song-row select")).toHaveCount(0);
  await folderButton(page, "獨奏").click();
  const card = songCard(page, songWithPages(1));
  await expect(card.locator(".song-row-meta")).toContainText("獨奏");
  // Nothing may be changed here: a song with nothing to look at has no ⋯ button, and one with a total score offers only that.
  // (No synthetic song has a total PDF, so the loop below finds no sheet to open; library-loading.test.mjs checks that sheet.)
  await expect(page.getByRole("button", { name: "刪除曲目" })).toHaveCount(0);
  const menus = page.locator(".song-row-more");
  for (let index = 0; index < await menus.count(); index += 1) {
    await menus.nth(index).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    await expect(sheet.locator("select, input, [role=group]"), "no management control in a read-only sheet").toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "刪除曲目" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  }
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

/** Choose a status in the song's ⋯ sheet. The sheet closes by itself, and the page must not move while it opens and closes. */
async function chooseStatus(page: Page, song: FixtureSong, label: string): Promise<void> {
  const sheet = await openSongMenu(page, song);
  await sheet.getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button", { name: label, exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(songMenuButton(page, song), "the focus goes back to the ⋯ button").toBeFocused();
}

test("BUG-4: changing a song's practice status from its ⋯ sheet moves no row and pushes nothing; a new filter sorts again", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-holds-still");
  const song = scratchSong(testInfo, "hold-still");
  const etude = songWithPages(3);
  await openLibrary(page);
  await folderButton(page, "合奏 A").click();
  await expect(songCard(page, song)).toBeVisible();
  await expect(songSection(page, "practicing").locator(songCard(page, song)), "the song starts in the 練習中 group").toBeVisible();
  await expect(statusChip(page, song), "and has no chip there").toHaveCount(0);
  // Scroll the card to the middle of the screen, the way a finger reaches it.
  await songCard(page, song).evaluate((card) => window.scrollTo(0, card.getBoundingClientRect().top + window.scrollY - window.innerHeight / 3));
  await songMenuButton(page, song).scrollIntoViewIfNeeded();
  const before = await layoutSnapshot(page);

  await chooseStatus(page, song, "不練了");
  await expect(statusChip(page, song), "the new status shows as the chip").toHaveText("不練了");
  await expect(songSection(page, "practicing").locator(songCard(page, song)), "in the group it was sorted into").toBeVisible();
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("archived");
  // The toast: floating, letting taps through, and gone by itself.
  const toast = page.locator(".library-toast");
  await expect(toast).toHaveClass(/\bshow\b/);
  await expect(toast).toContainText(song.title);
  expect(await toast.evaluate((element) => [getComputedStyle(element).position, getComputedStyle(element).pointerEvents])).toEqual(["fixed", "none"]);
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  expect(await layoutSnapshot(page), "row positions, scroll position and page height").toEqual(before);
  await expect(toast).not.toHaveClass(/\bshow\b/, { timeout: 6_000 });
  await expect(toast).toBeHidden();
  expect(await layoutSnapshot(page)).toEqual(before);

  // Under a pill, a card that no longer matches stays until the filter changes.
  await practicePill(page, "不練了").click();
  await expect(songCard(page, song)).toBeVisible();
  await expect(statusChip(page, song), "it is what the pill shows: no chip").toHaveCount(0);
  await songMenuButton(page, song).scrollIntoViewIfNeeded();
  const underPill = await layoutSnapshot(page);
  await chooseStatus(page, song, "練習中");
  await expect(statusChip(page, song), "no longer what the pill shows: a chip").toHaveText("練習中");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("practicing");
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  expect(await layoutSnapshot(page), "the row stays under 不練了 for now").toEqual(underPill);

  // A new filter sorts again: back under 全部 and archived once more, the card moves to 不練了 after the practicing etude.
  await practicePill(page, "全部").click();
  await expect(songSection(page, "practicing").locator(songCard(page, song)), "sorted again: in the 練習中 group").toBeVisible();
  await expect(statusChip(page, song)).toHaveCount(0);
  await chooseStatus(page, song, "不練了");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus).toBe("archived");
  await expect(page.locator(".busy-overlay")).toHaveCount(0);
  await expect(songSection(page, "practicing").locator(songCard(page, song)), "still in place until the filter changes").toBeVisible();
  await folderButton(page, "全部").click();
  await folderButton(page, "合奏 A").click();
  await expect(songCard(page, song), "sorted into 不練了, which is folded").toHaveCount(0);
  await openArchivedSection(page);
  await expect(songSection(page, "archived").locator(songCard(page, song))).toBeVisible();
  await expect(statusChip(page, song), "in its own group it has no chip").toHaveCount(0);
  const titles = await cardTitles(page);
  expect(titles.indexOf(song.title), "sorted after the practicing etude").toBeGreaterThan(titles.indexOf(etude.title));
});

test("with no folders there is no folder row, and 管理資料夾 sits at the right end of the filter row", async ({ page }, testInfo) => {
  // The library as it is without folders: the real songs, an empty folders object (nothing is written).
  await rewriteSongsResponse(page, (body) => { body.folders = { schemaVersion: 1, folders: [], assignments: {} }; });
  await openLibrary(page);
  await expect(page.locator(".folder-bar")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "依資料夾篩選曲目", exact: true })).toHaveCount(0);
  await expect(folderButton(page, "全部"), "no lone 全部 chip next to the status pills").toHaveCount(0);
  // The pills carry no label of their own, but the group keeps its name.
  await expect(page.locator(".filter-label")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true })).toBeVisible();

  const manage = page.locator(".filter-row").getByRole("button", { name: "管理資料夾", exact: true });
  await expect(manage).toBeVisible();
  await expect(page.getByRole("button", { name: "管理資料夾", exact: true }), "the only one").toHaveCount(1);
  const style = await manage.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { border: computed.borderTopWidth, background: computed.backgroundColor };
  });
  expect(style, "a quiet text button: no border, no fill").toEqual({ border: "0px", background: "rgba(0, 0, 0, 0)" });
  const box = (await manage.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x >= 0 && box.x + box.width <= viewport.width, "管理資料夾 is on screen").toBe(true);
  if (isTouchProject(testInfo)) expect(box.height, "a 44px tap target on the iPad and phone").toBeGreaterThanOrEqual(44);
  const pills = (await page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).boundingBox())!;
  const search = (await page.getByRole("searchbox", { name: "搜尋曲名" }).boundingBox())!;
  if (testInfo.project.name.endsWith("-phone")) {
    // The phone: the search and the button share a line, the pills take the next.
    expect(Math.abs(box.y + box.height / 2 - (search.y + search.height / 2)), "on the search's line").toBeLessThanOrEqual(8);
    expect(pills.y, "the pills below").toBeGreaterThan(search.y + search.height - 1);
  } else {
    expect(box.x, "right of the pills").toBeGreaterThanOrEqual(pills.x + pills.width - 1);
    expect(box.x + box.width, "at the right end of the row").toBeGreaterThan(search.x + search.width);
  }
  expect(await horizontalScrollers(page), "the library").toEqual([]);

  // It opens the dialog; opening and closing it writes nothing.
  const writes: string[] = [];
  page.on("request", (request) => { if (request.method() !== "GET") writes.push(request.url()); });
  await manage.click();
  const dialog = page.getByRole("dialog", { name: "我的資料夾" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes, "requests that change anything").toEqual([]);
});
