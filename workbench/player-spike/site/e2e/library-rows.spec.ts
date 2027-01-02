import type { Page, TestInfo } from "@playwright/test";
import {
  archivedToggle, backToLibrary, expect, expectPageImageLoaded, horizontalScrollers, isTouchProject, openLibrary, openSongMenu,
  rewriteSongsResponse, scratchSong, songCard, songMenuButton, songSection, songWithPages, test, useListView,
} from "./fixtures";

// The compact song rows (the 清單 view) and the ⋯ sheet, in every project. Nothing here writes: the sheet is opened and
// closed, never used to change a song (practice-status, library-actions and folders-flow do that).

test.beforeEach(({ page }) => useListView(page));

const isPhone = (projectName: string) => projectName.endsWith("-phone");

test("a row shows the title and a small line, no chip while its status is its group's, and the page has no hero or per-song boilerplate", async ({ page }) => {
  await openLibrary(page);
  const library = page.locator("main.library-app");
  await expect(library).not.toContainText("選一首開始練習");
  // The header's 聲部 switch names Clarinet 3; nothing about a song does.
  await expect(library.locator(".song-sections")).not.toContainText(/clarinet 3/i);
  await expect(library).not.toContainText("辨識完成");
  await expect(library).not.toContainText("開啟練習");
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toHaveCount(1);

  const rows = page.locator("article.song-row");
  const count = await rows.count();
  expect(count, "the library lists the synthetic songs").toBeGreaterThanOrEqual(5);
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    await expect(row.locator(".song-status"), `chip of row ${index}`).toHaveCount(0);
    await expect(row.locator("h3 > button"), `title button of row ${index}`).toHaveCount(1);
    await expect(row.locator(".song-row-meta"), `small line of row ${index}`).toContainText(/\d+ 頁/);
    await expect(row.locator("select, .practice-status-switch, .song-cover, .card-play"), `row ${index} has none of the old card's controls`).toHaveCount(0);
  }
  // A song that is ready says nothing else about itself.
  await expect(songCard(page, songWithPages(3)).locator(".song-row-note")).toHaveCount(0);
});

test("a title wraps in at most two lines inside its row, and nothing overflows sideways", async ({ page }) => {
  await openLibrary(page);
  const problems = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("article.song-row")).flatMap((row) => {
    const title = row.querySelector<HTMLElement>(".song-row-open span")!;
    const box = title.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(title).lineHeight);
    const found: string[] = [];
    if (box.width < 40 || box.height < line - 1) found.push(`"${title.textContent}" has no room: ${Math.round(box.width)}×${Math.round(box.height)}`);
    if (box.height > line * 2 + 2) found.push(`"${title.textContent}" is ${Math.round(box.height / line)} lines high`);
    if (row.scrollWidth > row.clientWidth) found.push(`"${title.textContent}" widens its row by ${row.scrollWidth - row.clientWidth}px`);
    return found;
  }));
  expect(problems, "title boxes").toEqual([]);
  expect(await horizontalScrollers(page), "the library").toEqual([]);
});

test("on the phone the first row starts within 260px of the top and five rows are in the first screen", async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo.project.name), "the first-screen target is the phone's");
  await openLibrary(page);
  const { top, bottoms, height, heading } = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>("article.song-row")).map((row) => row.getBoundingClientRect());
    // The first group's heading is one more line above the rows: its height and the gap under it.
    const title = document.querySelector<HTMLElement>("h2.song-section-title");
    const heading = title ? title.getBoundingClientRect().height + parseFloat(getComputedStyle(title).marginBottom) : 0;
    return { top: rows[0].top, bottoms: rows.slice(0, 5).map((box) => box.bottom), height: window.innerHeight, heading };
  });
  expect(heading, "the first group has a heading").toBeGreaterThan(0);
  expect(top - heading, "the first row's top, not counting the first group's heading").toBeLessThanOrEqual(260);
  expect(bottoms, "the first five rows").toHaveLength(5);
  expect(Math.max(...bottoms), `the fifth row ends inside the ${height}px screen`).toBeLessThanOrEqual(height);
});

test("tapping anywhere on a row opens the song; the ⋯ button, which the row does not cover, only opens its sheet", async ({ page }) => {
  const song = songWithPages(3);
  await openLibrary(page);
  // The small line and the chip lie under the title button's stretched tap area: a real press on them (Playwright's
  // click refuses an element another one covers) opens the song.
  const press = async (selector: string) => {
    await songCard(page, song).locator(selector).scrollIntoViewIfNeeded();
    const box = (await songCard(page, song).locator(selector).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  await press(".song-row-meta");
  await expect(page.getByRole("heading", { level: 1, name: song.title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
  await backToLibrary(page);

  // The 72px column that holds the chip is empty on an ordinary row, and the stretched tap area still covers it.
  await songCard(page, song).scrollIntoViewIfNeeded();
  const moreBox = (await songMenuButton(page, song).boundingBox())!;
  await page.mouse.click(moreBox.x - 8 - 36, moreBox.y + moreBox.height / 2);
  await expect(page.getByRole("heading", { level: 1, name: song.title, exact: true })).toBeVisible();
  await backToLibrary(page);

  const more = songMenuButton(page, song);
  const box = await more.boundingBox();
  expect(box && box.width >= 44 && box.height >= 44, "the ⋯ button is at least 44×44").toBe(true);
  await more.click();
  await expect(page.getByRole("dialog", { name: song.title, exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
});

test("the ⋯ sheet: big targets, 刪除曲目 last, Esc or a tap outside closes it, the focus and the page stay where they were", async ({ page }, testInfo) => {
  const song = songWithPages(3);
  await openLibrary(page);
  await songMenuButton(page, song).scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);

  const sheet = await openSongMenu(page, song);
  await expect(sheet.getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button")).toHaveCount(3);
  await expect(sheet.getByRole("combobox", { name: `${song.title} 的資料夾` })).toBeVisible();
  const sizes = await sheet.locator("button, select, label.song-sheet-item").evaluateAll((elements) => elements
    .filter((element) => (element as HTMLElement).checkVisibility())
    .map((element) => ({ name: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim(), height: element.getBoundingClientRect().height, width: element.getBoundingClientRect().width })));
  expect(sizes.length, "controls in the sheet").toBeGreaterThanOrEqual(6);
  expect(sizes.filter((item) => item.height < 44 || item.width < 44).map((item) => `${item.name}: ${Math.round(item.width)}×${Math.round(item.height)}`), "sheet controls under 44px").toEqual([]);
  const items = await sheet.locator(".song-sheet-item").allTextContents();
  expect(items.at(-1), "the last item").toBe("刪除曲目");
  await expect(sheet.getByRole("button", { name: "刪除曲目", exact: true })).toHaveClass(/is-danger/);

  const box = (await sheet.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, "the sheet is on screen").toBe(true);
  if (isPhone(testInfo.project.name)) expect(box.y + box.height, "on the phone the sheet rises from the bottom edge").toBeGreaterThanOrEqual(viewport.height - 1);

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(songMenuButton(page, song)).toBeFocused();

  await openSongMenu(page, song);
  await page.locator(".modal-backdrop").click({ position: { x: 4, y: 4 } });
  await expect(sheet).toBeHidden();
  await expect(songMenuButton(page, song)).toBeFocused();
  expect(await page.evaluate(() => window.scrollY), "the page did not scroll").toBe(scrollBefore);
});

/**
 * The library is served with a status mix of these tests' own (nothing is written to the server, and the statuses other
 * projects' tests are setting at the same moment do not show): one song being processed, one 待練 and one 已封存, the rest 練習中.
 */
async function showMixedStatuses(page: Page, testInfo: TestInfo) {
  const todo = songWithPages(3);
  const archived = songWithPages(1);
  // The scratch song no test deletes or changes (the delete test only opens the question and cancels it).
  const busy = scratchSong(testInfo, "delete-cancel");
  await rewriteSongsResponse(page, (body) => {
    for (const entry of body.songs) {
      entry.practiceStatus = entry.id === todo.id ? "todo" : entry.id === archived.id ? "archived" : "practicing";
      if (entry.id === busy.id) { entry.status = "recognizing"; entry.statusText = "正在辨識"; }
    }
  });
  return { todo, archived, busy };
}

test("under 全部 the list is groups in order: 處理中, 練習中, 待練, 已封存, each with a plain heading and its count", async ({ page }, testInfo) => {
  const { todo } = await showMixedStatuses(page, testInfo);
  await openLibrary(page);
  await expect(page.locator("section.song-section")).toHaveCount(4);
  expect(await page.locator("section.song-section").evaluateAll((sections) => sections.map((section) => section.getAttribute("data-section")))).toEqual(["busy", "practicing", "todo", "archived"]);
  const headings = page.locator("section.song-section > h2");
  await expect(headings.nth(0)).toHaveText(/^處理中\s*1$/);
  await expect(headings.nth(1)).toHaveText(/^練習中\s*\d+$/);
  const practicingRows = await songSection(page, "practicing").locator("article.song-row").count();
  expect(practicingRows, "the 練習中 heading counts its rows").toBeGreaterThanOrEqual(5);
  await expect(headings.nth(1)).toHaveText(new RegExp(`^練習中\\s*${practicingRows}$`));
  await expect(headings.nth(2)).toHaveText(/^待練\s*1$/);
  await expect(headings.nth(3)).toHaveText(/^已封存\s*1$/);
  await expect(page.getByRole("heading", { level: 2, name: /^待練/ })).toBeVisible();
  // Real headings above row titles (h3); each group has its own grid.
  await expect(songSection(page, "todo").locator("> .song-grid article.song-row")).toHaveCount(1);
  await expect(songSection(page, "todo").getByRole("heading", { level: 3, name: todo.title, exact: true })).toBeVisible();

  // A heading is plain muted text: no border, no fill.
  const style = await headings.nth(2).evaluate((element) => {
    const computed = getComputedStyle(element);
    return { border: computed.borderTopWidth, background: computed.backgroundColor, fontSize: parseFloat(computed.fontSize) };
  });
  expect(style.border).toBe("0px");
  expect(style.background).toBe("rgba(0, 0, 0, 0)");
  expect(style.fontSize).toBeLessThan(16);

  // No row says its status; the one being processed says so.
  await expect(page.locator(".song-status")).toHaveCount(1);
  await expect(songSection(page, "busy").locator(".song-status")).toHaveText("處理中");

  // Under a pill the list is one flat grid without headings.
  await page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).getByRole("button", { name: /^待練/ }).click();
  await expect(page.locator("section.song-section")).toHaveCount(0);
  await expect(page.locator("h2.song-section-title")).toHaveCount(0);
  await expect(page.locator("article.song-row")).toHaveCount(1);
  await expect(page.locator(".song-status")).toHaveCount(0);
});

test("the 已封存 group starts folded, opens with its button, and opens by itself for a search", async ({ page }, testInfo) => {
  const { archived } = await showMixedStatuses(page, testInfo);
  await openLibrary(page);
  const group = songSection(page, "archived");
  const toggle = archivedToggle(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveText(/^已封存\s*1$/);
  await expect(group.locator("article.song-row")).toHaveCount(0);
  await expect(songCard(page, archived)).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(group.locator("article.song-row")).toHaveCount(1);
  await expect(songCard(page, archived)).toBeVisible();
  await expect(songCard(page, archived).locator(".song-status"), "an archived row in its own group has no chip").toHaveCount(0);
  await expect(songCard(page, archived)).toHaveClass(/\bis-archived\b/);
  await toggle.click();
  await expect(songCard(page, archived)).toHaveCount(0);

  // A search for an archived title shows it, with the button open; clearing the search folds the group again.
  const search = page.getByRole("searchbox", { name: "搜尋曲名" });
  await search.fill("etude on one");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(songCard(page, archived)).toBeVisible();
  await page.getByRole("button", { name: "清除搜尋" }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(songCard(page, archived)).toHaveCount(0);
});

test("the 已封存 heading's button is at least 44px tall on the iPad and phone and clear of the rows around it", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch-target sizes apply to the iPad and phone layouts");
  const { archived } = await showMixedStatuses(page, testInfo);
  await openLibrary(page);
  for (const open of [false, true]) {
    if (open) await archivedToggle(page).click();
    await expect(archivedToggle(page)).toHaveAttribute("aria-expanded", String(open));
    await archivedToggle(page).scrollIntoViewIfNeeded();
    const box = (await archivedToggle(page).boundingBox())!;
    expect(box.height, `button height with the group ${open ? "open" : "folded"}`).toBeGreaterThanOrEqual(44);
    const covered = await archivedToggle(page).evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return top === element || element.contains(top);
    });
    expect(covered, "nothing covers the button's centre").toBe(true);
    if (open) {
      const row = (await songCard(page, archived).boundingBox())!;
      expect(box.y + box.height, "the button ends above the first row").toBeLessThanOrEqual(row.y + 0.5);
    }
  }
});
