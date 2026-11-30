import type { Page, TestInfo } from "@playwright/test";
import { drawer, expect, isTouchProject, openDrawerTab, openLibrary, openSong, songWithPages, test } from "./fixtures";

// The iPad and phone control drawer: the desktop side panel (aside.control-panel), restyled as a
// side drawer (iPad landscape) or a bottom sheet (iPad portrait, phone), opened from the bar.

const isLandscapeTablet = (testInfo: TestInfo) => testInfo.project.name.endsWith("-ipad-landscape");

/**
 * How much of the drawer's box can be seen, as a fraction of its area: the part inside both the
 * viewport and the workspace, which clips it (overflow: hidden) above the phone's bottom bar.
 */
function drawerOnScreen(page: Page): Promise<number> {
  return drawer(page).evaluate((element) => {
    const box = element.getBoundingClientRect();
    const clip = element.closest(".workspace")!.getBoundingClientRect();
    const width = Math.max(0, Math.min(box.right, window.innerWidth, clip.right) - Math.max(box.left, 0, clip.left));
    const height = Math.max(0, Math.min(box.bottom, window.innerHeight, clip.bottom) - Math.max(box.top, 0, clip.top));
    return box.width * box.height ? (width * height) / (box.width * box.height) : 0;
  });
}

/**
 * Every element from `selector` up to the document root whose computed display is none,
 * for each element the selector matches; [] means the YouTube player can initialise.
 */
function displayNoneAncestors(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((target) => {
    const found: string[] = [];
    for (const start of Array.from(document.querySelectorAll(target))) {
      for (let node: Element | null = start; node; node = node.parentElement) {
        if (getComputedStyle(node).display === "none") {
          found.push(`${target}: ${node.tagName.toLowerCase()}.${Array.from(node.classList).join(".")}`);
        }
      }
    }
    return found;
  }, selector);
}

test("the control drawer opens from the bar and closes again", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  await openSong(page, songWithPages(3));
  const toggle = page.getByRole("button", { name: "控制", exact: true });

  // Closed: still mounted, but off screen, inert and hidden from assistive technology.
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(drawer(page)).toHaveAttribute("inert", "");
  await expect(drawer(page)).toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => drawerOnScreen(page)).toBe(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(drawer(page)).not.toHaveAttribute("inert", /.*/);
  await expect(drawer(page)).not.toHaveAttribute("aria-hidden", /.*/);
  await expect.poll(() => drawerOnScreen(page), { message: "the open drawer is fully on screen" }).toBeGreaterThan(.99);
  await expect(page.getByRole("tab", { name: "混音", exact: true })).toHaveAttribute("aria-selected", "true");

  // The side drawer closes with ✕; the bottom sheets with the grab handle. The other way is hidden.
  const close = page.getByRole("button", { name: "關閉控制抽屜", exact: true });
  await expect(close).toHaveCount(1);
  await expect(close).toHaveClass(isLandscapeTablet(testInfo) ? /drawer-close/ : /drawer-grab/);
  await close.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(drawer(page)).toHaveAttribute("inert", "");
  await expect.poll(() => drawerOnScreen(page)).toBe(0);

  // The bar's button toggles it too, and Escape closes it.
  await toggle.click();
  await expect.poll(() => drawerOnScreen(page)).toBeGreaterThan(.99);
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => drawerOnScreen(page)).toBe(0);

  if (!isLandscapeTablet(testInfo)) {
    // A bottom sheet dims the score behind it; tapping the dimmed score closes the sheet.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const scrim = page.locator(".drawer-scrim");
    await expect(scrim).toBeVisible();
    const box = (await scrim.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + 20);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(scrim).toHaveCount(0);
  }
});

test("each drawer tab shows its own controls", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  await openSong(page, songWithPages(3));
  const panel = (name: string) => page.getByRole("tabpanel", { name, exact: true });

  await openDrawerTab(page, "混音");
  await expect(panel("混音").getByRole("slider", { name: "樂譜播放位置" })).toBeVisible();
  await expect(panel("混音").getByRole("button", { name: "回到開頭" })).toBeVisible();
  await expect(panel("混音").getByRole("slider", { name: "樂譜 BPM" })).toBeVisible();
  await expect(panel("混音").getByRole("button", { name: /^原速/ })).toBeVisible();
  await expect(panel("混音").getByRole("slider", { name: "Clarinet 3 音量" })).toBeVisible();
  await expect(panel("混音").getByRole("button", { name: "跟譜打拍" })).toBeVisible();
  // The bar has −1 ▶ +1, so the drawer's copies are hidden.
  await expect(panel("混音").getByRole("button", { name: "上一小節" })).toHaveCount(0);
  await expect(drawer(page).locator(".local-transport-card .play-button")).toBeHidden();

  await openDrawerTab(page, "YouTube");
  await expect(panel("YouTube").locator(".youtube-section-toggle")).toBeVisible();
  await expect(page.getByRole("slider", { name: "樂譜播放位置" })).toBeHidden();

  await openDrawerTab(page, "練習與譜面");
  const status = panel("練習與譜面");
  await expect(status.getByRole("group", { name: "練習狀態", exact: true })).toBeVisible();
  await expect(status.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "連續" })).toBeVisible();
  await expect(status.getByRole("switch", { name: /深色/ })).toBeVisible();
  await expect(status).toContainText("原始分部譜");
  await expect(page.locator(".youtube-section-toggle")).toBeHidden();

  await openDrawerTab(page, "獨立節拍器");
  const metronome = panel("獨立節拍器");
  await expect(metronome.getByRole("heading", { name: "獨立節拍器" })).toBeVisible();
  await expect(metronome.getByRole("button", { name: "開始打拍" })).toBeVisible();
  await expect(metronome.getByRole("spinbutton", { name: "節拍器速度 BPM" })).toBeVisible();
  await expect(status.getByRole("group", { name: "練習狀態", exact: true })).toBeHidden();
});

test("the YouTube section never sits under display:none, in any drawer state", async ({ page }, testInfo) => {
  await openSong(page, songWithPages(3));
  const selectors = [".youtube-section", ".youtube-player-shell"];
  const check = async (state: string) => {
    for (const selector of selectors) {
      expect(await displayNoneAncestors(page, selector), `${selector} with ${state}`).toEqual([]);
    }
  };
  await expect(page.locator(".youtube-section")).toHaveCount(1);
  await check("the player just opened");
  if (!isTouchProject(testInfo)) return;

  // The section keeps its node (it is never unmounted) through every drawer state.
  await page.locator(".youtube-section").evaluate((element) => { (element as Element & { mountTag?: string }).mountTag = "kept"; });
  for (const tab of ["混音", "練習與譜面", "獨立節拍器", "YouTube"] as const) {
    await openDrawerTab(page, tab);
    await check(`the drawer open on ${tab}`);
  }
  await page.getByRole("tab", { name: "混音", exact: true }).click();
  await page.getByRole("button", { name: "控制", exact: true }).click();
  await expect(drawer(page)).toHaveAttribute("inert", "");
  await check("the drawer closed on 混音");
  expect(await page.locator(".youtube-section").evaluate((element) => (element as Element & { mountTag?: string }).mountTag)).toBe("kept");
});

test("the desktop keeps its side panel and shows no drawer controls", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "the desktop layout only");
  await openSong(page, songWithPages(3));
  for (const selector of [".bar-controls", ".drawer-head", ".drawer-scrim", "[role=tablist]", "[role=tabpanel]"]) {
    await expect(page.locator(selector), selector).toBeHidden();
  }
  await expect(page.getByRole("button", { name: "控制", exact: true })).toHaveCount(0);
  const aside = drawer(page);
  await expect(aside).not.toHaveAttribute("inert", /.*/);
  await expect(aside).not.toHaveAttribute("aria-hidden", /.*/);
  expect(await aside.evaluate((element) => {
    const style = getComputedStyle(element);
    return { display: style.display, position: style.position, transform: style.transform };
  })).toEqual({ display: "grid", position: "static", transform: "none" });
  // The side panel's own transport, loop and practice switch are all there, side by side with the score.
  for (const name of ["回到開頭", "上一小節", "下一小節"]) await expect(aside.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(aside.locator(".local-transport-card .play-button")).toBeVisible();
  await expect(aside.getByText("樂譜 A–B 循環")).toBeVisible();
  await expect(page.locator("header.topbar").getByRole("group", { name: "練習狀態", exact: true })).toBeVisible();
  await expect(page.locator(".score-toolbar")).toBeVisible();
  const [asideBox, scoreBox] = [await aside.boundingBox(), await page.locator(".score-panel").boundingBox()];
  expect(asideBox!.x).toBeGreaterThanOrEqual(scoreBox!.x + scoreBox!.width - 1);
  expect(Math.round(asideBox!.width)).toBe(390);
});

test("the phone library folds help, the YouTube list and the theme into a ⋯ menu", async ({ page }, testInfo) => {
  await openLibrary(page);
  const header = page.locator("header.library-header");
  const more = header.getByRole("button", { name: "更多", exact: true });
  if (!testInfo.project.name.endsWith("-phone")) {
    // Desktop and iPad show the buttons themselves.
    await expect(more).toBeHidden();
    for (const name of ["？ 使用說明", "YouTube 清單"]) await expect(header.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(header.getByRole("switch", { name: /深色模式/ })).toBeVisible();
    return;
  }
  for (const name of ["？ 使用說明", "YouTube 清單"]) await expect(header.getByRole("button", { name, exact: true })).toBeHidden();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  const menu = page.getByRole("group", { name: "更多選項", exact: true });
  await expect(menu.getByRole("button", { name: "？ 使用說明", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "YouTube 清單", exact: true })).toBeVisible();
  await expect(menu.getByRole("switch", { name: /深色模式/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();

  // A tap outside closes it too.
  await more.click();
  await expect(menu).toBeVisible();
  await page.locator(".library-intro .eyebrow").click({ position: { x: 4, y: 4 } });
  await expect(menu).toHaveCount(0);

  // A menu item does its job and closes the menu.
  await more.click();
  await menu.getByRole("button", { name: "？ 使用說明", exact: true }).click();
  await expect(menu).toHaveCount(0);
  const help = page.getByRole("dialog", { name: "怎麼使用" });
  await expect(help).toBeVisible();
  await expect(help.getByRole("link", { name: "授權" })).toBeVisible();
  await expect(help.getByRole("link", { name: "原始碼" })).toBeVisible();
});

test("the library footer links are 44 px tall tap areas on the iPad and hidden on the phone", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch layouts only");
  await openLibrary(page);
  const footer = page.locator("footer.app-footer");
  if (testInfo.project.name.endsWith("-phone")) {
    await expect(footer).toBeHidden();
    return;
  }
  for (const link of await footer.getByRole("link").all()) {
    await link.scrollIntoViewIfNeeded();
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await expect(footer.getByRole("link")).toHaveCount(2);
});
