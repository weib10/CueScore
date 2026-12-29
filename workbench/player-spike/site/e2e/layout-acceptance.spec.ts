import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  expect, expectKnownIssue, horizontalScrollers, isTouchProject, openLibrary, openSong, openSongMenu, songWithPages, test, visiblePlayButton, folderManagerButton,
} from "./fixtures";

// The Phase 2 acceptance bar for the three layouts. Each check is its own test, so
// an expected failure in one project cannot hide another; checks that fail today are
// listed per project in knownIssues.ts until the layout work fixes them.

type Layout = "desktop" | "tablet" | "mobile";

/** What useLayoutMode() must answer in each Playwright project ("<browser>-<viewport>"). */
function expectedLayout(testInfo: TestInfo): Layout {
  const viewport = testInfo.project.name.replace(/^[a-z]+-/, "");
  if (viewport === "desktop") return "desktop";
  if (viewport === "phone") return "mobile";
  return "tablet";
}

test("library root carries this device's data-layout", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-data-layout");
  await openLibrary(page);
  await expect(page.locator("main.library-app")).toHaveAttribute("data-layout", expectedLayout(testInfo));
});

test("player root carries this device's data-layout", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "player-data-layout");
  await openSong(page, songWithPages(3));
  await expect(page.locator("main.practice-app")).toHaveAttribute("data-layout", expectedLayout(testInfo));
});

/**
 * Every visible, enabled, non-inert interactive element smaller than 44×44 CSS px,
 * one line per kind of control ("button.back-button 返回曲庫: 72×40"), with the
 * smallest size seen and how many there are. Measure hotspots on the score and
 * range inputs (their thumb is drawn by the browser) are left out.
 */
function smallTouchTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const minimum = 44;
    const selector = "button, a[href], input, select, summary, [role=button], [role=tab]";
    const found = new Map<string, { width: number; height: number; count: number }>();
    for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (element.closest(".measure-hotspot") || element.matches("input[type=range], input[type=hidden]")) continue;
      if (element.matches(":disabled, [aria-disabled=true]") || element.closest("[inert]")) continue;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.width >= minimum && box.height >= minimum) continue;
      // State classes (active, is-practicing, marked) would split one control into several lines.
      const classes = Array.from(element.classList).filter((name) => !/^(active|marked|is-.+)$/.test(name));
      // A trailing count in the text (the filter pills' "練習中 3") changes as other tests write; leave it out.
      const label = (element.getAttribute("aria-label")
        ?? (element.textContent ?? "").replace(/\s*\d+\s*$/, "")).replace(/\s+/g, " ").trim().slice(0, 24);
      const key = `${element.tagName.toLowerCase()}${classes.map((name) => `.${name}`).join("")} ${label}`.trim();
      const entry = found.get(key) ?? { width: Infinity, height: Infinity, count: 0 };
      found.set(key, {
        width: Math.min(entry.width, Math.round(box.width)),
        height: Math.min(entry.height, Math.round(box.height)),
        count: entry.count + 1,
      });
    }
    return Array.from(found, ([key, { width, height, count }]) => `${key}: ${width}×${height}${count > 1 ? ` (×${count})` : ""}`).sort();
  });
}

test("library touch targets are at least 44×44 px on touch layouts", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch-target sizes apply to the iPad and phone layouts");
  expectKnownIssue(testInfo, "library-touch-targets");
  await openLibrary(page);
  expect(await smallTouchTargets(page), "interactive elements smaller than 44×44 CSS px").toEqual([]);
});

test("the song sheet's touch targets are at least 44×44 px on touch layouts", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch-target sizes apply to the iPad and phone layouts");
  expectKnownIssue(testInfo, "library-dialog-touch-targets");
  await openLibrary(page);
  await openSongMenu(page, songWithPages(3));
  expect(await smallTouchTargets(page), "interactive elements smaller than 44×44 CSS px with a ⋯ sheet open").toEqual([]);
});

/** Collect requests that would change the folders or import (these checks only read). */
function folderWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/(folders\/|songs\/[^/]+\/folder$|import$)/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  return writes;
}

/** Open 管理資料夾 and wait for its list. */
async function openManageFolders(page: Page) {
  await (await folderManagerButton(page)).click();
  const dialog = page.getByRole("dialog", { name: "我的資料夾" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "改名 合奏 A", exact: true })).toBeVisible();
  return dialog;
}

/** For each control, scrolled into view: what is on top at its centre, when that is not the control. */
async function coveredControls(controls: Array<{ name: string; locator: Locator }>): Promise<string[]> {
  const covered: string[] = [];
  for (const { name, locator } of controls) {
    await locator.scrollIntoViewIfNeeded();
    const cover = await locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (top && (top === element || element.contains(top))) return null;
      if (!top) return "nothing: its centre is outside the viewport";
      const classes = typeof top.className === "string" && top.className.trim() ? `.${top.className.trim().split(/\s+/).join(".")}` : "";
      return `${top.tagName.toLowerCase()}${classes}`;
    });
    if (cover) covered.push(`${name}: the topmost element at its centre is ${cover}`);
  }
  return covered;
}

test("the folder dialogs' touch targets are at least 44×44 px on touch layouts", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch-target sizes apply to the iPad and phone layouts");
  expectKnownIssue(testInfo, "library-dialog-touch-targets");
  const writes = folderWrites(page);
  await openLibrary(page);
  const dialog = await openManageFolders(page);
  expect(await smallTouchTargets(page), "管理資料夾").toEqual([]);
  // Renaming and the delete question only change the row; nothing is sent until 儲存 or 刪除資料夾.
  await dialog.getByRole("button", { name: "改名 獨奏", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: "獨奏 的新名稱" })).toBeFocused();
  expect(await smallTouchTargets(page), "管理資料夾 while renaming").toEqual([]);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.getByRole("button", { name: "刪除 空資料夾", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "刪除資料夾", exact: true })).toBeVisible();
  expect(await smallTouchTargets(page), "管理資料夾 asking before a delete").toEqual([]);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const importDialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
  await expect(importDialog.getByLabel("放進資料夾")).toBeVisible();
  expect(await smallTouchTargets(page), "import dialog with its folder field").toEqual([]);
  await importDialog.getByRole("button", { name: "取消", exact: true }).click();
  expect(writes, "requests that change folders").toEqual([]);
});

test("only the phone's folder row scrolls sideways; desktop and iPad wrap it", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-no-horizontal-overflow");
  const writes = folderWrites(page);
  // 未分類 is the last folder button: the phone has to scroll it into view by itself.
  await page.addInitScript(() => localStorage.setItem("library-folder", "unfiled"));
  await openLibrary(page);
  const row = page.getByRole("group", { name: "依資料夾篩選曲目", exact: true });
  const last = row.getByRole("button").last();
  await expect(last).toHaveAttribute("aria-pressed", "true");
  const size = await row.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth, overflowX: getComputedStyle(element).overflowX }));
  if (expectedLayout(testInfo) === "mobile") {
    expect(size.overflowX).toBe("auto");
    expect(size.scroll, "the phone's folder row holds more than fits").toBeGreaterThan(size.client);
    const lines = await row.getByRole("button").evaluateAll((buttons) => new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size);
    expect(lines, "folder buttons on one line").toBe(1);
    await expect.poll(() => last.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const frame = button.parentElement!.getBoundingClientRect();
      return box.left >= frame.left - 1 && box.right <= frame.right + 1;
    }), { message: "the selected folder is scrolled into view" }).toBe(true);
    const manage = await page.getByRole("button", { name: "更多", exact: true }).boundingBox();
    expect(manage && manage.x >= 0 && manage.x + manage.width <= (page.viewportSize()?.width ?? 0), "the folder management entry point stays on screen").toBe(true);
  } else {
    expect(size.scroll, "the folder row wraps instead of scrolling").toBeLessThanOrEqual(size.client);
  }
  expect(await horizontalScrollers(page), "the library").toEqual([]);
  await openManageFolders(page);
  expect(await horizontalScrollers(page), "with 管理資料夾 open").toEqual([]);
  expect(await page.locator(".manage-folders-modal").evaluate((element) => element.scrollWidth <= element.clientWidth), "inside the dialog").toBe(true);
  expect(writes, "requests that change folders").toEqual([]);
});

test("the library's folder, search and filter controls are not covered by anything", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-controls-unobstructed");
  const writes = folderWrites(page);
  await openLibrary(page);
  const folders = page.getByRole("group", { name: "依資料夾篩選曲目", exact: true });
  const pills = page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true });
  const covered = await coveredControls([
    { name: "folder 全部", locator: folders.getByRole("button").first() },
    { name: "the first folder", locator: folders.getByRole("button").nth(1) },
    { name: "管理資料夾", locator: page.getByRole("button", { name: expectedLayout(testInfo) === "mobile" ? "更多" : "管理資料夾", exact: true }) },
    { name: "search", locator: page.getByRole("searchbox", { name: "搜尋曲名" }) },
    ...["全部", "練習中", "待練", "不練了"].map((label, index) => ({ name: `pill ${label}`, locator: pills.getByRole("button").nth(index) })),
    { name: "a row's title button", locator: page.locator(".song-row-open").first() },
    { name: "a row's ⋯ button", locator: page.locator(".song-row-more").first() },
  ]);
  const dialog = await openManageFolders(page);
  covered.push(...await coveredControls([
    { name: "dialog close", locator: dialog.getByRole("button", { name: "關閉", exact: true }) },
    { name: "move 獨奏 up", locator: dialog.getByRole("button", { name: "上移 獨奏", exact: true }) },
    { name: "rename 獨奏", locator: dialog.getByRole("button", { name: "改名 獨奏", exact: true }) },
    { name: "delete 獨奏", locator: dialog.getByRole("button", { name: "刪除 獨奏", exact: true }) },
    { name: "new folder name", locator: dialog.getByRole("textbox", { name: "新資料夾名稱" }) },
    { name: "create", locator: dialog.getByRole("button", { name: "＋ 建立", exact: true }) },
    { name: "done", locator: dialog.getByRole("button", { name: "完成", exact: true }) },
  ]));
  expect(covered, "controls hidden under another element").toEqual([]);
  expect(writes, "requests that change folders").toEqual([]);
});

test("player touch targets are at least 44×44 px on touch layouts", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "touch-target sizes apply to the iPad and phone layouts");
  expectKnownIssue(testInfo, "player-touch-targets");
  await openSong(page, songWithPages(3));
  expect(await smallTouchTargets(page), "interactive elements smaller than 44×44 CSS px").toEqual([]);
});

test("the player's key controls are not covered by anything", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "player-key-controls-unobstructed");
  await openSong(page, songWithPages(3));
  const controls = [
    { name: "back to library", locator: page.getByRole("button", { name: "返回曲庫", exact: true }) },
    { name: "play/pause", locator: visiblePlayButton(page) },
    { name: "previous measure", locator: page.getByRole("button", { name: "上一小節", exact: true }) },
    { name: "next measure", locator: page.getByRole("button", { name: "下一小節", exact: true }) },
  ];
  if (isTouchProject(testInfo)) {
    // The iPad and phone bar: the drawer button, BPM −/+ and the A–B loop.
    const bar = page.locator("header.topbar");
    const loop = bar.getByRole("group", { name: "樂譜 A–B 循環", exact: true });
    controls.push(
      { name: "control drawer", locator: bar.getByRole("button", { name: "控制", exact: true }) },
      { name: "BPM minus", locator: bar.getByRole("button", { name: "BPM 減一", exact: true }) },
      { name: "BPM plus", locator: bar.getByRole("button", { name: "BPM 加一", exact: true }) },
      { name: "loop A", locator: loop.getByRole("button", { name: /^A / }) },
      { name: "loop B", locator: loop.getByRole("button", { name: /^B / }) },
    );
  }
  // The practice-status switch exists only where the layout shows it (knownIssues.ts lists where it does not).
  for (const button of await page.getByRole("group", { name: "練習狀態", exact: true }).getByRole("button").all()) {
    if (await button.isVisible()) controls.push({ name: `practice status ${await button.textContent()}`, locator: button });
  }
  const covered: string[] = [];
  for (const { name, locator } of controls) {
    await locator.scrollIntoViewIfNeeded();
    const cover = await locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (top && (top === element || element.contains(top))) return null;
      if (!top) return "nothing: its centre is outside the viewport";
      const classes = typeof top.className === "string" && top.className.trim() ? `.${top.className.trim().split(/\s+/).join(".")}` : "";
      return `${top.tagName.toLowerCase()}${classes}`;
    });
    if (cover) covered.push(`${name}: the topmost element at its centre is ${cover}`);
  }
  expect(covered, "key controls hidden under another element").toEqual([]);
});

test("rotating the iPad keeps the player mounted and playing", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("-ipad-landscape"), "rotation starts from the iPad landscape viewport");
  expectKnownIssue(testInfo, "rotation-keeps-player");
  await openSong(page, songWithPages(3));
  await expect(page.locator(".score-viewport .pdf-document"), "an iPad held sideways opens in fit width").toHaveClass(/mode-continuous/);

  // An expando property survives only as long as the DOM node does; a remount replaces the node.
  const tagged = await page.evaluate(() => {
    const names: string[] = [];
    for (const selector of ["aside.control-panel", ".score-viewport", ".score-viewport .pdf-document", ".youtube-section", ".youtube-player-shell", ".score-header", ".bar-loop"]) {
      const element = document.querySelector(selector) as (Element & { cuescoreMountTag?: string }) | null;
      if (!element) continue;
      element.cuescoreMountTag = selector;
      names.push(selector);
    }
    return names;
  });
  expect(tagged, "elements tagged before rotating").toEqual(expect.arrayContaining([
    "aside.control-panel", ".score-viewport", ".score-viewport .pdf-document", ".youtube-section", ".score-header", ".bar-loop",
  ]));

  // Playwright's WebKit build for Windows has no Web Audio: check identity only there, as the play test does.
  const hasWebAudio = await page.evaluate(() => typeof window.AudioContext === "function");
  const playButton = visiblePlayButton(page);
  const position = page.locator(".local-transport-card input.timeline-slider");
  if (hasWebAudio) {
    await playButton.click();
    await expect(playButton).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  } else {
    testInfo.annotations.push({ type: "note", description: "no Web Audio in this browser build: playback part skipped" });
  }

  for (const size of [{ width: 820, height: 1180 }, { width: 1180, height: 820 }]) {
    const before = Number(await position.inputValue());
    await page.setViewportSize(size);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const lost = await page.evaluate((selectors) => selectors.filter((selector) => (
      (document.querySelector(selector) as (Element & { cuescoreMountTag?: string }) | null)?.cuescoreMountTag !== selector
    )), tagged);
    expect(lost, `elements replaced after resizing to ${size.width}×${size.height}`).toEqual([]);
    await expect(page.locator("main.practice-app")).toHaveAttribute("data-layout", "tablet");
    // No fit has been chosen, so the score follows the device: fit width sideways, whole page upright.
    await expect(page.locator(".score-viewport .pdf-document")).toHaveClass(size.width > size.height ? /mode-continuous/ : /mode-page/);
    if (hasWebAudio) {
      await expect(playButton, `still playing at ${size.width}×${size.height}`).toHaveAttribute("aria-label", "暫停樂譜");
      await expect.poll(async () => Number(await position.inputValue()), { message: "the score position keeps moving" }).toBeGreaterThan(before);
    }
  }
});
