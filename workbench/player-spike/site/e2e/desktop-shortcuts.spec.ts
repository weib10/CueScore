import type { Page, TestInfo } from "@playwright/test";
import {
  drawer, expect, expectPageImageLoaded, isTouchProject, openSong, songWithPages, test, visiblePlayButton,
} from "./fixtures";

// The desktop's keyboard shortcuts and its collapsible right column. A focused button keeps Space and
// Enter for itself (the other shortcuts work with it), so the tests move the focus off a button after a
// click before pressing keys, except where a test is about the focused button.

const song = () => songWithPages(3);
const hasAudio = (page: Page) => page.evaluate(() => typeof window.AudioContext === "function");

function skipOnTouch(testInfo: TestInfo) {
  test.skip(isTouchProject(testInfo), "the desktop layout only");
}

async function blur(page: Page) {
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
}

/** The readouts and controls the shortcuts change. */
function panel(page: Page) {
  return {
    measure: page.locator(".local-transport-card .now-copy strong"),
    bpm: page.locator(".control-card .section-heading output"),
    loopA: page.locator(".loop-actions button").first(),
    loopB: page.locator(".loop-actions button").last(),
    clearLoop: page.locator(".clear-loop"),
    beat: page.getByRole("button", { name: /跟譜打拍/ }),
    help: page.getByRole("dialog", { name: "快捷鍵" }),
    main: page.locator("main.practice-app"),
  };
}

async function openDesktopPlayer(page: Page, testInfo: TestInfo) {
  skipOnTouch(testInfo);
  await openSong(page, song());
  await blur(page);
  return panel(page);
}

test("← and → step to the previous and next measure", async ({ page }, testInfo) => {
  const { measure } = await openDesktopPlayer(page, testInfo);
  await expect(measure).toHaveText("第 1 小節");
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText("第 2 小節");
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText("第 3 小節");
  await page.keyboard.press("ArrowLeft");
  await expect(measure).toHaveText("第 2 小節");
});

test("the measure buttons are arrows that change only the measure, and stop at both ends of the song", async ({ page }, testInfo) => {
  const { measure, bpm } = await openDesktopPlayer(page, testInfo);
  const transport = page.locator(".local-transport-card .transport");
  const previous = transport.getByRole("button", { name: "上一小節", exact: true });
  const next = transport.getByRole("button", { name: "下一小節", exact: true });
  await expect(previous.locator("svg")).toBeVisible();
  await expect(next.locator("svg")).toBeVisible();
  await expect(previous).toHaveText("");
  await expect(next).toHaveText("");
  await expect(previous).toHaveAttribute("title", "上一小節（←）");
  await expect(next).toHaveAttribute("title", "下一小節（→）");
  const tempo = await bpm.textContent();
  await expect(previous, "nothing before the first measure").toBeDisabled();

  await next.click();
  await expect(measure).toHaveText("第 2 小節");
  await expect(bpm, "the tempo stays").toHaveText(tempo!);
  await page.locator(".bpm-controls").getByRole("button", { name: "BPM 加一", exact: true }).click();
  await expect(bpm).not.toHaveText(tempo!);
  await expect(measure, "the measure stays").toHaveText("第 2 小節");

  // The button just clicked goes disabled at the start; the keyboard still works from there.
  await previous.click();
  await expect(measure).toHaveText("第 1 小節");
  await expect(previous).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText("第 2 小節");

  for (let step = 0; step < 200 && await next.isEnabled(); step += 1) await next.click();
  await expect(next, "nothing after the last measure").toBeDisabled();
  const last = await measure.textContent();
  const slider = page.getByRole("slider", { name: "樂譜播放位置" });
  const beat = await slider.inputValue();
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText(last!);
  await expect(slider).toHaveValue(beat);
  await page.keyboard.press("ArrowLeft");
  await expect(measure).not.toHaveText(last!);
  await expect(next).toBeEnabled();
});

test("Home goes back to the start", async ({ page }, testInfo) => {
  const { measure } = await openDesktopPlayer(page, testInfo);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText("第 3 小節");
  await page.keyboard.press("Home");
  await expect(measure).toHaveText("第 1 小節");
});

test("Space plays and pauses", async ({ page }, testInfo) => {
  await openDesktopPlayer(page, testInfo);
  test.skip(!await hasAudio(page), "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  const play = visiblePlayButton(page);
  await expect(play).toHaveAttribute("aria-label", /播放樂譜|開始播放/);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-label", "播放樂譜");
});

test("the letter shortcuts work with a control focused after a mouse click; Space stays the button's own", async ({ page }, testInfo) => {
  const { loopA, loopB } = await openDesktopPlayer(page, testInfo);
  const play = visiblePlayButton(page);
  await play.click();
  // Chrome and Edge keep the focus on a clicked button; WebKit (like Safari) does not, so give it the focus too.
  await play.focus();
  await expect(play).toBeFocused();
  await page.keyboard.press("a");
  await expect(loopA).toHaveAttribute("aria-pressed", "true");
  await expect(loopA).not.toContainText("設為起點");
  await page.keyboard.press("b");
  await expect(loopB).toHaveAttribute("aria-pressed", "true");
  await expect(play).toBeFocused();
  if (await hasAudio(page)) {
    // Playing since the click: Space on the focused button toggles it once, not twice.
    await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
    await page.keyboard.press("Space");
    await expect(play).toHaveAttribute("aria-label", "播放樂譜");
    await page.waitForTimeout(300);
    await expect(play).toHaveAttribute("aria-label", "播放樂譜");
  }
});

test("A sets the loop start, in either case", async ({ page }, testInfo) => {
  const { loopA, loopB } = await openDesktopPlayer(page, testInfo);
  await expect(loopA).toContainText("設為起點");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("a");
  await expect(loopA).toContainText("第 2 小節");
  await expect(loopA).toHaveAttribute("aria-pressed", "true");
  await expect(loopB).toContainText("設為終點");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+A");
  await expect(loopA).toContainText("第 3 小節");
});

test("B sets the loop end, in either case", async ({ page }, testInfo) => {
  const { loopA, loopB } = await openDesktopPlayer(page, testInfo);
  await expect(loopB).toContainText("設為終點");
  await page.keyboard.press("a");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("b");
  await expect(loopB).toContainText("第 2 小節");
  await expect(loopB).toHaveAttribute("aria-pressed", "true");
  await expect(loopA).toContainText("第 1 小節");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+B");
  await expect(loopB).toContainText("第 3 小節");
});

test("C clears the loop, in either case", async ({ page }, testInfo) => {
  const { loopA, loopB, clearLoop } = await openDesktopPlayer(page, testInfo);
  await expect(clearLoop).toBeDisabled();
  await page.keyboard.press("a");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("b");
  await expect(clearLoop).toBeEnabled();
  await page.keyboard.press("c");
  await expect(loopA).toContainText("設為起點");
  await expect(loopB).toContainText("設為終點");
  await expect(clearLoop).toBeDisabled();
  await page.keyboard.press("a");
  await expect(clearLoop).toBeEnabled();
  await page.keyboard.press("Shift+C");
  await expect(loopA).toContainText("設為起點");
  await expect(clearLoop).toBeDisabled();
});

test("- and = lower and raise the BPM by one; + and the numpad keys do the same", async ({ page }, testInfo) => {
  const { bpm } = await openDesktopPlayer(page, testInfo);
  await expect(bpm).toHaveText("60 BPM");
  await page.keyboard.press("-");
  await expect(bpm).toHaveText("59 BPM");
  await page.keyboard.press("-");
  await expect(bpm).toHaveText("58 BPM");
  await page.keyboard.press("=");
  await expect(bpm).toHaveText("59 BPM");
  await page.keyboard.press("Shift+=");
  await expect(bpm).toHaveText("60 BPM");
  await page.keyboard.press("NumpadAdd");
  await expect(bpm).toHaveText("61 BPM");
  await page.keyboard.press("NumpadSubtract");
  await page.keyboard.press("NumpadSubtract");
  await expect(bpm).toHaveText("59 BPM");
});

test("0 goes back to the original tempo", async ({ page }, testInfo) => {
  const { bpm } = await openDesktopPlayer(page, testInfo);
  await page.keyboard.press("=");
  await page.keyboard.press("=");
  await page.keyboard.press("=");
  await expect(bpm).toHaveText("63 BPM");
  await page.keyboard.press("0");
  await expect(bpm).toHaveText("60 BPM");
});

test("M switches the score metronome (跟譜打拍) on and off", async ({ page }, testInfo) => {
  const { beat } = await openDesktopPlayer(page, testInfo);
  await expect(beat).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("m");
  await expect(beat).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+M");
  await expect(beat).toHaveAttribute("aria-pressed", "false");
});

test("\\ collapses the right column to a rail and expands it again, and the score gets the room", async ({ page }, testInfo) => {
  const { main } = await openDesktopPlayer(page, testInfo);
  const aside = drawer(page);
  const score = page.locator(".score-panel");
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  const expandedScore = (await score.boundingBox())!.width;
  expect((await aside.boundingBox())!.width, "the expanded column is 390px").toBeGreaterThan(380);
  await expect(page.getByRole("button", { name: "收合右側欄" })).toBeVisible();

  await page.keyboard.press("Backslash");
  await expect(main).toHaveAttribute("data-column", "collapsed");
  await expect.poll(async () => (await aside.boundingBox())!.width).toBeLessThanOrEqual(60);
  expect((await score.boundingBox())!.width, "the score takes the whole room").toBeGreaterThan(expandedScore + 300);
  await expect(page.getByRole("button", { name: "展開右側欄" })).toBeVisible();
  await expect(visiblePlayButton(page)).toHaveCount(1);
  await expect(page.getByRole("slider", { name: "樂譜 BPM" })).toBeHidden();

  await page.keyboard.press("Backslash");
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await expect.poll(async () => (await score.boundingBox())!.width).toBe(expandedScore);
  await expect(page.getByRole("slider", { name: "樂譜 BPM" })).toBeVisible();
});

test("the rail's buttons expand the column and play, and the keyboard focus follows the toggle", async ({ page }, testInfo) => {
  const { main, measure } = await openDesktopPlayer(page, testInfo);
  // Focus and activate with the keyboard: WebKit (like Safari) does not focus a button on a click.
  await page.getByRole("button", { name: "收合右側欄" }).focus();
  await page.keyboard.press("Enter");
  await expect(main).toHaveAttribute("data-column", "collapsed");
  const expand = page.getByRole("button", { name: "展開右側欄" });
  await expect(expand, "the pressed button's replacement takes the focus").toBeFocused();

  // The rail's play button is the visible one; the column's own copy is out of sight.
  if (await hasAudio(page)) {
    const play = visiblePlayButton(page);
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "播放樂譜");
  }
  await expect(measure).toBeHidden();

  await expand.focus();
  await page.keyboard.press("Enter");
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await expect(page.getByRole("button", { name: "收合右側欄" }), "and back again").toBeFocused();
  await expect(measure).toBeVisible();
});

test("? opens the shortcut help, which lists every key and closes with Esc, 關閉 or ? again", async ({ page }, testInfo) => {
  const { help, loopA } = await openDesktopPlayer(page, testInfo);
  await expect(help).toBeHidden();
  await page.keyboard.press("?");
  await expect(help).toBeVisible();
  await expect(help.getByRole("button", { name: /^關閉/ }), "the dialog takes the focus").toBeFocused();
  for (const text of [
    "空白鍵", "播放／暫停", "上一小節／下一小節", "上一頁／下一頁", "上一頁／下一頁（整頁模式）", "回開頭", "設起點", "設終點", "清除循環", "BPM 減一／加一",
    "回原速", "跟譜打拍", "收合右側欄", "快捷鍵說明", "在輸入框打字時不作用",
  ]) await expect(help).toContainText(text);
  expect(await help.locator("dt .kbd").allTextContents()).toEqual([
    "空白鍵", "←", "→", "PageUp", "PageDown", "↑", "↓", "Home", "A", "B", "C", "-", "=", "0", "M", "\\", "?",
  ]);

  // Nothing acts behind it.
  await page.keyboard.press("a");
  await expect(loopA).toContainText("設為起點");

  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await page.keyboard.press("?");
  await expect(help).toBeVisible();
  await page.keyboard.press("?");
  await expect(help).toBeHidden();

  // From the top bar's button; closing gives the focus back to it.
  const opener = page.locator("header.topbar").getByRole("button", { name: "快捷鍵說明" });
  await opener.click();
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: /^關閉/ }).click();
  await expect(help).toBeHidden();
  // WebKit (like Safari) does not focus a button on a click, so give it the focus and press Enter.
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: /^關閉/ }).click();
  await expect(help).toBeHidden();
  await expect(opener, "closing gives the focus back to what had it").toBeFocused();
  await page.keyboard.press("Enter");
  await expect(help).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Escape closes only the help, and the metronome after it", async ({ page }, testInfo) => {
  const { help } = await openDesktopPlayer(page, testInfo);
  await page.getByRole("button", { name: "獨立節拍器" }).click();
  const metronome = page.locator(".independent-metronome");
  await expect(metronome).toBeVisible();
  await page.locator("header.topbar").getByRole("button", { name: "快捷鍵說明" }).click();
  await expect(help).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await expect(metronome).toBeVisible();
  await blur(page);
  await page.keyboard.press("Escape");
  await expect(metronome).toBeHidden();
});

test("typing in a text field triggers no shortcut", async ({ page }, testInfo) => {
  const { measure, bpm, loopA, beat, help, main } = await openDesktopPlayer(page, testInfo);
  // The YouTube section is open already: the synthetic library has videos to pair.
  await expect(page.locator(".youtube-section-toggle")).toHaveAttribute("aria-expanded", "true");
  const field = page.getByRole("textbox", { name: "YouTube 連結", exact: true });
  await expect(field).toBeVisible();
  await field.click();
  const typed = "a c \\ ? - = 0 m b A C M";
  await field.pressSequentially(typed);
  await expect(field).toHaveValue(typed);
  await expect(measure).toHaveText("第 1 小節");
  await expect(bpm).toHaveText("60 BPM");
  await expect(loopA).toContainText("設為起點");
  await expect(beat).toHaveAttribute("aria-pressed", "false");
  await expect(help).toBeHidden();
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  // Arrow keys and Home belong to the field as well.
  await field.press("Home");
  await field.press("ArrowRight");
  await expect(measure).toHaveText("第 1 小節");
  // And once the focus is off the field, the keys work again.
  await blur(page);
  await page.keyboard.press("ArrowRight");
  await expect(measure).toHaveText("第 2 小節");
});

test("the collapsed column is remembered across a reload, and expanding is remembered too", async ({ page }, testInfo) => {
  const { main } = await openDesktopPlayer(page, testInfo);
  await page.keyboard.press("Backslash");
  await expect(main).toHaveAttribute("data-column", "collapsed");
  expect(await page.evaluate(() => localStorage.getItem("practice-column-collapsed"))).toBe("1");

  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: song().title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
  await expect(main).toHaveAttribute("data-column", "collapsed");
  await expect(page.getByRole("button", { name: "展開右側欄" })).toBeVisible();

  await page.getByRole("button", { name: "展開右側欄" }).click();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: song().title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await expect(page.getByRole("button", { name: "收合右側欄" })).toBeVisible();
});

test("collapsing keeps every node mounted and nothing under display:none", async ({ page }, testInfo) => {
  const { main } = await openDesktopPlayer(page, testInfo);
  const selectors = ["aside.control-panel", ".control-panel-body", ".local-transport-card", ".youtube-section", ".score-viewport", ".score-viewport .pdf-document"];
  const tagged = await page.evaluate((list) => {
    const names: string[] = [];
    for (const selector of list) {
      const element = document.querySelector(selector) as (Element & { cuescoreMountTag?: string }) | null;
      if (!element) continue;
      element.cuescoreMountTag = selector;
      names.push(selector);
    }
    return names;
  }, selectors);
  expect(tagged, "elements tagged before collapsing").toEqual(selectors);

  const state = () => page.evaluate((list) => {
    const lost = list.filter((selector) => (
      (document.querySelector(selector) as (Element & { cuescoreMountTag?: string }) | null)?.cuescoreMountTag !== selector
    ));
    const hiding: string[] = [];
    for (const start of Array.from(document.querySelectorAll(".youtube-section, .youtube-player-shell"))) {
      for (let node: Element | null = start; node; node = node.parentElement) {
        if (getComputedStyle(node).display === "none") hiding.push(`${start.className} under ${node.tagName.toLowerCase()}.${node.className}`);
      }
    }
    const aside = document.querySelector("aside.control-panel")!;
    const body = document.querySelector(".control-panel-body")!;
    return {
      lost,
      hiding,
      asideDisplay: getComputedStyle(aside).display,
      asideInert: aside.hasAttribute("inert") || aside.getAttribute("aria-hidden") === "true",
      bodyInert: body.hasAttribute("inert"),
      bodyVisibility: getComputedStyle(body).visibility,
    };
  }, tagged);

  expect(await state()).toMatchObject({ lost: [], hiding: [], asideDisplay: "grid", asideInert: false, bodyInert: false, bodyVisibility: "visible" });
  await page.keyboard.press("Backslash");
  await expect(main).toHaveAttribute("data-column", "collapsed");
  expect(await state(), "collapsed").toMatchObject({ lost: [], hiding: [], asideDisplay: "grid", asideInert: false, bodyInert: true, bodyVisibility: "hidden" });
  // The controls are not reachable while collapsed.
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest(".control-panel-body") ?? null)).toBeNull();
  await blur(page);
  await page.keyboard.press("Backslash");
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  expect(await state(), "expanded again").toMatchObject({ lost: [], hiding: [], asideDisplay: "grid", asideInert: false, bodyInert: false, bodyVisibility: "visible" });
});

test("a window narrower than 900px stacks the desktop layout and never hides the controls", async ({ page }, testInfo) => {
  skipOnTouch(testInfo);
  await page.addInitScript(() => localStorage.setItem("practice-column-collapsed", "1"));
  await openSong(page, song());
  const main = page.locator("main.practice-app");
  await expect(main).toHaveAttribute("data-column", "collapsed");

  await page.setViewportSize({ width: 800, height: 900 });
  await expect(main).toHaveAttribute("data-layout", "desktop");
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await expect(page.getByRole("slider", { name: "樂譜 BPM" })).toBeVisible();
  await expect(page.getByRole("button", { name: "收合右側欄" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "展開右側欄" })).toHaveCount(0);
  await expect(drawer(page)).not.toHaveAttribute("inert", /.*/);
  // \ has nothing to collapse there.
  await blur(page);
  await page.keyboard.press("Backslash");
  await expect(page.getByRole("slider", { name: "樂譜 BPM" })).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(main).toHaveAttribute("data-column", "collapsed");
});

test("the iPad and phone layouts have no shortcut help, no collapse and keep their drawer", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the iPad and phone layouts only");
  await page.addInitScript(() => localStorage.setItem("practice-column-collapsed", "1"));
  await openSong(page, song());
  await blur(page);
  const main = page.locator("main.practice-app");
  await expect(page.getByRole("button", { name: "快捷鍵說明" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "收合右側欄" })).toHaveCount(0);
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await page.keyboard.press("?");
  await page.keyboard.press("Backslash");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(main).not.toHaveAttribute("data-column", /.*/);
  await expect(main).toHaveAttribute("data-drawer", "closed");
  // The shortcuts that belong to every layout still work with a keyboard attached.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".bar-measure")).toHaveText("第 2 小節");
});
