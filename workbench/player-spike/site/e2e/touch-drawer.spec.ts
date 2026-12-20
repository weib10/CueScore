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
  await expect(status.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "符合寬度" })).toBeVisible();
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

test("the phone library folds the 聲部 switch, the pairing code, help, the YouTube list and the theme into a ⋯ menu", async ({ page }, testInfo) => {
  await openLibrary(page);
  const header = page.locator("header.library-header");
  const more = header.getByRole("button", { name: "更多", exact: true });
  // The host PC (this test's 127.0.0.1) is shown the code; it is read from the server, not from the page.
  const pairingCode = ((await (await page.request.get("/api/songs")).json()) as { pairingCode?: string | null }).pairingCode ?? null;
  if (!testInfo.project.name.endsWith("-phone")) {
    // Desktop and iPad show the buttons themselves, the pairing code with them.
    await expect(more).toBeHidden();
    if (pairingCode) await expect(header.locator(".library-actions > .pairing-code")).toContainText(pairingCode);
    for (const name of ["？ 使用說明", "YouTube 清單"]) await expect(header.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(header.getByRole("switch", { name: /深色模式/ })).toBeVisible();
    await expect(header.getByRole("group", { name: "聲部", exact: true })).toBeVisible();
    await expect(header.locator(".brand-detail"), "the switch names the instrument").toBeHidden();
    return;
  }
  await expect(header.getByRole("group", { name: "聲部", exact: true })).toHaveCount(0);
  await expect(header.locator(".brand-detail"), "the phone names the instrument after the app's name").toHaveText(" · Clarinet 3");
  for (const name of ["？ 使用說明", "YouTube 清單"]) await expect(header.getByRole("button", { name, exact: true })).toBeHidden();
  await expect(header.locator(".library-actions > .pairing-code"), "the header itself shows no code on the phone").toBeHidden();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  const menu = page.getByRole("group", { name: "更多選項", exact: true });
  if (pairingCode) await expect(menu.locator(".pairing-code")).toContainText(pairingCode);
  await expect(menu.getByRole("button", { name: "？ 使用說明", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "YouTube 清單", exact: true })).toBeVisible();
  await expect(menu.getByRole("switch", { name: /深色模式/ })).toBeVisible();
  await expect(menu.getByRole("group", { name: "聲部", exact: true }).getByRole("button", { name: "Clarinet 3", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();

  // A tap outside closes it too.
  await more.click();
  await expect(menu).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "我的曲庫" }).click({ position: { x: 4, y: 4 } });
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


// Dragging the open drawer closed by its head: down for the bottom sheets, right for the side panel.

type Point = { x: number; y: number };

/** Opens the song, the drawer, and waits until its open transition has finished. */
async function openDrawerForDrag(page: Page) {
  await openSong(page, songWithPages(3));
  const toggle = page.getByRole("button", { name: "控制", exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => drawerOnScreen(page)).toBeGreaterThan(.99);
  return toggle;
}

/** Where a drag starts: the grab handle of a sheet; on the side panel (no handle) the top padding of the tab row. */
async function dragStart(page: Page, testInfo: TestInfo): Promise<Point> {
  if (isLandscapeTablet(testInfo)) {
    const box = (await page.locator(".drawer-head").boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + 3 };
  }
  const box = (await page.locator(".drawer-grab").boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** The point `distance` px from `start` toward closing (positive) or away from it (negative). */
const along = (testInfo: TestInfo, start: Point, distance: number): Point => (
  isLandscapeTablet(testInfo) ? { x: start.x + distance, y: start.y } : { x: start.x, y: start.y + distance }
);

/** A mouse drag in `steps` moves, with an optional pause before the button goes up. */
async function mouseDrag(page: Page, from: Point, to: Point, { steps = 8, restBeforeUp = 0 } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(from.x + ((to.x - from.x) * step) / steps, from.y + ((to.y - from.y) * step) / steps);
  }
  if (restBeforeUp) await page.waitForTimeout(restBeforeUp);
  await page.mouse.up();
}

const inlineTransform = (page: Page) => drawer(page).evaluate((element) => (element as HTMLElement).style.transform);
const inlineTransition = (page: Page) => drawer(page).evaluate((element) => (element as HTMLElement).style.transition);

/**
 * `focusBack`: the focus is on the bar's 控制 button again. Only where a press on the drag zone leaves the focus in the
 * drawer (Chromium on a button); WebKit does not focus a pressed button, and a press on padding blurs it.
 */
async function expectClosed(page: Page, toggle: ReturnType<Page["getByRole"]>, focusBack = false) {
  await expect(page.locator("main.practice-app")).toHaveAttribute("data-drawer", "closed");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(drawer(page)).toHaveAttribute("inert", "");
  await expect(drawer(page)).toHaveAttribute("aria-hidden", "true");
  if (focusBack) await expect(toggle).toBeFocused();
  await expect.poll(() => inlineTransform(page), { message: "the inline transform is cleared, the CSS closed state takes over" }).toBe("");
  await expect.poll(() => drawerOnScreen(page)).toBe(0);
}

async function expectStillOpen(page: Page) {
  await expect(page.locator("main.practice-app")).toHaveAttribute("data-drawer", "open");
  await expect(drawer(page)).not.toHaveAttribute("inert", /.*/);
  await expect.poll(() => inlineTransform(page), { message: "the inline transform is cleared, the drawer snaps back" }).toBe("");
  await expect.poll(() => inlineTransition(page)).toBe("");
  await expect.poll(() => drawerOnScreen(page)).toBeGreaterThan(.99);
}

test("dragging the head of the drawer past a quarter of it closes it, following the pointer on the way", async ({ page, browserName }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  const toggle = await openDrawerForDrag(page);
  const start = await dragStart(page, testInfo);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const middle = along(testInfo, start, 120);
  await page.mouse.move(middle.x, middle.y, { steps: 6 });
  // Mid-drag the drawer follows the pointer by inline style, with no transition.
  const transform = isLandscapeTablet(testInfo) ? /^translateX\(1[12]\d(\.\d+)?px\)$/ : /^translateY\(1[12]\d(\.\d+)?px\)$/;
  expect(await inlineTransform(page)).toMatch(transform);
  expect(await inlineTransition(page)).toBe("none");
  await expect(page.locator("main.practice-app")).toHaveAttribute("data-drawer", "open");
  const end = along(testInfo, start, 260);
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();

  await expectClosed(page, toggle, browserName === "chromium" && !isLandscapeTablet(testInfo));
  // A drag that closed it does not leave a tab switched or the next tap swallowed: it opens again with the bar's button.
  await toggle.click();
  await expectStillOpen(page);
  await page.getByRole("tab", { name: "YouTube", exact: true }).click();
  await expect(page.getByRole("tab", { name: "YouTube", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("a short drag snaps the drawer back, and a drag the other way does nothing", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  await openDrawerForDrag(page);
  const start = await dragStart(page, testInfo);

  await mouseDrag(page, start, along(testInfo, start, 20));
  await expectStillOpen(page);

  // Up on a sheet, left on the side panel: away from closing.
  await mouseDrag(page, start, along(testInfo, start, -150));
  await expectStillOpen(page);

  // Slow and under a quarter: a drag that stops before letting go is not a flick.
  await mouseDrag(page, start, along(testInfo, start, 90), { restBeforeUp: 250 });
  await expectStillOpen(page);
});

test("a quick flick of 90px closes the drawer", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  const toggle = await openDrawerForDrag(page);
  const start = await dragStart(page, testInfo);
  const end = along(testInfo, start, 90);
  // Pointer events made inside the page, 5ms apart, so the speed does not depend on how busy the test machine is.
  await page.evaluate(async ({ from, to }) => {
    const target = document.elementFromPoint(from.x, from.y)!;
    const fire = (type: string, x: number, y: number) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 7, isPrimary: true, pointerType: "touch", button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
    fire("pointerdown", from.x, from.y);
    for (let step = 1; step <= 3; step++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      fire("pointermove", from.x + ((to.x - from.x) * step) / 3, from.y + ((to.y - from.y) * step) / 3);
    }
    fire("pointerup", to.x, to.y);
  }, { from: start, to: end });
  await expectClosed(page, toggle);
});

test("a tap with a little jitter still taps; a drag that starts on a tab does not switch it", async ({ page, browserName }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  const toggle = await openDrawerForDrag(page);
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  const centre = async (name: string): Promise<Point> => {
    const box = (await tab(name).boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  // 5px of wobble is under the slop: the tab switches.
  const youtube = await centre("YouTube");
  await mouseDrag(page, youtube, { x: youtube.x + 3, y: youtube.y + 4 }, { steps: 2 });
  await expect(tab("YouTube")).toHaveAttribute("aria-selected", "true");
  await expectStillOpen(page);

  // Pressing on another tab and dragging 20px is a drag, not a click on that tab.
  const status = await centre("練習與譜面");
  await mouseDrag(page, status, along(testInfo, status, 20));
  await expect(tab("YouTube")).toHaveAttribute("aria-selected", "true");
  await expect(tab("練習與譜面")).toHaveAttribute("aria-selected", "false");
  await expectStillOpen(page);

  // The next real tap works straight away.
  await tab("練習與譜面").click();
  await expect(tab("練習與譜面")).toHaveAttribute("aria-selected", "true");

  // A tab drag that passes the threshold closes the drawer and selects nothing.
  const mix = await centre("混音");
  await mouseDrag(page, mix, along(testInfo, mix, 260));
  await expectClosed(page, toggle);

  // And the close button of the side panel or the grab handle of a sheet still closes it by a tap, with wobble.
  await toggle.click();
  await expectStillOpen(page);
  await expect(tab("混音")).toHaveAttribute("aria-selected", "false");
  const closeButton = page.getByRole("button", { name: "關閉控制抽屜", exact: true }).filter({ visible: true });
  const box = (await closeButton.boundingBox())!;
  const spot = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await mouseDrag(page, spot, { x: spot.x + 2, y: spot.y + 3 }, { steps: 2 });
  await expectClosed(page, toggle, browserName === "chromium");
});

test("a drag closes the drawer with real touch input (Chromium, through the DevTools protocol)", async ({ page, browserName }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  test.skip(browserName !== "chromium", "Input.dispatchTouchEvent is Chromium's; WebKit has no equivalent");
  const toggle = await openDrawerForDrag(page);
  const start = await dragStart(page, testInfo);
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { pointerTypes: string[] }).pointerTypes = seen;
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      document.addEventListener(type, (event) => seen.push(`${type}:${(event as PointerEvent).pointerType}`), true);
    }
  });

  const session = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", point?: Point) => session.send("Input.dispatchTouchEvent", {
    type, touchPoints: point ? [{ x: point.x, y: point.y }] : [],
  });
  await touch("touchStart", start);
  for (let step = 1; step <= 10; step++) {
    await touch("touchMove", along(testInfo, start, step * 26));
    await page.waitForTimeout(12);
  }
  await touch("touchEnd");

  await expectClosed(page, toggle);
  const seen = await page.evaluate(() => (window as unknown as { pointerTypes: string[] }).pointerTypes);
  expect(seen).toContain("pointerdown:touch");
  expect(seen).toContain("pointerup:touch");
  expect(seen, "the browser never took the gesture for a scroll").not.toContain("pointercancel:touch");
  await session.detach();
});

test("a touch drag that is too short snaps back and a touch tap on a tab still switches it", async ({ page, browserName }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  test.skip(browserName !== "chromium", "Input.dispatchTouchEvent is Chromium's; WebKit has no equivalent");
  await openDrawerForDrag(page);
  const start = await dragStart(page, testInfo);
  const session = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", point?: Point) => session.send("Input.dispatchTouchEvent", {
    type, touchPoints: point ? [{ x: point.x, y: point.y }] : [],
  });
  await touch("touchStart", start);
  for (let step = 1; step <= 4; step++) {
    await touch("touchMove", along(testInfo, start, step * 6));
    await page.waitForTimeout(12);
  }
  await page.waitForTimeout(200);
  await touch("touchEnd");
  await expectStillOpen(page);

  const youtube = page.getByRole("tab", { name: "YouTube", exact: true });
  const box = (await youtube.boundingBox())!;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch("touchStart", centre);
  await touch("touchEnd");
  await expect(youtube).toHaveAttribute("aria-selected", "true");
  await session.detach();
});

test("with reduced motion the drawer snaps and closes without animating", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const toggle = await openDrawerForDrag(page);
  expect(await drawer(page).evaluate((element) => parseFloat(getComputedStyle(element).transitionDuration))).toBeLessThan(.001);
  const start = await dragStart(page, testInfo);
  await mouseDrag(page, start, along(testInfo, start, 20));
  await expectStillOpen(page);
  await mouseDrag(page, start, along(testInfo, start, 260));
  await expectClosed(page, toggle);
});

test("a drawer tab does not inherit the scroll position of the tab before it", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  await openSong(page, songWithPages(3));
  await openDrawerTab(page, "混音");
  const maxScroll = await drawer(page).evaluate((element) => element.scrollHeight - element.clientHeight);
  test.skip(maxScroll <= 0, "the 混音 tab fits the drawer here, so there is nothing to scroll");

  await drawer(page).evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => drawer(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await page.getByRole("tab", { name: "練習與譜面", exact: true }).click();
  await expect(page.getByRole("tab", { name: "練習與譜面", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => drawer(page).evaluate((element) => element.scrollTop)).toBe(0);
  const group = page.getByRole("group", { name: "練習狀態", exact: true });
  await expect(group).toBeVisible();
  const [groupBox, headBox] = [await group.boundingBox(), await page.locator(".drawer-head").boundingBox()];
  expect(groupBox!.y, "the first card starts below the sticky head, not half cut off").toBeGreaterThanOrEqual(headBox!.y + headBox!.height - 1);
});
