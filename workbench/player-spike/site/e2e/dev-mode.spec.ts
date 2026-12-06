import type { Locator, Page } from "@playwright/test";
import {
  chooseWholePage, drawer, expect, expectHoldsStill, isTouchProject, openDrawerTab, openLibrary, openSong, openSongFromLibrary, songWithPages, test,
} from "./fixtures";

// Developer mode (?dev=1) adds debugging views. A normal visit must show none of them, mention none of
// them, and not even ask the server for what they show.

/** Every element a developer view draws carries data-dev-view. */
const devViews = (page: Page) => page.locator("[data-dev-view]");

/** Record the requests the page makes for developer-only data. */
function watchDevRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/health" || /\.before\.[^/]+$/.test(path)) seen.push(path);
  });
  return seen;
}

test.describe("build stamp", () => {
  test("developer mode names the running build in a corner of the library and the player", async ({ page }) => {
    const health = await (await page.request.get("/api/health")).json() as { appVersion: string; appCommit: string | null };
    // test-e2e.ps1 builds from a Git checkout, often with uncommitted work in it.
    expect(health.appCommit, "the build recorded its source commit").toMatch(/^[0-9a-f]{7,}(\+dirty)?$/);
    const expected = `${health.appCommit} ${health.appVersion}`;

    await openLibrary(page, "/?dev=1");
    const stamp = page.locator(".dev-build-stamp");
    await expect(stamp).toHaveText(expected);
    await expect(stamp).toHaveCSS("pointer-events", "none");
    await expect(stamp).toHaveCSS("position", "fixed");

    await openSongFromLibrary(page, songWithPages(3));
    await expect(stamp).toHaveText(expected);
    await expect(stamp).toHaveCSS("pointer-events", "none");
  });

  test("a normal visit shows no developer view and asks for no developer data", async ({ page }) => {
    const requests = watchDevRequests(page);
    await openLibrary(page);
    await openSongFromLibrary(page, songWithPages(3));
    await expect(page.getByRole("img", { name: "樂譜第 1 頁", exact: true })).toBeVisible();
    await expect(devViews(page)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/commit|windows-native/);
    expect(requests, "requests for developer-only data").toEqual([]);
  });
});

test.describe("measure boxes", () => {
  const song = songWithPages(3);
  const boxes = (page: Page) => page.locator(".pdf-page:not(.is-loading) .dev-box").filter({ visible: true });
  const measureText = (page: Page, touch: boolean) => page.locator(touch ? ".bar-measure" : ".local-transport-card .now-copy strong");
  const scoreMenu = (page: Page) => page.getByRole("dialog", { name: "譜面設定" });

  /**
   * Every drawn box on a shown page against the hotspot of its first measure on the same page: the largest
   * difference of any edge, in CSS px, and the label size. A box drawn somewhere else would read the bars wrong.
   */
  function misalignment(page: Page): Promise<{ boxes: number; worst: number; fontSizes: string[] }> {
    return page.evaluate(() => {
      let worst = 0;
      const fontSizes = new Set<string>();
      const drawn = Array.from(document.querySelectorAll<HTMLElement>(".pdf-page .dev-box")).filter((box) => box.getBoundingClientRect().width > 0);
      for (const box of drawn) {
        const first = (box.dataset.devBox ?? "").split("–")[0];
        const spot = box.closest(".pdf-page")!.querySelector(`.measure-hotspot[aria-label="跳到第 ${first} 小節"]`);
        if (!spot) return { boxes: drawn.length, worst: Infinity, fontSizes: [] };
        const a = box.getBoundingClientRect();
        const b = spot.getBoundingClientRect();
        worst = Math.max(worst, Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom));
        fontSizes.add(getComputedStyle(box.querySelector(".dev-box-label")!).fontSize);
      }
      return { boxes: drawn.length, worst, fontSizes: [...fontSizes] };
    });
  }

  async function expectAligned(page: Page, when: string): Promise<void> {
    await expect.poll(async () => (await misalignment(page)).worst, { message: `every box sits on its bar ${when}` }).toBeLessThanOrEqual(1);
    const now = await misalignment(page);
    expect(now.boxes, `boxes drawn ${when}`).toBeGreaterThan(0);
    expect(now.fontSizes, `label size ${when}`).toEqual(["11px"]);
  }

  /** A tap in the middle of a drawn box still reaches the bar underneath. */
  async function expectTapThrough(page: Page, touch: boolean, label: string): Promise<void> {
    const box = boxes(page).and(page.locator(`[data-dev-box="${label}"]`)).first();
    await box.scrollIntoViewIfNeeded();
    const rect = (await box.boundingBox())!;
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await expect(measureText(page, touch)).toHaveText(`第 ${label} 小節`);
  }

  test("developer mode draws every measure box on the original score without moving a control", async ({ page }, testInfo) => {
    const touch = isTouchProject(testInfo);
    await chooseWholePage(page, song);
    await openSong(page, song, { path: "/?dev=1" });
    await expect(boxes(page)).toHaveCount(0);
    const firstPageLabels = ["1", "2", "3", "4", "5", "6", "7", "8"];
    const drawnOnPage1 = async () => {
      await expect(page.locator('.pdf-page[data-page="1"] .dev-box')).toHaveCount(8);
      expect(await page.locator('.pdf-page[data-page="1"] .dev-box').evaluateAll((all) => all.map((box) => box.getAttribute("data-dev-box")))).toEqual(firstPageLabels);
    };
    const main = page.locator("main.practice-app");

    if (touch) {
      await page.getByRole("button", { name: /^譜面/ }).click();
      const toggle: Locator = scoreMenu(page).getByRole("button", { name: "小節框", exact: true });
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await expectHoldsStill(main, () => toggle.click(), {
        message: "turning the measure boxes on in the 譜面 menu", target: toggle,
        until: async () => { await expect(toggle).toHaveAttribute("aria-pressed", "true"); await drawnOnPage1(); },
      });
      await page.keyboard.press("Escape");
      await expect(scoreMenu(page)).toHaveCount(0);
    } else {
      const toggle = page.locator(".score-toolbar").getByRole("button", { name: "小節框", exact: true });
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await expectHoldsStill(main, () => toggle.click(), {
        message: "turning the measure boxes on in the score toolbar", target: toggle,
        until: async () => { await expect(toggle).toHaveAttribute("aria-pressed", "true"); await drawnOnPage1(); },
      });
    }
    await expectAligned(page, "in whole-page mode");
    // The boxes take no taps: the bar under a box still answers, and its highlight stays visible.
    await expectTapThrough(page, touch, "3");
    await expect(page.locator(".measure-hotspot.is-current").filter({ visible: true })).toHaveCount(1);
    await expect(page.locator(".dev-box-layer").first()).toHaveCSS("pointer-events", "none");

    if (touch) {
      // At the smallest and largest sizes, and in fit width, the boxes stay on their bars and the numbers keep their size.
      for (const size of ["75%", "150%"]) {
        await page.getByRole("button", { name: /^譜面/ }).click();
        await scoreMenu(page).getByRole("group", { name: "譜面大小", exact: true }).getByRole("button", { name: size, exact: true }).click();
        await page.keyboard.press("Escape");
        await expectAligned(page, `at ${size}`);
      }
      await page.getByRole("button", { name: /^譜面/ }).click();
      await scoreMenu(page).getByRole("group", { name: "譜面顯示", exact: true }).getByRole("button", { name: "符合寬度", exact: true }).click();
      await page.keyboard.press("Escape");
      await expectAligned(page, "in fit width");
      await expectTapThrough(page, touch, "5");

      // The drawer's 練習與譜面 tab has the same switch, showing the same state.
      await openDrawerTab(page, "練習與譜面");
      const drawerToggle = drawer(page).getByRole("button", { name: "小節框", exact: true });
      await expect(drawerToggle).toHaveAttribute("aria-pressed", "true");
      await drawerToggle.click();
      await expect(drawerToggle).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator(".dev-box")).toHaveCount(0);
    } else {
      // The desktop's other display mode: every page, one under the other.
      await page.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "連續", exact: true }).click();
      await expectAligned(page, "in continuous mode");
      await expectTapThrough(page, touch, "5");
      await page.locator(".score-toolbar").getByRole("button", { name: "小節框", exact: true }).click();
      await expect(page.locator(".dev-box")).toHaveCount(0);
    }
  });

  test("a normal visit has no measure box switch anywhere", async ({ page }, testInfo) => {
    await chooseWholePage(page, song);
    await openSong(page, song);
    await expect(page.getByRole("button", { name: "小節框", exact: true })).toHaveCount(0);
    if (isTouchProject(testInfo)) {
      await page.getByRole("button", { name: /^譜面/ }).click();
      await expect(scoreMenu(page)).toBeVisible();
      await expect(scoreMenu(page).getByRole("button", { name: "小節框", exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await openDrawerTab(page, "練習與譜面");
      await expect(drawer(page).getByRole("button", { name: "小節框", exact: true })).toHaveCount(0);
    }
    await expect(devViews(page)).toHaveCount(0);
  });
});
