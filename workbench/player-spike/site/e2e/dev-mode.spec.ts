import type { Locator, Page } from "@playwright/test";
import {
  chooseWholePage, drawer, expect, expectHoldsStill, expectPageImageLoaded, horizontalScrollers, isTouchProject, openDrawerTab, openLibrary, openSong,
  openSongFromLibrary, songWithPages, test,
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

test.describe("before/after comparison", () => {
  // make_e2e_library.py gives the three-page song a baseline with known differences (BASELINE_* there).
  const song = songWithPages(3);
  const strip = (page: Page) => page.locator('[data-dev-view="compare"]');
  const changeList = (page: Page, name: string) => strip(page).getByRole("group", { name, exact: true });
  const measureText = (page: Page, touch: boolean) => page.locator(touch ? ".bar-measure" : ".local-transport-card .now-copy strong");
  const pageBoxes = (page: Page, pageNumber: number, side: "after" | "before") => page.locator(`.pdf-page[data-page="${pageNumber}"] .dev-box.is-${side}`);
  const labelsOf = (boxes: Locator) => boxes.evaluateAll((all) => all.map((box) => `${box.getAttribute("data-dev-box")}${box.classList.contains("is-changed") ? "*" : ""}`));

  test("with a baseline, the strip lists what changed, draws both sets of boxes and jumps to a change", async ({ page }, testInfo) => {
    const touch = isTouchProject(testInfo);
    await chooseWholePage(page, song);
    await openSong(page, song, { path: "/?dev=1" });

    await expect(changeList(page, "框有變的小節")).toContainText("框有變 7");
    await expect(changeList(page, "框有變的小節").getByRole("button")).toHaveText(["3", "10–11", "13", "18", "24–25"]);
    await expect(changeList(page, "內容有變的小節")).toContainText("內容有變 4");
    await expect(changeList(page, "內容有變的小節").getByRole("button")).toHaveText(["5", "7", "24–25"]);
    const views = strip(page).getByRole("group", { name: "小節框比對", exact: true });
    await expect(views.getByRole("button", { name: "改動後", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".dev-box")).toHaveCount(0);

    // Choosing 對照 turns the boxes on, both sets, without moving a control.
    const both = views.getByRole("button", { name: "對照", exact: true });
    await expectHoldsStill(page.locator("main.practice-app"), () => both.click(), {
      message: "choosing 對照", target: both,
      until: async () => {
        await expect(both).toHaveAttribute("aria-pressed", "true");
        await expect(pageBoxes(page, 1, "after")).toHaveCount(8);
      },
    });
    expect(await labelsOf(pageBoxes(page, 1, "after"))).toEqual(["1", "2", "3*", "4", "5", "6", "7", "8"]);
    expect(await labelsOf(pageBoxes(page, 1, "before"))).toEqual(["1", "2", "3*", "4", "5", "6", "7", "8"]);
    // The two sets differ in line style, not only in colour, and the legend shows both styles.
    await expect(pageBoxes(page, 1, "after").first()).toHaveCSS("border-top-style", "solid");
    await expect(pageBoxes(page, 1, "before").first()).toHaveCSS("border-top-style", "dashed");
    await expect(strip(page).locator(".dev-swatch.is-after")).toHaveCSS("border-top-style", "solid");
    await expect(strip(page).locator(".dev-swatch.is-before")).toHaveCSS("border-top-style", "dashed");
    expect(await horizontalScrollers(page, { exceptScoreViewport: true }), "nothing scrolls sideways").toEqual([]);

    // A change jumps to its measure: 13 is on page 2 now (the baseline had it on page 3).
    await changeList(page, "框有變的小節").getByRole("button", { name: "13", exact: true }).click();
    await expect(measureText(page, touch)).toHaveText("第 13 小節");
    await expectPageImageLoaded(page, 2);
    expect(await labelsOf(pageBoxes(page, 2, "after"))).toContain("13*");
    expect(await labelsOf(pageBoxes(page, 2, "before")), "the baseline drew 13 elsewhere").not.toContain("13*");

    // 18 shared 17's rectangle in the baseline: one dashed box labelled with the range.
    await changeList(page, "框有變的小節").getByRole("button", { name: "18", exact: true }).click();
    await expect(measureText(page, touch)).toHaveText("第 18 小節");
    await expectPageImageLoaded(page, 3);
    expect(await labelsOf(pageBoxes(page, 3, "before"))).toEqual(["13*", "17–18*", "19", "20", "21", "22", "23", "25*"]);
    expect(await labelsOf(pageBoxes(page, 3, "after"))).toEqual(["17", "18*", "19", "20", "21", "22", "23", "24*"]);

    await changeList(page, "內容有變的小節").getByRole("button", { name: "7", exact: true }).click();
    await expect(measureText(page, touch)).toHaveText("第 7 小節");

    await views.getByRole("button", { name: "改動前", exact: true }).click();
    await expect(page.locator(".dev-box.is-after")).toHaveCount(0);
    await expect(pageBoxes(page, 1, "before")).toHaveCount(8);
  });

  test("without a baseline, one line says so and only the plain boxes are drawn", async ({ page }, testInfo) => {
    await openSong(page, songWithPages(1), { path: "/?dev=1" });
    await expect(strip(page)).toHaveText("沒有改動前的基準檔，只畫目前的小節框。");
    await expect(page.getByRole("button", { name: "對照", exact: true })).toHaveCount(0);
    if (isTouchProject(testInfo)) {
      await page.getByRole("button", { name: /^譜面/ }).click();
      await page.getByRole("dialog", { name: "譜面設定" }).getByRole("button", { name: "小節框", exact: true }).click();
      await page.keyboard.press("Escape");
    } else {
      await page.locator(".score-toolbar").getByRole("button", { name: "小節框", exact: true }).click();
    }
    await expect(page.locator(".dev-box.is-after").first()).toBeVisible();
    await expect(page.locator(".dev-box.is-before")).toHaveCount(0);
    await expect(page.locator(".dev-box.is-changed")).toHaveCount(0);
  });

  /** The name this layout gives the original score in its source switch: the toolbar's (desktop) or the 譜面 menu's (iPad, phone). */
  const originalName = (touch: boolean) => (touch ? "原始 PDF" : "真實樂譜");
  const scoreMenu = (page: Page) => page.getByRole("dialog", { name: "譜面設定" });

  /** Switch the score source with the control this layout has; the 譜面 menu stays open (touch) for the caller to look at. */
  async function chooseSource(page: Page, touch: boolean, source: "original" | "recognized"): Promise<void> {
    if (touch) {
      if (!(await scoreMenu(page).isVisible())) await page.getByRole("button", { name: /^譜面/ }).click();
      await scoreMenu(page).getByRole("group", { name: "譜面來源", exact: true })
        .getByRole("button", { name: source === "original" ? "原始 PDF" : "辨識譜", exact: true }).click();
    } else {
      await page.getByRole("group", { name: "樂譜來源切換", exact: true })
        .getByRole("button", { name: source === "original" ? "真實樂譜" : "辨識樂譜", exact: true }).click();
    }
  }

  async function closeScoreMenu(page: Page, touch: boolean): Promise<void> {
    if (!touch) return;
    await page.keyboard.press("Escape");
    await expect(scoreMenu(page)).toHaveCount(0);
  }

  test("in the recognized score the strip offers no box control, keeps the MusicXML list and brings the full strip back", async ({ page }, testInfo) => {
    const touch = isTouchProject(testInfo);
    await chooseWholePage(page, song);
    await openSong(page, song, { path: "/?dev=1" });
    const views = strip(page).getByRole("group", { name: "小節框比對", exact: true });
    const boxSwitch = (name: string) => views.getByRole("button", { name, exact: true });
    const fullStrip = async (pressed: string) => {
      await expect(views).toBeVisible();
      await expect(boxSwitch(pressed)).toHaveAttribute("aria-pressed", "true");
      await expect(strip(page).locator(".dev-compare-legend")).toBeVisible();
      await expect(changeList(page, "框有變的小節")).toContainText("框有變 7");
      await expect(changeList(page, "內容有變的小節")).toContainText("內容有變 4");
      await expect(strip(page).locator(".dev-compare-note")).toHaveCount(0);
    };
    await fullStrip("改動後");
    const fullHeight = (await strip(page).boundingBox())!.height;

    // Boxes off, 改動後: the recognized score draws no box, so the strip has no switch, legend or box list, and says where they are.
    await chooseSource(page, touch, "recognized");
    await expect(page.locator(".recognized-score-document")).toBeVisible();
    const recognizedStrip = async () => {
      await expect(views).toHaveCount(0);
      await expect(strip(page).locator(".dev-compare-legend")).toHaveCount(0);
      await expect(changeList(page, "框有變的小節")).toHaveCount(0);
      await expect(strip(page).locator(".dev-compare-note")).toHaveText(`小節框的比對要切回「${originalName(touch)}」才看得到。`);
      await expect(strip(page)).not.toContainText("框有變");
      await expect(page.locator(".dev-box")).toHaveCount(0);
      await expect(changeList(page, "內容有變的小節")).toContainText("內容有變 4");
      await expect(changeList(page, "內容有變的小節").getByRole("button")).toHaveText(["5", "7", "24–25"]);
    };
    await recognizedStrip();
    // The developer-mode 小節框 switch is not offered there either (the toolbar, the 譜面 menu and the drawer already leave it out).
    await expect(touch ? scoreMenu(page).getByRole("button", { name: "小節框", exact: true }) : page.getByRole("button", { name: "小節框", exact: true })).toHaveCount(0);
    await closeScoreMenu(page, touch);
    expect((await strip(page).boundingBox())!.height, "the strip keeps its height between the two views").toBe(fullHeight);

    // A MusicXML change takes the player to that measure of the recognized score, and does not turn the boxes on behind the view.
    const current = page.locator(".recognized-score-document .measure-hotspot.is-current");
    await changeList(page, "內容有變的小節").getByRole("button", { name: "7", exact: true }).click();
    await expect(measureText(page, touch)).toHaveText("第 7 小節");
    await expect(current).toHaveAttribute("data-measure-ids", /(^|\s)measure-6(\s|$)/);
    await changeList(page, "內容有變的小節").getByRole("button", { name: "24–25", exact: true }).click();
    await expect(measureText(page, touch)).toHaveText("第 24 小節");
    await expect(current).toHaveAttribute("data-measure-ids", /(^|\s)measure-23(\s|$)/);
    await recognizedStrip();

    // Back on the original score: the strip is whole again with the state the user left (boxes were off, 改動後).
    await chooseSource(page, touch, "original");
    await closeScoreMenu(page, touch);
    await fullStrip("改動後");
    await expect(page.locator(".dev-box")).toHaveCount(0);
    expect((await strip(page).boundingBox())!.height).toBe(fullHeight);

    // The same with 對照 chosen (which turns the boxes on): both sets are still drawn on return. Measure 24, where the
    // jump left the player, is on page 3.
    await boxSwitch("對照").click();
    await expect(pageBoxes(page, 3, "after")).toHaveCount(8);
    await chooseSource(page, touch, "recognized");
    await expect(page.locator(".recognized-score-document")).toBeVisible();
    await closeScoreMenu(page, touch);
    await recognizedStrip();
    await chooseSource(page, touch, "original");
    await closeScoreMenu(page, touch);
    await fullStrip("對照");
    await expectPageImageLoaded(page, 3);
    expect(await labelsOf(pageBoxes(page, 3, "before"))).toEqual(["13*", "17–18*", "19", "20", "21", "22", "23", "25*"]);
    expect(await labelsOf(pageBoxes(page, 3, "after"))).toEqual(["17", "18*", "19", "20", "21", "22", "23", "24*"]);
  });

  test("with no usable baseline the recognized score's strip does not claim to draw boxes", async ({ page }, testInfo) => {
    const touch = isTouchProject(testInfo);
    const view = `「${originalName(touch)}」`;
    // No baseline files at all (the one-page song has none), then a baseline file the server cannot give.
    await openSong(page, songWithPages(1), { path: "/?dev=1" });
    await expect(strip(page)).toHaveText("沒有改動前的基準檔，只畫目前的小節框。");
    await chooseSource(page, touch, "recognized");
    await closeScoreMenu(page, touch);
    await expect(page.locator(".recognized-score-document")).toBeVisible();
    await expect(strip(page)).toHaveText(`沒有改動前的基準檔，小節框要切回${view}才看得到。`);
    await chooseSource(page, touch, "original");
    await closeScoreMenu(page, touch);
    await expect(strip(page)).toHaveText("沒有改動前的基準檔，只畫目前的小節框。");

    await page.route(/measure-map\.before\.json$/, (route) => route.fulfill({ status: 500, body: "no" }));
    await openSong(page, song, { path: "/?dev=1" });
    await expect(strip(page)).toHaveText("基準檔讀不到，只畫目前的小節框。");
    await chooseSource(page, touch, "recognized");
    await closeScoreMenu(page, touch);
    await expect(page.locator(".recognized-score-document")).toBeVisible();
    await expect(strip(page)).toHaveText(`基準檔讀不到，小節框要切回${view}才看得到。`);
    await expect(strip(page)).not.toContainText("只畫");
  });
});
