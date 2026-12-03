import {
  backToLibrary, expect, expectPageImageLoaded, horizontalScrollers, openLibrary, openSongMenu, songCard, songMenuButton, songWithPages, test,
} from "./fixtures";

// The compact song rows and the ⋯ sheet, in every project. Nothing here writes: the sheet is opened and
// closed, never used to change a song (practice-status, library-actions and folders-flow do that).

const isPhone = (projectName: string) => projectName.endsWith("-phone");

test("a row shows the title, a small line and one chip, and the page has no hero or per-song boilerplate", async ({ page }) => {
  await openLibrary(page);
  const library = page.locator("main.library-app");
  await expect(library).not.toContainText("選一首開始練習");
  await expect(library).not.toContainText(/clarinet 3/i);
  await expect(library).not.toContainText("辨識完成");
  await expect(library).not.toContainText("開啟練習");
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toHaveCount(1);

  const rows = page.locator("article.song-row");
  const count = await rows.count();
  expect(count, "the library lists the synthetic songs").toBeGreaterThanOrEqual(5);
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    await expect(row.locator(".song-status"), `chip of row ${index}`).toHaveCount(1);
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
  const { top, bottoms, height } = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>("article.song-row")).map((row) => row.getBoundingClientRect());
    return { top: rows[0].top, bottoms: rows.slice(0, 5).map((box) => box.bottom), height: window.innerHeight };
  });
  expect(top, "the first row's top").toBeLessThanOrEqual(260);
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

  await press(".song-status");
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
