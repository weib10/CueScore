import type { Page } from "@playwright/test";
import {
  chooseWholePage, drawer, expect, expectKnownIssue, expectPageImageLoaded, horizontalScrollers, isTouchProject,
  openDrawerTab, openLibrary, openSong, readOnlySongs, songCard, songWithPages, test, visiblePlayButton,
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
  await expect(page.getByRole("navigation", { name: "分頁切換" })).toContainText(`1 / ${song.pages}`);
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
      await page.getByRole("group", { name: "樂譜來源切換", exact: true }).getByRole("button", { name: "辨識譜", exact: true }).click();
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

test("the count-in shows the page it starts on, after turning to another one", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Playwright's WebKit for Windows has no Web Audio");
  const song = songWithPages(3); // 60 BPM: the count-in takes four seconds
  await page.addInitScript(() => localStorage.setItem("score-count-in", "1"));
  await chooseWholePage(page, song);
  await openSong(page, song);
  const shown = (pageNumber: number) => page.getByRole("img", { name: `樂譜第 ${pageNumber} 頁`, exact: true });
  await page.getByRole("button", { name: "跳到第 2 小節", exact: true }).click();
  await page.keyboard.press("a");
  await page.keyboard.press("b");
  await page.getByRole("button", { name: "下一頁", exact: true }).filter({ visible: true }).first().click();
  await expect(shown(2)).toBeVisible();
  await expect(shown(1)).toBeHidden();

  const play = visiblePlayButton(page);
  await play.click();
  await expect(shown(1)).toBeVisible();
  await expect(play, "still counting").toHaveAttribute("aria-label", "取消預備拍");
  await expect(page.locator(".measure-hotspot.is-current").filter({ visible: true })).toHaveAttribute("aria-label", "跳到第 2 小節");
  await play.click();
  await expect(play).toHaveAttribute("aria-label", "播放樂譜");
  await expect(shown(1), "cancelling leaves the page there").toBeVisible();

  await play.click();
  await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await expect(shown(1)).toBeVisible();
});

test("next page shows page 2", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "page-turn");
  const song = songWithPages(3);
  await chooseWholePage(page, song);
  await openSong(page, song);
  const pager = page.getByRole("navigation", { name: "分頁切換" });
  await expect(pager).toContainText(`1 / ${song.pages}`);
  const phone = testInfo.project.name.endsWith("-phone");
  await expect(page.locator(".pager-host .page-turn-bar")).toHaveCount(phone ? 0 : 1);
  if (phone) {
    await expect(page.locator(".score-footer-host .page-turn-bar.is-footer")).toHaveCount(1);
    await expect(page.locator(".page-side-button")).toHaveCount(0);
  } else {
    await expect(page.locator(".page-side-button")).toHaveCount(2);
  }

  const expectZeroScoreOverlap = async (when: string) => {
    const overlaps = await page.evaluate(() => {
      const sheet = Array.from(document.querySelectorAll(".pdf-page"))
        .find((el) => el.checkVisibility() && !el.classList.contains("is-loading"));
      if (!sheet) return ["missing visible .pdf-page"];
      const s = sheet.getBoundingClientRect();
      const hit: string[] = [];
      for (const selector of [".page-side-button", ".page-turn-bar", ".page-return-button", ".follow-return-button"]) {
        for (const el of document.querySelectorAll(selector)) {
          if (!el.checkVisibility()) continue;
          const r = el.getBoundingClientRect();
          const dx = Math.min(r.right, s.right) - Math.max(r.left, s.left);
          const dy = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
          if (dx > 0.5 && dy > 0.5) {
            hit.push(`${selector} (${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}) overlaps .pdf-page (${Math.round(s.left)},${Math.round(s.top)},${Math.round(s.right)},${Math.round(s.bottom)})`);
          }
        }
      }
      return hit;
    });
    expect(overlaps, `controls must not overlap .pdf-page ${when}`).toEqual([]);
  };

  await expect(page.getByRole("button", { name: "上一頁", exact: true })).toBeDisabled();
  await expectZeroScoreOverlap("on page 1");
  const pillBefore = await page.locator(".page-turn-pill").boundingBox();
  const nextBefore = await page.getByRole("button", { name: "下一頁", exact: true }).boundingBox();
  expect(pillBefore).not.toBeNull();
  expect(nextBefore).not.toBeNull();

  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(pager).toContainText(`2 / ${song.pages}`);
  await expectPageImageLoaded(page, 2);
  await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeHidden();
  await expect(page.locator(".page-return-button")).toBeVisible();
  await expect(page.locator(".page-return-button")).toHaveText("回第 1 頁");
  await expect(page.locator(".page-return-button")).toHaveAccessibleName("回第 1 頁");
  await expectZeroScoreOverlap("on preview page 2 with return button");

  const pillAfter = await page.locator(".page-turn-pill").boundingBox();
  const nextAfter = await page.getByRole("button", { name: "下一頁", exact: true }).boundingBox();
  expect(Math.abs(pillAfter!.x - pillBefore!.x), "page pill must not shift horizontally when return button appears").toBeLessThanOrEqual(1);
  if (phone) {
    expect(Math.abs(nextAfter!.x - nextBefore!.x), "mobile next-page button must not shift horizontally when return button appears").toBeLessThanOrEqual(1);
  }
});

test("a narrow desktop window keeps the score toolbar on one row while pages are turned", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "the score toolbar is the desktop layout's");
  const song = songWithPages(3);
  await page.setViewportSize({ width: 1000, height: 800 });
  await chooseWholePage(page, song);
  await openSong(page, song);
  const toolbar = page.locator(".score-toolbar");
  const pill = page.locator(".page-turn-pill");
  const rowTops = () => toolbar.evaluate((bar) => {
    const middles = Array.from(bar.children).filter((part) => part.checkVisibility()).map((part) => {
      const box = part.getBoundingClientRect();
      return Math.round(box.top + box.height / 2);
    });
    return Math.max(...middles) - Math.min(...middles);
  });
  await expect(pill).toBeVisible();
  expect(await rowTops(), "the title, page pill and controls share one row").toBeLessThanOrEqual(2);
  const before = await pill.boundingBox();
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(page.locator(".page-return-button")).toBeVisible();
  expect(await rowTops(), "still one row with the return button").toBeLessThanOrEqual(2);
  const after = await pill.boundingBox();
  expect(Math.abs(after!.x - before!.x), "the page pill must not shift").toBeLessThanOrEqual(1);
  const switchTo = page.getByRole("button", { name: "連續", exact: true });
  const switchBefore = await switchTo.boundingBox();
  await switchTo.click();
  await expect(switchTo).toHaveAttribute("aria-pressed", "true");
  const switchAfter = await switchTo.boundingBox();
  expect(Math.abs(switchAfter!.y - switchBefore!.y), "changing the mode must not move its switch").toBeLessThanOrEqual(1);
});

test("player has no horizontal overflow", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "player-no-horizontal-overflow");
  await openSong(page, songWithPages(3));
  expect(await horizontalScrollers(page)).toEqual([]);
});

test("vector PDF holds the line at each head, remembers color and falls back on old bars", async ({ page }, testInfo) => {
  const song = songWithPages(3);
  // Geometry and written pitches of the first bar drawn in make_e2e_library.py.
  await page.route(`**/library/${song.id}/measure-map.json`, async (route) => {
    const response = await route.fetch();
    const map = await response.json();
    map.source = "pdf-vector-v1";
    map.noteGeometryVersion = 2;
    map.measures[0].noteStops = ["D4", "E4", "F4", "G4"].map((pitch, beat) => {
      const x = (25 + beat * (190 - 40) / 4) / 190;
      return { beat, x, glyphs: [{
        pitch, voice: "1", duration: 1, alter: 0, x, y: (30 + 14 * (beat + 1)) / 116,
        width: 14 / 190, height: 10 / 116, path: "M0 .5L.15 .15L.5 0L.85 .15L1 .5L.85 .85L.5 1L.15 .85Z",
      }] };
    });
    await route.fulfill({ response, json: map });
  });
  await openSong(page, song);
  const current = page.locator(".measure-hotspot.is-current");
  await expect(current).toHaveCSS("border-top-width", "0px");
  await expect(current).toHaveCSS("box-shadow", "none");
  const tint = await current.evaluate((el) => getComputedStyle(el).backgroundColor);
  const cursor = current.locator(".note-cursor");
  const line = cursor.locator(".playhead-line");
  const head = cursor.locator("svg");
  await expect(head).toBeVisible();
  await expect(head.locator("path")).toHaveAttribute("fill-rule", "evenodd");
  await expect(head.locator("path")).toHaveCSS("stroke", "none");
  await expect(line).not.toHaveCSS("mask-image", "none");
  await expect(line).toHaveCSS("width", "3px");
  await expect(current).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const center = async () => line.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.left + box.width / 2;
  });
  const origin = await center();
  const noteX = await page.getByRole("img", { name: "樂譜第 1 頁", exact: true }).evaluate((image) => {
    const box = image.getBoundingClientRect();
    return box.left + box.width * (70 + 25) / 900;
  });
  expect(Math.abs(origin - noteX)).toBeLessThan(1);
  const touch = isTouchProject(testInfo);
  const openSettings = async () => {
    if (touch) await page.locator(".score-menu-button").click();
  };
  const color = page.getByRole("switch", { name: "音符變色" });
  await openSettings();
  await expect(color).toBeChecked();
  await color.click();
  await expect(head).toHaveCount(0);
  await expect(line).toBeVisible();
  await openSong(page, song);
  await openSettings();
  await expect(color).not.toBeChecked();
  await color.click();
  await expect(head).toBeVisible();
  if (touch) await page.getByRole("dialog", { name: "譜面設定" }).getByText("完成").click();
  else {
    const timeline = page.locator(".timeline-slider");
    await timeline.fill("0.98");
    expect(await center()).toBeCloseTo(origin, 1);
    await timeline.fill("1");
    expect(await center()).toBeGreaterThan(origin + 1);
    await timeline.fill("4");
    await expect(cursor).toHaveCount(0);
    await expect(current).toHaveCSS("border-top-width", "0px");
    await expect(current).toHaveCSS("box-shadow", "none");
    await expect(current).toHaveCSS("background-color", tint);
    await expect(page.locator(".measure-hotspot.is-current .playhead-line")).toBeVisible();
  }
});

/** The three-page song with its eight bars a page boxed as four systems of two (the drawn page has two systems of four). */
async function openFourSystemSong(page: Page) {
  const song = songWithPages(3);
  await page.route(`**/library/${song.id}/measure-map.json`, async (route) => {
    const response = await route.fetch();
    const map = await response.json();
    map.measures.forEach((measure: { rect: object }, index: number) => {
      const place = index % 8;
      measure.rect = { x: .08 + (place % 2) * .42, y: .12 + Math.floor(place / 2) * .2, width: .42, height: .12 };
    });
    await route.fulfill({ response, json: map });
  });
  await chooseWholePage(page, song);
  await openSong(page, song);
  await expectPageImageLoaded(page, 1);
}

test("half-page look-ahead: the next page's top shows over the last two systems, and turning moves nothing", async ({ page }) => {
  await openFourSystemSong(page);
  test.skip(!await page.evaluate(() => typeof window.AudioContext === "function"), "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  const upcoming = page.locator(".is-upcoming-page");
  const playButton = visiblePlayButton(page);
  const second = page.getByRole("img", { name: "樂譜第 2 頁", exact: true });
  await page.locator('.measure-hotspot[aria-label="跳到第 5 小節"]').click();
  await expect(upcoming, "not while paused").toHaveCount(0);
  await playButton.click();
  await expect(playButton).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await expect(upcoming).toBeVisible();
  await expect(upcoming.locator(".half-turn-divider")).toHaveText("▲第 2 頁");
  await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeVisible();
  const first = await page.getByRole("img", { name: "樂譜第 1 頁", exact: true }).boundingBox();
  const early = await second.boundingBox();
  expect(early).toEqual(first);
  const tag = await upcoming.locator(".half-turn-divider > span").boundingBox();
  const barsEnd = await page.locator(".measure-hotspot:visible").evaluateAll((bars) => Math.max(...bars.map((bar) => bar.getBoundingClientRect().right)));
  expect(tag!.x, "the page number stands beside the music").toBeGreaterThanOrEqual(barsEnd);
  expect(await page.locator(".score-viewport").evaluate((view) => view.scrollWidth - view.clientWidth), "and adds no sideways scrolling").toBe(0);
  expect(tag!.x + tag!.width, "and inside the window").toBeLessThanOrEqual(page.viewportSize()!.width);

  await playButton.click();
  await expect(playButton).toHaveAttribute("aria-label", "播放樂譜");
  await expect(upcoming, "pausing shows this whole page").toHaveCount(0);

  await page.locator('.measure-hotspot[aria-label="跳到第 8 小節"]').click();
  await playButton.click();
  await expect(upcoming).toBeVisible({ timeout: 30_000 });
  // The last bar takes four seconds, then page 2 is whole where its top already was.
  await expect(upcoming).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeHidden();
  expect(await second.boundingBox()).toEqual(early);
});

test("half-page look-ahead: a bar of the next page can be tapped, and the switch turns it off for good", async ({ page }, testInfo) => {
  await openFourSystemSong(page);
  test.skip(!await page.evaluate(() => typeof window.AudioContext === "function"), "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  const upcoming = page.locator(".is-upcoming-page");
  const playButton = visiblePlayButton(page);
  await page.locator('.measure-hotspot[aria-label="跳到第 5 小節"]').click();
  await playButton.click();
  await expect(upcoming).toBeVisible({ timeout: 30_000 });
  await upcoming.locator('.measure-hotspot[aria-label="跳到第 9 小節"]').click();
  await expect(upcoming).toHaveCount(0);
  await expect(page.locator(".page-turn-pill")).toHaveText("2 / 3");

  const touch = isTouchProject(testInfo);
  const halfTurn = page.getByRole("switch", { name: "半頁預翻" });
  if (touch) await page.locator(".score-menu-button").click();
  await expect(halfTurn).toBeChecked();
  await halfTurn.click();
  await expect(halfTurn).not.toBeChecked();
  if (touch) await page.getByRole("dialog", { name: "譜面設定" }).getByText("完成").click();
  if (touch) {
    // Enlarged, the page turns whole and the switch rests; the size that shows the page brings it back.
    await page.locator(".score-menu-button").click();
    await halfTurn.click();
    await expect(halfTurn).toBeEnabled();
    const menu = page.getByRole("dialog", { name: "譜面設定" });
    const size = (level: string) => menu.getByRole("button", { name: level, exact: true });
    const note = menu.locator(".half-turn-note");
    await expect(note).toHaveCount(0);
    for (const level of ["125%", "150%"]) {
      await size(level).click();
      await expect(halfTurn).toBeDisabled();
      await expect(note).toHaveText("放大時整頁翻頁，調回 100% 就恢復半頁預翻");
    }
    await size("100%").click();
    await expect(halfTurn).toBeEnabled();
    await expect(halfTurn, "the choice is the one made before").toBeChecked();
    await expect(note).toHaveCount(0);
    await halfTurn.click();
    await size("125%").click();
    await expect(note, "with the switch off there is nothing to bring back").toHaveText("放大時整頁翻頁，調回 100% 才能開啟半頁預翻");
    await menu.getByRole("button", { name: "連續", exact: true }).click();
    await expect(note, "one long page turns nothing").toHaveCount(0);
    await menu.getByRole("button", { name: "整頁", exact: true }).click();
    await menu.getByText("完成").click();
    await openDrawerTab(page, "練習與譜面");
    const tab = drawer(page);
    const sizes = tab.getByRole("group", { name: "樂譜大小" });
    // The drawer scrolls to reach them, so their place is measured from the control above.
    const modes = tab.getByRole("group", { name: "樂譜顯示模式" });
    const gap = async () => (await sizes.boundingBox())!.y - (await modes.boundingBox())!.y;
    const before = await gap();
    await expect(tab.locator(".half-turn-note")).toBeVisible();
    await sizes.getByRole("button", { name: "100%", exact: true }).click();
    await expect(tab.locator(".half-turn-note")).toHaveCount(0);
    expect(await gap(), "the sizes stay under the finger").toBeCloseTo(before, 1);
    await page.keyboard.press("Escape");
    await page.locator(".score-menu-button").click();
    await expect(halfTurn).not.toBeChecked();
    await page.getByRole("dialog", { name: "譜面設定" }).getByText("完成").click();
  }
  await page.locator('.measure-hotspot[aria-label="跳到第 13 小節"]').click();
  await expect(page.locator(".measure-hotspot.is-current")).toHaveAttribute("aria-label", "跳到第 13 小節");
  await page.waitForTimeout(300);
  await expect(upcoming).toHaveCount(0);
  await page.reload();
  if (touch) await page.locator(".score-menu-button").click();
  await expect(halfTurn).not.toBeChecked();
});
