import type { Page, TestInfo } from "@playwright/test";
import {
  expect, expectKnownIssue, isTouchProject, openLibrary, openSong, songWithPages, test, visiblePlayButton,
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

  // An expando property survives only as long as the DOM node does; a remount replaces the node.
  const tagged = await page.evaluate(() => {
    const names: string[] = [];
    for (const selector of ["aside.control-panel", ".score-viewport", ".score-viewport .pdf-document", ".youtube-section", ".youtube-player-shell"]) {
      const element = document.querySelector(selector) as (Element & { cuescoreMountTag?: string }) | null;
      if (!element) continue;
      element.cuescoreMountTag = selector;
      names.push(selector);
    }
    return names;
  });
  expect(tagged, "elements tagged before rotating").toEqual(expect.arrayContaining(["aside.control-panel", ".score-viewport", ".score-viewport .pdf-document", ".youtube-section"]));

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
    if (hasWebAudio) {
      await expect(playButton, `still playing at ${size.width}×${size.height}`).toHaveAttribute("aria-label", "暫停樂譜");
      await expect.poll(async () => Number(await position.inputValue()), { message: "the score position keeps moving" }).toBeGreaterThan(before);
    }
  }
});
