import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  backToLibrary, chooseWholePage, controlProblems, drawer, expect, expectPageImageLoaded, horizontalScrollers, isTouchProject,
  expectHoldsStill, openDrawerTab, openSong, songWithPages, test, type FixtureSong,
} from "./fixtures";

// Reading and controls on the iPad and phone (UX package 乙): the 譜面 menu at the top of the score, the
// whole-page / fit-width default, the 循環 group, the tempo panel and the phone's top line.

const isPhoneProject = (testInfo: TestInfo) => testInfo.project.name.endsWith("-phone");

const scoreViewport = (page: Page) => page.locator(".score-viewport");
const scoreDocument = (page: Page) => page.locator(".score-viewport .pdf-document");
const menuButton = (page: Page) => page.getByRole("button", { name: /^譜面/ });
const scoreMenu = (page: Page) => page.getByRole("dialog", { name: "譜面設定" });
const bar = (page: Page) => page.locator("header.topbar");
const tempoButton = (page: Page) => bar(page).getByRole("button", { name: /^速度 \d+ BPM$/ });
const tempoPanel = (page: Page) => page.getByRole("dialog", { name: "調整速度" });
const loopGroup = (page: Page) => bar(page).getByRole("group", { name: "樂譜 A–B 循環", exact: true });

/** The BPM the bar shows. */
async function barBpm(page: Page): Promise<number> {
  return Number(await bar(page).locator(".bar-bpm-value b").textContent());
}

/** Wait for the smooth scroll that follows a change to stop. */
async function scrollSettled(page: Page): Promise<void> {
  let last = "";
  await expect.poll(async () => {
    const now = await scoreViewport(page).evaluate((element) => `${element.scrollLeft},${element.scrollTop}`);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [150, 150, 150, 250], message: "the score has stopped scrolling" }).toBe(true);
}

/** Whether the current-bar box sits wholly inside the score area's visible box. */
function currentMeasureInView(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const area = document.querySelector(".score-viewport")!.getBoundingClientRect();
    const spot = Array.from(document.querySelectorAll(".measure-hotspot.is-current")).find((element) => element.getBoundingClientRect().width > 0);
    if (!spot) return false;
    const box = spot.getBoundingClientRect();
    return box.left >= area.left - 1 && box.right <= area.right + 1 && box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
  });
}

async function expectCurrentMeasureInView(page: Page, when: string): Promise<void> {
  await expect.poll(() => currentMeasureInView(page), { message: `the current measure is in the score area ${when}` }).toBe(true);
  await scrollSettled(page);
  expect(await currentMeasureInView(page), `still in view once the scroll stopped, ${when}`).toBe(true);
}

/** In whole-page mode: turn to page 3 and make its measure 20 current. */
async function goToMeasure20(page: Page): Promise<void> {
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expectPageImageLoaded(page, 3);
  await page.getByRole("button", { name: "跳到第 20 小節", exact: true }).click();
  await expect(page.locator(".bar-measure")).toHaveText("第 20 小節");
}

async function openScoreMenu(page: Page): Promise<Locator> {
  await menuButton(page).click();
  await expect(menuButton(page)).toHaveAttribute("aria-expanded", "true");
  await expect(scoreMenu(page)).toBeVisible();
  return scoreMenu(page);
}

/**
 * The narrowest rendered gap, in CSS px, between the two visible characters around any space in `element`'s text
 * (across child elements). About 0 means the layout dropped the space (e.g. at a flex item's edge); a kept space is ~1.8px or more at 12px.
 */
function smallestWordGap(element: Locator): Promise<number> {
  return element.evaluate((root) => {
    const chars: Array<{ node: Text; offset: number; spaceBefore: boolean }> = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let pendingSpace = false;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!node.parentElement?.checkVisibility()) continue;
      for (let offset = 0; offset < node.data.length; offset += 1) {
        if (/\s/.test(node.data[offset])) { pendingSpace = chars.length > 0; continue; }
        chars.push({ node, offset, spaceBefore: pendingSpace });
        pendingSpace = false;
      }
    }
    const rectOf = ({ node, offset }: { node: Text; offset: number }) => {
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect();
    };
    let smallest = Infinity;
    for (let index = 1; index < chars.length; index += 1) {
      if (chars[index].spaceBefore) smallest = Math.min(smallest, rectOf(chars[index]).left - rectOf(chars[index - 1]).right);
    }
    return smallest;
  });
}

/** Every visible button inside `container` smaller than 44×44 CSS px. */
function smallButtonsIn(container: Locator): Promise<string[]> {
  return container.evaluate((root) => Array.from(root.querySelectorAll("button"))
    .filter((button) => button.checkVisibility() && !button.disabled)
    .map((button) => ({ label: button.getAttribute("aria-label") ?? button.textContent?.trim(), box: button.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 44 || box.height < 44)
    .map(({ label, box }) => `${label}: ${Math.round(box.width)}×${Math.round(box.height)}`));
}

test.describe("the iPad and phone player", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
  test.beforeEach(({}, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the 譜面 menu, the bar and its popovers belong to the iPad and phone layouts");
  });

  test("the score menu stays above the bottom bar and scrolls on a landscape phone", async ({ page }, testInfo) => {
    test.skip(!isPhoneProject(testInfo), "this short viewport is a phone layout");
    await page.setViewportSize({ width: 667, height: 375 });
    await openSong(page, songWithPages(3));
    const menu = await openScoreMenu(page);
    const bounds = await page.evaluate(() => {
      const panel = document.querySelector(".score-menu-panel")!;
      const score = document.querySelector(".score-panel")!;
      return {
        bottom: panel.getBoundingClientRect().bottom,
        limit: score.getBoundingClientRect().bottom,
        scrollHeight: panel.scrollHeight,
        clientHeight: panel.clientHeight,
      };
    });
    expect(bounds.bottom, "menu bottom stays inside the score area above the transport bar").toBeLessThanOrEqual(bounds.limit - 4);
    expect(bounds.scrollHeight, "all settings can be reached by scrolling the menu").toBeGreaterThanOrEqual(bounds.clientHeight);
    // As high as Safari leaves it on a small iPhone held sideways.
    await page.setViewportSize({ width: 667, height: 325 });
    await menu.getByRole("button", { name: "125%", exact: true }).click();
    await menu.evaluate((panel) => { panel.scrollTop = 0; });
    await expect.poll(() => page.evaluate(() => (
      document.querySelector(".score-menu-panel")!.getBoundingClientRect().bottom - document.querySelector(".score-menu-panel .half-turn-note")!.getBoundingClientRect().bottom
    )), { message: "why the half-page look-ahead rests can be read without scrolling" }).toBeGreaterThanOrEqual(0);
    await page.setViewportSize({ width: 568, height: 320 });
    await expect.poll(() => page.evaluate(() =>
      document.querySelector(".score-menu-panel")!.getBoundingClientRect().bottom -
      document.querySelector(".score-panel")!.getBoundingClientRect().bottom,
    ), { message: "the open menu refits after rotation" }).toBeLessThanOrEqual(-4);
    await menu.evaluate((panel) => { panel.scrollTop = panel.scrollHeight; });
    await menu.getByRole("button", { name: "完成", exact: true }).click();
    await expect(scoreMenu(page)).toHaveCount(0);
  });

  test("the 譜面 menu switches whole page and fit width, keeps the current measure in view, and the drawer agrees", async ({ page }) => {
    const song = songWithPages(3);
    await chooseWholePage(page, song);
    await openSong(page, song);
    await expect(scoreDocument(page)).toHaveClass(/mode-page/);
    await goToMeasure20(page);

    const menu = await openScoreMenu(page);
    const fit = menu.getByRole("group", { name: "譜面顯示", exact: true });
    await expect(fit.getByRole("button", { name: "整頁", exact: true })).toHaveAttribute("aria-pressed", "true");
    await fit.getByRole("button", { name: "連續", exact: true }).click();
    await expect(fit.getByRole("button", { name: "連續", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(scoreDocument(page)).toHaveClass(/mode-continuous/);
    await menu.getByRole("button", { name: "完成", exact: true }).click();
    await expect(scoreMenu(page)).toHaveCount(0);
    await expect(menuButton(page)).toBeFocused();
    await expectCurrentMeasureInView(page, "after switching to fit width");
    await expect(page.locator(".bar-measure")).toHaveText("第 20 小節");

    // The drawer's 練習與譜面 tab shows the same state, and changing it there changes the menu.
    await openDrawerTab(page, "練習與譜面");
    const drawerFit = drawer(page).getByRole("group", { name: "樂譜顯示模式", exact: true });
    await expect(drawerFit.getByRole("button", { name: "連續", exact: true })).toHaveAttribute("aria-pressed", "true");
    await drawerFit.getByRole("button", { name: "整頁", exact: true }).click();
    await page.getByRole("button", { name: "關閉控制抽屜", exact: true }).filter({ visible: true }).click();
    await expect(scoreDocument(page)).toHaveClass(/mode-page/);
    await expect(page.getByRole("navigation", { name: "分頁切換" })).toContainText("3 / 3");
    await expectCurrentMeasureInView(page, "after switching back to whole page");
    await expect((await openScoreMenu(page)).getByRole("group", { name: "譜面顯示", exact: true }).getByRole("button", { name: "整頁", exact: true }))
      .toHaveAttribute("aria-pressed", "true");

    // The choice is stored for this song.
    const stored = await page.evaluate((id) => JSON.parse(localStorage.getItem(`practice-settings:${id}`) ?? "null"), song.id);
    expect(stored).toMatchObject({ version: 6, displayMode: "page" });
  });

  test("the 譜面 menu switches the score source and its size, with the drawer showing the same", async ({ page }) => {
    const song = songWithPages(3);
    await chooseWholePage(page, song);
    await openSong(page, song, { path: "/?dev=1" });
    await goToMeasure20(page);

    const menu = await openScoreMenu(page);
    const source = menu.getByRole("group", { name: "譜面來源", exact: true });
    await expect(source.getByRole("button", { name: "原始 PDF", exact: true })).toHaveAttribute("aria-pressed", "true");
    await menu.getByRole("group", { name: "譜面大小", exact: true }).getByRole("button", { name: "125%", exact: true }).click();
    await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "125");
    await source.getByRole("button", { name: "辨識譜", exact: true }).click();
    await expect(source.getByRole("button", { name: "辨識譜", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".recognized-score-document")).toBeVisible();
    // The recognized draft has one way to show: the menu offers no fit or size there.
    await expect(menu.getByRole("group", { name: "譜面顯示", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("group", { name: "譜面大小", exact: true })).toHaveCount(0);
    // A tap beside the menu closes it and reaches nothing underneath.
    await page.mouse.click(5, (page.viewportSize()?.height ?? 800) / 2);
    await expect(scoreMenu(page)).toHaveCount(0);
    await expect(page.locator(".bar-measure")).toHaveText("第 20 小節");
    await expectCurrentMeasureInView(page, "in the recognized score");

    await openDrawerTab(page, "練習與譜面");
    const drawerSource = drawer(page).getByRole("group", { name: "樂譜來源切換", exact: true });
    await expect(drawerSource.getByRole("button", { name: "辨識譜", exact: true })).toHaveAttribute("aria-pressed", "true");
    await drawerSource.getByRole("button", { name: "原始 PDF", exact: true }).click();
    await page.getByRole("button", { name: "關閉控制抽屜", exact: true }).filter({ visible: true }).click();
    await expect(page.getByRole("img", { name: "樂譜第 3 頁", exact: true })).toBeVisible();
    await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "125");
    await expectCurrentMeasureInView(page, "back in the original score");
    const reopened = await openScoreMenu(page);
    await expect(reopened.getByRole("group", { name: "譜面來源", exact: true }).getByRole("button", { name: "原始 PDF", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(reopened.getByRole("group", { name: "譜面大小", exact: true }).getByRole("button", { name: "125%", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(scoreMenu(page)).toHaveCount(0);
  });

  test("without developer mode the 譜面 menu and the drawer offer no score source, though the song has a recognized score", async ({ page }) => {
    const song = songWithPages(3);
    await chooseWholePage(page, song);
    await openSong(page, song);

    const menu = await openScoreMenu(page);
    await expect(menu.getByRole("group", { name: "譜面顯示", exact: true })).toBeVisible();
    await expect(menu.getByRole("group", { name: "譜面來源", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("button", { name: "辨識譜", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(scoreMenu(page)).toHaveCount(0);

    await openDrawerTab(page, "練習與譜面");
    await expect(drawer(page).getByRole("group", { name: "樂譜顯示模式", exact: true })).toBeVisible();
    await expect(drawer(page).getByRole("group", { name: "樂譜來源切換", exact: true })).toHaveCount(0);
    await expect(drawer(page).getByRole("button", { name: "辨識譜", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "關閉控制抽屜", exact: true }).filter({ visible: true }).click();
    await expect(page.locator(".recognized-score-document")).toHaveCount(0);
  });

  test("the 循環 group shows A, B and clear together and the range once both ends are set", async ({ page }) => {
    await openSong(page, songWithPages(3));
    const loop = loopGroup(page);
    await expect(loop.getByText("循環", { exact: true })).toBeVisible();
    await expect(loop.getByRole("button", { name: "清除循環", exact: true })).toBeDisabled();
    await expect(loop.locator(".bar-loop-range")).toHaveCount(0);

    const next = bar(page).getByRole("button", { name: "下一小節", exact: true });
    await next.click();
    await loop.getByRole("button", { name: "A 設為起點", exact: true }).click();
    await expect(loop.getByRole("button", { name: "A 起點第 2 小節", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(loop.locator(".bar-loop-range")).toHaveCount(0);
    await next.click();
    await next.click();
    await loop.getByRole("button", { name: "B 設為終點", exact: true }).click();
    await expect(loop.locator(".bar-loop-range")).toHaveText("第 2–4 小節");
    await expect(loop.getByRole("button", { name: "B 終點第 4 小節", exact: true })).toHaveAttribute("aria-pressed", "true");

    expect(await controlProblems(page, [
      { name: "loop A", locator: loop.getByRole("button", { name: /^A / }) },
      { name: "loop B", locator: loop.getByRole("button", { name: /^B / }) },
      { name: "clear loop", locator: loop.getByRole("button", { name: "清除循環", exact: true }) },
      { name: "control drawer", locator: bar(page).getByRole("button", { name: "控制", exact: true }) },
    ])).toEqual([]);
    expect(await horizontalScrollers(page)).toEqual([]);

    await loop.getByRole("button", { name: "清除循環", exact: true }).click();
    await expect(loop.locator(".bar-loop-range")).toHaveCount(0);
    await expect(loop.getByRole("button", { name: "A 設為起點", exact: true })).toHaveAttribute("aria-pressed", "false");
  });

  test("the 循環 hint and range show the spaces between their words (按 A 設起點, 第 1–3 小節)", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name.endsWith("-phone") && (page.viewportSize()?.width ?? 0) <= 380, "phones up to 380px drop the words");
    await openSong(page, songWithPages(3));
    const loop = loopGroup(page);
    const next = bar(page).getByRole("button", { name: "下一小節", exact: true });
    // textContent keeps the spaces even when the layout drops them, so measure the rendered gap between the
    // characters on either side of each space instead.
    expect(await smallestWordGap(loop.locator(".bar-loop-hint")), "the gap around the A hint's spaces").toBeGreaterThan(1);
    await loop.getByRole("button", { name: "A 設為起點", exact: true }).click();
    expect(await smallestWordGap(loop.locator(".bar-loop-hint")), "the gap around the B hint's spaces").toBeGreaterThan(1);
    await next.click();
    await next.click();
    await loop.getByRole("button", { name: "B 設為終點", exact: true }).click();
    expect(await smallestWordGap(loop.locator(".bar-loop-range")), "the gap around the range's spaces").toBeGreaterThan(1);
    expect(await smallestWordGap(bar(page).locator(".bar-measure")), "and around the measure's (which already keeps them)").toBeGreaterThan(1);
  });

  test("the empty 循環 slot names the next button to press, as a quiet hint that never changes the slot's width", async ({ page }) => {
    await openSong(page, songWithPages(3));
    const loop = loopGroup(page);
    const slot = loop.locator(".bar-loop-slot");
    const hint = slot.locator(".bar-loop-hint");
    const slotWidth = () => slot.evaluate((element) => element.getBoundingClientRect().width);
    const width = await slotWidth();
    const next = bar(page).getByRole("button", { name: "下一小節", exact: true });

    await expect(hint).toHaveText("按 A 設起點");
    // Hidden from the accessibility tree and out of the tab order (A and B are the accessible controls and carry
    // their own labels), but it answers a tap like them: the pointer cursor says so (see the next test).
    await expect(hint).toHaveAttribute("aria-hidden", "true");
    expect(await hint.evaluate((element) => [getComputedStyle(element).cursor, (element as HTMLElement).tabIndex])).toEqual(["pointer", -1]);
    await expect(slot.getByRole("button")).toHaveCount(0);

    await loop.getByRole("button", { name: "A 設為起點", exact: true }).click();
    await expect(hint).toHaveText("按 B 設終點");
    await next.click();
    await next.click();
    await loop.getByRole("button", { name: "B 設為終點", exact: true }).click();
    await expect(hint).toHaveCount(0);
    await expect(loop.locator(".bar-loop-range")).toHaveText("第 1–3 小節");

    await loop.getByRole("button", { name: "清除循環", exact: true }).click();
    await expect(hint).toHaveText("按 A 設起點");
    expect(await slotWidth(), "the slot is as wide with a hint as with nothing in it").toBeCloseTo(width, 0);
    // B alone plays a one-bar loop, with only the selected B marked on the score.
    await loop.getByRole("button", { name: "B 設為終點", exact: true }).click();
    await expect(hint).toHaveCount(0);
    await expect(loop.locator(".bar-loop-range")).toHaveText("第 3 小節");
    expect(await slotWidth(), "nor does the range change it").toBeCloseTo(width, 0);
    // The A and B labels stay as they were.
    await expect(loop.getByRole("button", { name: "A 起點第 3 小節", exact: true })).toBeVisible();
    await expect(loop.getByRole("button", { name: "B 終點第 3 小節", exact: true })).toBeVisible();
    const score = page.locator(".score-viewport");
    const endpoint = score.locator("[data-loop-end]:visible");
    await expect(endpoint).toHaveCount(1);
    // A badge can overlap printed rehearsal marks on a dense score. Keep their ink visible.
    expect(await endpoint.evaluate((el) => getComputedStyle(el, "::after").mixBlendMode)).toBe("multiply");
    await expect(score.locator("[data-loop-start], [data-loop-range]")).toHaveCount(0);
  });

  for (const [where, from] of [["in the middle", .3], ["at the left edge", 0], ["at the right edge", .94]] as const) test(`A and B stay apart and readable ${where} of the page on a bar too narrow for both, and on two such bars`, async ({ page }) => {
    const song = songWithPages(3);
    // Bars 1 to 3 become a few pixels wide, as on a crowded page seen whole on a small phone.
    await page.route(`**/library/${song.id}/measure-map.json`, async (route) => {
      const response = await route.fetch();
      const map = await response.json() as { measures: Array<{ rect: { x: number; width: number } }> };
      map.measures.slice(0, 3).forEach(({ rect }, index) => { rect.x = from + index * .02; rect.width = .02; });
      await route.fulfill({ response, json: map });
    });
    await chooseWholePage(page, song);
    await openSong(page, song);
    const letters = () => page.evaluate(() => {
      const place = (attribute: string, pseudo: "::before" | "::after") => {
        const bar = [...document.querySelectorAll<HTMLElement>(`[${attribute}]`)].find((element) => element.checkVisibility())!;
        const box = bar.getBoundingClientRect();
        const style = getComputedStyle(bar, pseudo);
        const width = parseFloat(style.width);
        const left = pseudo === "::before" ? box.left + parseFloat(style.left) : box.right - parseFloat(style.right) - width;
        const page = bar.closest(".pdf-page")!.getBoundingClientRect();
        return { left, right: left + width, width, bar: box.width, onPage: left >= page.left - .5 && left + width <= page.right + .5 };
      };
      const ink = document.createElement("canvas").getContext("2d")!;
      ink.font = "800 12px system-ui, sans-serif";
      return { a: place("data-loop-start", "::before"), b: place("data-loop-end", "::after"), letter: Math.max(ink.measureText("A").width, ink.measureText("B").width) };
    });
    const expectApart = async (where: string) => {
      const { a, b, letter } = await letters();
      expect(a.bar, `${where}: the bar is narrower than two letters`).toBeLessThan(28);
      expect(a.right, `${where}: A ends before B begins`).toBeLessThanOrEqual(b.left + .5);
      expect(Math.min(a.width, b.width), `${where}: each has room for its letter`).toBeGreaterThanOrEqual(letter);
      expect([a.onPage, b.onPage], `${where}: neither is cut off by the page`).toEqual([true, true]);
    };
    const loop = loopGroup(page);
    await loop.getByRole("button", { name: "A 設為起點", exact: true }).click();
    await loop.getByRole("button", { name: "B 設為終點", exact: true }).click();
    await expect(loop.locator(".bar-loop-range")).toHaveText(/1/);
    await expectApart("one bar");
    await bar(page).getByRole("button", { name: "下一小節", exact: true }).click();
    await loop.getByRole("button", { name: /^B / }).click();
    await expect(loop.locator(".bar-loop-range")).toHaveText(/1–2/);
    await expectApart("two bars side by side");
  });

  test("a tap on the hint does what it says: 「按 A 設起點」 sets A, 「按 B 設終點」 sets B, and nothing moves", async ({ page }) => {
    await openSong(page, songWithPages(3));
    const loop = loopGroup(page);
    const hint = loop.locator(".bar-loop-slot .bar-loop-hint");
    const next = bar(page).getByRole("button", { name: "下一小節", exact: true });
    await next.click();
    await expect(hint).toHaveText("按 A 設起點");
    await expectHoldsStill(bar(page), () => hint.click(), {
      message: "tapping 「按 A 設起點」",
      target: hint,
      until: () => expect(loop.getByRole("button", { name: "A 起點第 2 小節", exact: true })).toHaveAttribute("aria-pressed", "true"),
    });
    await expect(hint).toHaveText("按 B 設終點");
    await next.click();
    await next.click();
    await expectHoldsStill(bar(page), () => hint.click(), {
      message: "tapping 「按 B 設終點」",
      target: hint,
      until: () => expect(loop.locator(".bar-loop-range")).toHaveText("第 2–4 小節"),
    });
    await expect(loop.getByRole("button", { name: "B 終點第 4 小節", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(hint).toHaveCount(0);
  });

  test("the measure arrows hug the measure and differ from the BPM −/+", async ({ page }) => {
    await openSong(page, songWithPages(3));
    const steps = bar(page).getByRole("group", { name: "移動小節", exact: true });
    await expect(steps.getByRole("button", { name: "上一小節", exact: true })).toBeVisible();
    await expect(steps.locator(".bar-measure")).toHaveText("第 1 小節");
    await steps.getByRole("button", { name: "下一小節", exact: true }).click();
    await expect(steps.locator(".bar-measure")).toHaveText("第 2 小節");
    const shapes = await page.evaluate(() => {
      const radius = (selector: string) => getComputedStyle(document.querySelector(selector)!).borderRadius;
      return { step: radius(".bar-step"), bpm: radius(".bar-bpm > button[aria-label='BPM 減一']") };
    });
    expect(shapes.step, "the arrows share one pill").not.toBe(shapes.bpm);
  });

  test("the BPM opens a tempo panel with steps of 5 and the original tempo", async ({ page }) => {
    const song = songWithPages(3);
    await openSong(page, song);
    const original = await barBpm(page);
    const measure = await page.locator(".bar-measure").textContent();

    await tempoButton(page).click();
    await expect(tempoButton(page)).toHaveAttribute("aria-expanded", "true");
    const panel = tempoPanel(page);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("button", { name: /原速/ })).toBeDisabled();
    // This song's tempo is printed in dotted quarters: the longest wording the button has to hold, and nothing may move for it.
    const textOutside = () => panel.getByRole("button", { name: /原速/ }).evaluate((button) => {
      const box = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(button);
      return [...text.getClientRects()].filter((line) => line.left < box.left || line.right > box.right || line.top < box.top || line.bottom > box.bottom).length;
    });
    const donePlace = () => panel.getByRole("button", { name: "完成", exact: true }).boundingBox();
    expect(await textOutside(), "原速 runs out of its button").toBe(0);
    const doneBefore = await donePlace();
    expect(await smallButtonsIn(panel), "tempo panel buttons under 44×44").toEqual([]);
    expect(await controlProblems(page, [
      { name: "−5", locator: panel.getByRole("button", { name: "BPM 減五", exact: true }) },
      { name: "+5", locator: panel.getByRole("button", { name: "BPM 加五", exact: true }) },
      { name: "done", locator: panel.getByRole("button", { name: "完成", exact: true }) },
    ])).toEqual([]);
    expect(await horizontalScrollers(page)).toEqual([]);

    await panel.getByRole("button", { name: "BPM 加五", exact: true }).click();
    await expect.poll(() => barBpm(page)).toBe(original + 5);
    await panel.getByRole("button", { name: "BPM 減五", exact: true }).click();
    await panel.getByRole("button", { name: "BPM 減五", exact: true }).click();
    await expect.poll(() => barBpm(page)).toBe(original - 5);
    await expect(panel.locator(".tempo-panel-value b")).toHaveText(String(original - 5));
    expect(await textOutside(), "回到原速 runs out of its button").toBe(0);
    expect(await donePlace(), "完成 moved when the speed changed").toEqual(doneBefore);
    // The bar's −/+ still step by one.
    await bar(page).getByRole("button", { name: "BPM 加一", exact: true }).click();
    await expect.poll(() => barBpm(page)).toBe(original - 4);
    await panel.getByRole("button", { name: new RegExp(`^回到原速 ${original} BPM ?附點四分音符 = 40$`) }).click();
    await expect.poll(() => barBpm(page)).toBe(original);
    await expect(panel.getByRole("button", { name: /原速/ })).toBeDisabled();

    await panel.getByRole("button", { name: "完成", exact: true }).click();
    await expect(tempoPanel(page)).toHaveCount(0);
    await expect(tempoButton(page)).toBeFocused();

    // Escape closes it too, and a tap beside it only closes it (the measure does not change).
    await tempoButton(page).click();
    await page.keyboard.press("Escape");
    await expect(tempoPanel(page)).toHaveCount(0);
    await tempoButton(page).click();
    const box = (await scoreViewport(page).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(tempoPanel(page)).toHaveCount(0);
    await expect(page.locator(".bar-measure")).toHaveText(measure!);
  });

  for (const [width, height] of [[568, 320], [667, 375], [736, 330], [844, 390]]) {
    test(`the whole tempo panel fits a phone held sideways at ${width}×${height}`, async ({ page }, testInfo) => {
      test.skip(!isPhoneProject(testInfo), "a phone's window");
      await page.setViewportSize({ width, height });
      await openSong(page, songWithPages(3)); // its printed tempo is the longest wording the panel has
      const original = await barBpm(page);
      await tempoButton(page).click();
      const panel = tempoPanel(page);
      await expect(panel.locator(".tempo-panel-value b")).toHaveText(String(original));
      const parts = {
        value: panel.locator(".tempo-panel-value"),
        "−5": panel.getByRole("button", { name: "BPM 減五", exact: true }),
        "+5": panel.getByRole("button", { name: "BPM 加五", exact: true }),
        "50%": panel.getByRole("button", { name: /^50%/ }),
        "100%": panel.getByRole("button", { name: /^100%/ }),
        reset: panel.getByRole("button", { name: /原速/ }),
        done: panel.getByRole("button", { name: "完成", exact: true }),
      };
      const barBox = (await bar(page).boundingBox())!;
      for (const [name, part] of Object.entries(parts)) {
        await expect(part, `${name} is wholly on the screen`).toBeInViewport({ ratio: 1 });
        const box = (await part.boundingBox())!;
        expect(box.y + box.height <= barBox.y || box.y >= barBox.y + barBox.height, `${name} is clear of the bar`).toBe(true);
      }
      expect(await panel.evaluate((element) => element.scrollHeight - element.clientHeight), "nothing to scroll to").toBeLessThanOrEqual(0);
      expect(await smallButtonsIn(panel), "tempo panel buttons under 44×44").toEqual([]);
      await parts["−5"].click();
      await expect(parts.value.locator("b")).toHaveText(String(original - 5));
      await parts.reset.click();
      await expect(parts.value.locator("b")).toHaveText(String(original));
      await parts.done.click();
      await expect(panel).toHaveCount(0);
    });
  }

  test("a screen too short for the tempo panel lets it scroll to 完成", async ({ page }, testInfo) => {
    test.skip(!isPhoneProject(testInfo), "a phone's window");
    await openSong(page, songWithPages(3));
    await page.setViewportSize({ width: 568, height: 230 }); // no room is left for the score itself
    await tempoButton(page).click();
    await expect(tempoPanel(page).locator(".tempo-panel-value")).toBeInViewport({ ratio: 1 });
    const done = tempoPanel(page).getByRole("button", { name: "完成", exact: true });
    await done.scrollIntoViewIfNeeded();
    await expect(done).toBeInViewport({ ratio: 1 });
    await done.click();
    await expect(tempoPanel(page)).toHaveCount(0);
  });

  test("opening the drawer closes an open popover", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await tempoButton(page).click();
    await expect(tempoPanel(page)).toBeVisible();
    // The scrim takes the tap beside the panel: closing first is how the drawer button is reached.
    await page.keyboard.press("Escape");
    await menuButton(page).click();
    await expect(scoreMenu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await bar(page).getByRole("button", { name: "控制", exact: true }).click();
    await expect(scoreMenu(page)).toHaveCount(0);
    await expect(tempoPanel(page)).toHaveCount(0);
  });

  test("the new controls are at least 44×44, on screen and uncovered, with the menu's buttons too", async ({ page }) => {
    await openSong(page, songWithPages(3));
    const controls = [
      { name: "譜面", locator: menuButton(page) },
      { name: "BPM value", locator: tempoButton(page) },
      { name: "previous measure", locator: bar(page).getByRole("button", { name: "上一小節", exact: true }) },
      { name: "next measure", locator: bar(page).getByRole("button", { name: "下一小節", exact: true }) },
      { name: "back to library", locator: page.getByRole("button", { name: "返回曲庫", exact: true }) },
    ];
    expect(await controlProblems(page, controls)).toEqual([]);
    const menu = await openScoreMenu(page);
    expect(await smallButtonsIn(menu), "譜面 menu buttons under 44×44").toEqual([]);
    expect(await controlProblems(page, (await menu.getByRole("button").all()).map((locator, index) => ({ name: `menu button ${index + 1}`, locator })))).toEqual([]);
    expect(await horizontalScrollers(page)).toEqual([]);
  });
});

test.describe("whole page or fit width without a choice", () => {
  /** Open the song with this stored practice-settings record (or none) and return the mode it shows. */
  async function openWith(page: Page, song: FixtureSong, record: object | null): Promise<void> {
    if (record) {
      await page.addInitScript(([id, value]) => localStorage.setItem(`practice-settings:${id}`, value), [song.id, JSON.stringify(record)] as const);
    }
    await openSong(page, song);
  }

  test("an iPad held sideways opens in fit width; upright, the phone and the desktop open the whole page", async ({ page }, testInfo) => {
    const song = songWithPages(1);
    await openWith(page, song, null);
    const sideways = testInfo.project.name.endsWith("-ipad-landscape");
    await expect(scoreDocument(page)).toHaveClass(sideways ? /mode-continuous/ : /mode-page/);
    if (sideways) {
      // Fit width fills the score area instead of the desktop's 870px column.
      const widths = await page.evaluate(() => ({
        page: document.querySelector(".pdf-document .pdf-page")!.getBoundingClientRect().width,
        area: (document.querySelector(".score-viewport") as HTMLElement).clientWidth,
      }));
      expect(widths.page, "the page is as wide as the score area allows").toBeGreaterThan(Math.min(870, widths.area - 40));
      await expect(menuButton(page)).toContainText("連續");
    }
    expect(await horizontalScrollers(page)).toEqual([]);
  });

  test("a stored choice wins over the default", async ({ page }, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the default differs from whole page only on the iPad");
    const song = songWithPages(1);
    const sideways = testInfo.project.name.endsWith("-ipad-landscape");
    // Choose the mode this screen does not open in by itself.
    await openWith(page, song, { version: 6, displayMode: sideways ? "page" : "continuous" });
    await expect(scoreDocument(page)).toHaveClass(sideways ? /mode-page/ : /mode-continuous/);
  });

  test("an older build's saved settings and a BPM change do not count as a choice", async ({ page }, testInfo) => {
    test.skip(!testInfo.project.name.endsWith("-ipad-landscape"), "the default is fit width only on the iPad held sideways");
    const song = songWithPages(1);
    // Every save of an older build wrote the mode on screen, which was "page" unless 連續 was picked.
    await openWith(page, song, { version: 5, speed: 1, playbackBpm: 90, displayMode: "page" });
    await expect(scoreDocument(page)).toHaveClass(/mode-continuous/);
    await bar(page).getByRole("button", { name: "BPM 加一", exact: true }).click();
    const stored = await page.evaluate((id) => JSON.parse(localStorage.getItem(`practice-settings:${id}`) ?? "null"), song.id);
    expect(stored).toMatchObject({ version: 6, displayMode: null });
    // Upright the same song shows the whole page: nothing was stored as a choice.
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(scoreDocument(page)).toHaveClass(/mode-page/);
  });
});

test("the phone's top line has 「‹ 曲庫」 and a readable title; the bottom bar has only playing controls", async ({ page }, testInfo) => {
  test.skip(!isPhoneProject(testInfo), "the phone layout");
  const song = songWithPages(3);
  await openSong(page, song);
  const header = page.locator(".score-header");
  const back = header.getByRole("button", { name: "返回曲庫", exact: true });
  const title = header.getByRole("heading", { level: 1, name: song.title, exact: true });
  await expect(back).toBeVisible();
  await expect(title).toBeVisible();
  await expect(bar(page).getByRole("button", { name: "返回曲庫" })).toBeHidden();
  await expect(bar(page).getByRole("heading")).toBeHidden();

  const boxes = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return { header: box(".score-header"), viewport: box(".score-viewport"), bar: box("header.topbar"), title: box(".score-header-title") };
  });
  expect(boxes.header.bottom, "the top line is above the score").toBeLessThanOrEqual(boxes.viewport.top + 1);
  expect(boxes.bar.top, "the bar is below the score").toBeGreaterThanOrEqual(boxes.viewport.bottom - 1);
  expect(boxes.title.width, "the title has most of the line").toBeGreaterThan(180);
  // The whole title is there to read (two lines at most before it is cut).
  expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

  await backToLibrary(page);
});

test("on a 360px phone with three-digit bars the bottom bar keeps two rows and every control on screen", async ({ page }, testInfo) => {
  test.skip(!isPhoneProject(testInfo), "the phone layout");
  await page.setViewportSize({ width: 360, height: 780 });
  await openSong(page, songWithPages(3));
  const next = bar(page).getByRole("button", { name: "下一小節", exact: true });
  await next.click();
  await loopGroup(page).getByRole("button", { name: /^A / }).click();
  await next.click();
  await loopGroup(page).getByRole("button", { name: /^B / }).click();
  // Long part: put three-digit numbers into the bar's own markup (the synthetic songs are short).
  await page.evaluate(() => {
    document.querySelector(".bar-measure")!.innerHTML = '<span class="bar-word">第 </span>123<span class="bar-word"> 小節</span>';
    document.querySelector(".bar-loop-range")!.innerHTML = '<span class="bar-word">第 </span>112–116<span class="bar-word"> 小節</span>';
  });
  const rows = await bar(page).evaluate((header) => new Set(Array.from(header.querySelectorAll("button"))
    .filter((button) => button.checkVisibility()).map((button) => Math.round(button.getBoundingClientRect().top))).size);
  expect(rows, "rows of buttons in the bottom bar").toBeLessThanOrEqual(2);
  expect(await controlProblems(page, [
    { name: "play", locator: bar(page).locator(".play-button") },
    { name: "next measure", locator: next },
    { name: "BPM plus", locator: bar(page).getByRole("button", { name: "BPM 加一", exact: true }) },
    { name: "clear loop", locator: loopGroup(page).getByRole("button", { name: "清除循環", exact: true }) },
    { name: "control drawer", locator: bar(page).getByRole("button", { name: "控制", exact: true }) },
  ])).toEqual([]);
  expect(await bar(page).locator(".bar-loop-range").evaluate((element) => element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
});

for (const width of [375, 360]) {
  test(`on a ${width}px phone the 循環 slot hints 「按 A」 then 「按 B」 without growing`, async ({ page }, testInfo) => {
    test.skip(!isPhoneProject(testInfo), "the phone layout");
    await page.setViewportSize({ width, height: 780 });
    await openSong(page, songWithPages(3));
    const loop = loopGroup(page);
    const slot = loop.locator(".bar-loop-slot");
    const hint = slot.locator(".bar-loop-hint");
    const slotWidth = () => slot.evaluate((element) => element.getBoundingClientRect().width);
    const width0 = await slotWidth();
    // Up to 380px the words around the numbers go (the bar keeps two rows), so the hint shortens the same way:
    // innerText is what shows, the markup still holds the whole sentence.
    await expect(hint).toHaveText("按 A", { useInnerText: true });
    await expect(hint).toHaveText("按 A 設起點");
    expect(await hint.evaluate((element) => element.scrollWidth <= element.clientWidth + 0.5), "the hint fits in the slot").toBe(true);
    await loop.getByRole("button", { name: "A 設為起點", exact: true }).click();
    await expect(hint).toHaveText("按 B", { useInnerText: true });
    expect(await hint.evaluate((element) => element.scrollWidth <= element.clientWidth + 0.5), "the hint fits in the slot").toBe(true);
    expect(await slotWidth(), "the hint does not widen the slot").toBeCloseTo(width0, 0);
    const rows = await bar(page).evaluate((header) => new Set(Array.from(header.querySelectorAll("button"))
      .filter((button) => button.checkVisibility()).map((button) => Math.round(button.getBoundingClientRect().top))).size);
    expect(rows, "rows of buttons in the bottom bar").toBeLessThanOrEqual(2);
  });
}

test("the desktop keeps its score toolbar and has no 譜面 line", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "the desktop layout");
  await openSong(page, songWithPages(3));
  await expect(page.locator(".score-header")).toBeHidden();
  await expect(menuButton(page)).toBeHidden();
  await expect(page.getByRole("group", { name: "樂譜顯示模式", exact: true }).filter({ visible: true }).getByRole("button", { name: "連續", exact: true })).toBeVisible();
  await expect(scoreDocument(page)).toHaveClass(/mode-page/);
});

test.describe("the desktop player", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
  test.beforeEach(({}, testInfo) => {
    test.skip(isTouchProject(testInfo), "the score toolbar is the desktop layout's; the iPad and phone have the 譜面 menu");
  });

  test("the score toolbar offers the score source only in developer mode", async ({ page }) => {
    const song = songWithPages(3);
    await openSong(page, song);
    await expect(page.getByRole("button", { name: "原始 PDF", exact: true })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "樂譜來源切換", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "辨識譜", exact: true })).toHaveCount(0);

    await openSong(page, song, { path: "/?dev=1" });
    const source = page.getByRole("group", { name: "樂譜來源切換", exact: true });
    await expect(source.getByRole("button", { name: "原始 PDF", exact: true })).toHaveAttribute("aria-pressed", "true");
    await source.getByRole("button", { name: "辨識譜", exact: true }).click();
    await expect(page.locator(".recognized-score-document")).toBeVisible();
  });

  test("switching to continuous or recognized score at a later measure lands there immediately without jumping to top", async ({ page }) => {
    const song = songWithPages(3);
    await openSong(page, song, { path: "/?dev=1" });
    await expect(scoreDocument(page)).toHaveClass(/mode-page/);
    await goToMeasure20(page);

    // Whole page -> continuous: check immediately (without waiting for smooth scroll animation).
    await page.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "連續", exact: true }).click();
    await expect(scoreDocument(page)).toHaveClass(/mode-continuous/);
    const contScroll = await scoreViewport(page).evaluate((el) => el.scrollTop);
    expect(contScroll, "continuous mode must not start at scrollTop = 0").toBeGreaterThan(0);
    expect(await currentMeasureInView(page), "current measure is already in view after switching to continuous").toBe(true);

    // Switch back to whole page, then original -> recognized score.
    await page.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "整頁", exact: true }).click();
    await expect(scoreDocument(page)).toHaveClass(/mode-page/);
    await expect(page.locator(".bar-measure")).toHaveText("第 20 小節");

    await page.getByRole("group", { name: "樂譜來源切換", exact: true }).getByRole("button", { name: "辨識譜", exact: true }).click();
    await expect(page.locator(".recognized-score-page:not(.is-loading)")).toBeVisible();
    const recScroll = await scoreViewport(page).evaluate((el) => el.scrollTop);
    expect(recScroll, "recognized score must not start at scrollTop = 0").toBeGreaterThan(0);
    expect(await currentMeasureInView(page), "current measure is already in view when recognized score finishes rendering").toBe(true);
  });
});
