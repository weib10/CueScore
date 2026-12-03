import type { Page } from "@playwright/test";
import {
  chooseWholePage, drawer, expect, expectPageImageLoaded, horizontalScrollers, isTouchProject, openDrawerTab, openSong, openSongFromLibrary,
  songWithPages, test,
} from "./fixtures";

// Score zoom (樂譜大小): 75 / 100 / 125 / 150 % on the iPad and phone, set in the drawer's 練習與譜面 tab.
// A zoomed page is a wider (or narrower) proportional box and .score-viewport scrolls; nothing else may.

type Zoom = 75 | 125 | 150;
const levels: Zoom[] = [75, 125, 150];

const zoomGroup = (page: Page) => page.getByRole("group", { name: "樂譜大小", exact: true });
const scoreViewport = (page: Page) => page.locator(".score-viewport");

/** The page the player shows now (the first mounted, visible one): its box on screen. */
function pageBox(page: Page) {
  return page.locator(".pdf-document .pdf-page-slot:not(.is-hidden-page) .pdf-page:not(.is-loading)").first();
}

async function closeDrawer(page: Page): Promise<void> {
  await page.getByRole("button", { name: "關閉控制抽屜", exact: true }).click();
  await expect(page.getByRole("button", { name: "控制", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(drawer(page)).toHaveAttribute("inert", "");
}

/** Open the drawer, pick a score size (and optionally the display mode) and close the drawer again. */
async function chooseZoom(page: Page, zoom: Zoom | 100, mode?: "整頁" | "符合寬度"): Promise<void> {
  await openDrawerTab(page, "練習與譜面");
  if (mode) {
    await page.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: mode, exact: true }).click();
  }
  await zoomGroup(page).getByRole("button", { name: `${zoom}%`, exact: true }).click();
  await expect(zoomGroup(page).getByRole("button", { name: `${zoom}%`, exact: true })).toHaveAttribute("aria-pressed", "true");
  await closeDrawer(page);
}

async function widthOf(locator: ReturnType<typeof pageBox>): Promise<number> {
  return locator.evaluate((element) => element.getBoundingClientRect().width);
}

/** Wait for the smooth scroll that follows a zoom change or a click to stop. */
async function scrollSettled(page: Page): Promise<void> {
  let last = "";
  await expect.poll(async () => {
    const now = await scoreViewport(page).evaluate((element) => `${element.scrollLeft},${element.scrollTop}`);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [150, 150, 150, 250], message: "the score has stopped scrolling" }).toBe(true);
}

/** Whether the bar's hotspot sits fully inside the score area's visible box. */
function measureInView(page: Page, measure: number): Promise<boolean> {
  return page.evaluate((number) => {
    const area = document.querySelector(".score-viewport")!.getBoundingClientRect();
    const spot = Array.from(document.querySelectorAll(".measure-hotspot"))
      .find((element) => element.getAttribute("aria-label") === `跳到第 ${number} 小節` && element.getBoundingClientRect().width > 0);
    if (!spot) return false;
    const box = spot.getBoundingClientRect();
    return box.left >= area.left - 1 && box.right <= area.right + 1 && box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
  }, measure);
}

test.describe("score zoom on the iPad and phone", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
  test.beforeEach(({}, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the 樂譜大小 control exists on the iPad and phone layouts only");
  });

  test("at 100% the score has no zoom state and does not scroll sideways", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await expect(scoreViewport(page)).not.toHaveAttribute("data-score-zoom", /.*/);
    expect(await horizontalScrollers(page)).toEqual([]);
    await openDrawerTab(page, "練習與譜面");
    await expect(zoomGroup(page).getByRole("button", { name: "100%", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(zoomGroup(page).getByRole("button")).toHaveText(["75%", "100%", "125%", "150%"]);
  });

  test("at 150% the page is wider than the score area, which scrolls sideways and nothing else does", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await chooseZoom(page, 150, "符合寬度");
    await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "150");

    const metrics = await page.evaluate(() => {
      const area = document.querySelector(".score-viewport") as HTMLElement;
      const box = document.querySelector(".pdf-page")!.getBoundingClientRect();
      const root = document.scrollingElement ?? document.documentElement;
      return {
        pageWidth: box.width, areaWidth: area.clientWidth, areaScrollWidth: area.scrollWidth,
        documentScrollWidth: root.scrollWidth, documentWidth: root.clientWidth,
      };
    });
    expect(metrics.pageWidth, "the page box is wider than the score area").toBeGreaterThan(metrics.areaWidth);
    expect(metrics.areaScrollWidth, "the score area scrolls sideways").toBeGreaterThan(metrics.areaWidth);
    expect(metrics.documentScrollWidth, "the document does not").toBeLessThanOrEqual(metrics.documentWidth);

    // It really scrolls to the far edge of the page, not just in principle.
    const reached = await scoreViewport(page).evaluate((element) => {
      element.style.scrollBehavior = "auto";
      element.scrollLeft = element.scrollWidth;
      const box = document.querySelector(".pdf-page")!.getBoundingClientRect();
      return { scrollLeft: element.scrollLeft, pageRight: box.right, areaRight: element.getBoundingClientRect().right };
    });
    expect(reached.scrollLeft).toBeGreaterThan(0);
    expect(reached.pageRight, "the right edge of the page can be brought into view").toBeLessThanOrEqual(reached.areaRight + 1);

    expect(await horizontalScrollers(page, { exceptScoreViewport: true }), "any other scroller or the page").toEqual([]);
  });

  for (const zoom of levels) {
    test(`in whole-page mode ${zoom}% sizes the page against its 100% box`, async ({ page }) => {
      // An iPad held sideways opens in fit width by itself: choose whole page for this song first.
      await chooseWholePage(page, songWithPages(3));
      await openSong(page, songWithPages(3));
      const atHundred = await widthOf(pageBox(page));
      await chooseZoom(page, zoom);
      await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", String(zoom));
      const zoomed = await widthOf(pageBox(page));
      const ratio = zoomed / atHundred;
      // Whatever fits the page at 100% (the area's height or its width), the page is that many percent of it.
      expect(ratio, `page width ${zoomed}px against ${atHundred}px at 100%`).toBeCloseTo(zoom / 100, 1);
      expect(await horizontalScrollers(page, { exceptScoreViewport: true })).toEqual([]);
    });

    test(`in continuous mode ${zoom}% sets the page width to ${zoom}% exactly`, async ({ page }) => {
      await openSong(page, songWithPages(3));
      await chooseZoom(page, 100, "符合寬度");
      const atHundred = await widthOf(pageBox(page));
      await chooseZoom(page, zoom);
      expect(await widthOf(pageBox(page)) / atHundred).toBeCloseTo(zoom / 100, 2);
    });

    test(`at ${zoom}% clicking a measure hotspot makes that measure current`, async ({ page }) => {
      await openSong(page, songWithPages(3));
      await chooseZoom(page, zoom);
      const target = zoom === 75 ? 3 : zoom === 125 ? 2 : 4;
      const hotspot = page.getByRole("button", { name: `跳到第 ${target} 小節`, exact: true });
      await expect(page.locator(".bar-measure")).toHaveText("第 1 小節");
      await scrollSettled(page);
      await hotspot.scrollIntoViewIfNeeded();
      await scrollSettled(page);
      await hotspot.click();
      await expect(page.locator(".bar-measure")).toHaveText(`第 ${target} 小節`);
      await expect(hotspot).toHaveClass(/is-current/);
    });

    test(`at ${zoom}% the hotspots and the current-bar box stay at their percentage of the page`, async ({ page }) => {
      await openSong(page, songWithPages(3));
      await chooseZoom(page, zoom);
      const drift = await page.evaluate(() => {
        const worst: string[] = [];
        const spots = Array.from(document.querySelectorAll<HTMLElement>(".pdf-page-slot:not(.is-hidden-page) .measure-hotspot"));
        for (const spot of spots) {
          // Each hotspot against its own page: fit width (an iPad held sideways) stacks every page.
          const box = spot.closest(".pdf-page")!.getBoundingClientRect();
          const rect = spot.getBoundingClientRect();
          const wanted = { left: parseFloat(spot.style.left) / 100, top: parseFloat(spot.style.top) / 100, width: parseFloat(spot.style.width) / 100, height: parseFloat(spot.style.height) / 100 };
          const got = { left: (rect.left - box.left) / box.width, top: (rect.top - box.top) / box.height, width: rect.width / box.width, height: rect.height / box.height };
          for (const key of ["left", "top", "width", "height"] as const) {
            if (Math.abs(got[key] - wanted[key]) > .003) worst.push(`${spot.getAttribute("aria-label")} ${key}: ${got[key].toFixed(4)} not ${wanted[key].toFixed(4)}`);
          }
        }
        return { count: spots.length, worst };
      });
      expect(drift.count, "hotspots on the page").toBeGreaterThan(0);
      expect(drift.worst).toEqual([]);
      await expect(page.locator(".measure-hotspot.is-current .playhead-line").first()).toBeAttached();
    });
  }

  test("the chosen size is still there after a reload", async ({ page }) => {
    const song = songWithPages(3);
    await openSong(page, song);
    await chooseZoom(page, 125);
    expect(await page.evaluate(() => localStorage.getItem("score-zoom"))).toBe("125");

    await page.reload();
    // The address (#song=…) keeps the open song, so the player comes back by itself.
    await expect(page.getByRole("heading", { level: 1, name: song.title, exact: true })).toBeVisible();
    await expectPageImageLoaded(page, 1);
    await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "125");
    await openDrawerTab(page, "練習與譜面");
    await expect(zoomGroup(page).getByRole("button", { name: "125%", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(zoomGroup(page).getByRole("button", { name: "100%", exact: true })).toHaveAttribute("aria-pressed", "false");
  });

  test("a size saved here is kept for the next song too", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await chooseZoom(page, 150);
    await page.getByRole("button", { name: "返回曲庫" }).click();
    await openSongFromLibrary(page, songWithPages(1));
    await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "150");
  });

  for (const mode of ["整頁", "符合寬度"] as const) {
    test(`changing the size keeps the current measure in view (${mode})`, async ({ page }) => {
      if (mode === "整頁") await chooseWholePage(page, songWithPages(3));
      await openSong(page, songWithPages(3));
      if (mode === "符合寬度") await chooseZoom(page, 100, "符合寬度");
      const target = 8;
      const hotspot = page.getByRole("button", { name: `跳到第 ${target} 小節`, exact: true });
      await hotspot.click();
      await expect(page.locator(".bar-measure")).toHaveText(`第 ${target} 小節`);
      await chooseZoom(page, 150);
      await expect.poll(() => measureInView(page, target), { message: "the measure is inside the score area" }).toBe(true);
      await scrollSettled(page);
      expect(await measureInView(page, target)).toBe(true);
      await chooseZoom(page, 75);
      await expect.poll(() => measureInView(page, target)).toBe(true);
    });
  }
});

test("the desktop has no zoom control, and a saved size does not apply there", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "this checks the desktop layout");
  await page.addInitScript(() => localStorage.setItem("score-zoom", "150"));
  await openSong(page, songWithPages(3));
  await expect(zoomGroup(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "125%", exact: true })).toHaveCount(0);
  await expect(page.getByText("樂譜大小")).toHaveCount(0);
  await expect(scoreViewport(page)).not.toHaveAttribute("data-score-zoom", /.*/);
  expect(await horizontalScrollers(page)).toEqual([]);
});
