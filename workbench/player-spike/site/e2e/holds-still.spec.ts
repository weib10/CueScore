import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  expect, expectHoldsStill, expectKnownIssue, isTouchProject, openDrawerTab, openLibrary, openSong, rewriteSongsResponse, songWithPages, test,
  type HoldsStillOptions, folderManagerButton,
} from "./fixtures";

// "Hold still": a state change must not move or resize a control the user is about to tap. One snapshot of
// every visible button in a container, one change, settle, compare (see holdStill.ts). The iPad found the
// case this is named after: setting loop end B added 「第 9–11 小節」 to the bar, the title shrank to make
// room and every control in the bar slid left, under the finger.
//
// The container is the control the user taps: the bar (header.topbar) on the iPad and phone, the side panel
// on the desktop (the bar is hidden there, the panel hidden on touch). The library follows at the end.

const hasAudio = (page: Page) => page.evaluate(() => typeof window.AudioContext === "function");

/** The controls both layouts have, found where each layout puts them. */
type Controls = {
  container: Locator;
  setA: Locator;
  setB: Locator;
  clear: Locator;
  previous: Locator;
  next: Locator;
  bpmMinus: Locator;
  bpmPlus: Locator;
  play: Locator;
  measureText: Locator;
  bpmText: Locator;
};

function controlsOf(page: Page, testInfo: TestInfo): Controls {
  if (isTouchProject(testInfo)) {
    const bar = page.locator("header.topbar");
    const loop = bar.getByRole("group", { name: "樂譜 A–B 循環", exact: true });
    return {
      container: bar,
      setA: loop.getByRole("button", { name: /^A / }),
      setB: loop.getByRole("button", { name: /^B / }),
      clear: loop.getByRole("button", { name: "清除循環", exact: true }),
      previous: bar.getByRole("button", { name: "上一小節", exact: true }),
      next: bar.getByRole("button", { name: "下一小節", exact: true }),
      bpmMinus: bar.getByRole("button", { name: "BPM 減一", exact: true }),
      bpmPlus: bar.getByRole("button", { name: "BPM 加一", exact: true }),
      play: bar.locator(".play-button"),
      measureText: bar.locator(".bar-measure"),
      bpmText: bar.locator(".bar-bpm-value b"),
    };
  }
  const panel = page.locator("aside.control-panel");
  return {
    container: panel,
    setA: panel.locator(".loop-actions button").first(),
    setB: panel.locator(".loop-actions button").last(),
    clear: panel.locator(".clear-loop"),
    previous: panel.getByRole("button", { name: "上一小節", exact: true }),
    next: panel.getByRole("button", { name: "下一小節", exact: true }),
    bpmMinus: panel.getByRole("button", { name: "BPM 減一", exact: true }),
    bpmPlus: panel.getByRole("button", { name: "BPM 加一", exact: true }),
    play: panel.locator(".play-button"),
    measureText: panel.locator(".local-transport-card .now-copy strong"),
    bpmText: panel.locator(".control-card .section-heading output"),
  };
}

async function openPlayer(page: Page, testInfo: TestInfo, song = songWithPages(3)): Promise<Controls> {
  await openSong(page, song);
  const controls = controlsOf(page, testInfo);
  await expect(controls.container).toBeVisible();
  return controls;
}

/** Step forward to printed measure `target` from `from` (the synthetic song starts at 1). */
async function stepToMeasure(controls: Controls, target: number, from = 1): Promise<void> {
  for (let measure = from; measure < target; measure += 1) {
    await controls.next.click();
    await expect(controls.measureText).toContainText(`第 ${measure + 1} 小節`);
  }
}

/** The BPM the bar or the side panel shows. */
async function bpmNow(controls: Controls): Promise<number> {
  return Number(/\d+/.exec(await controls.bpmText.textContent() ?? "")?.[0]);
}

const tempoButton = (page: Page) => page.locator("header.topbar").getByRole("button", { name: /^速度 \d+ BPM$/ });
const tempoPanel = (page: Page) => page.getByRole("dialog", { name: "調整速度" });

/** Bring the BPM to exactly 100, the number where it gains a digit, from whatever the song starts at. */
async function setBpmTo100(page: Page, testInfo: TestInfo, controls: Controls): Promise<void> {
  const stepTo100 = async (button: Locator, size: number) => {
    // Step while the next step does not pass 100; each click waits for the number to change.
    for (let now = await bpmNow(controls); Math.abs(100 - now) >= size; now = await bpmNow(controls)) {
      await button.click();
      const expected = now + Math.sign(100 - now) * size;
      await expect.poll(() => bpmNow(controls)).toBe(expected);
    }
  };
  if (isTouchProject(testInfo)) {
    // Fives in the tempo panel (its +5/−5 buttons), then single steps on the bar's own − and +.
    await tempoButton(page).click();
    const panel = tempoPanel(page);
    const now = await bpmNow(controls);
    await stepTo100(panel.getByRole("button", { name: now < 100 ? "BPM 加五" : "BPM 減五", exact: true }), 5);
    await panel.getByRole("button", { name: "完成", exact: true }).click();
    await expect(tempoPanel(page)).toHaveCount(0);
    await stepTo100((await bpmNow(controls)) < 100 ? controls.bpmPlus : controls.bpmMinus, 1);
  } else {
    await page.getByRole("slider", { name: "樂譜 BPM", exact: true }).fill("100");
  }
  await expect.poll(() => bpmNow(controls)).toBe(100);
}

/** One tap on `control`, scrolled into view first: nothing in `container` may move or resize. */
function tap(container: Locator, control: Locator, options: HoldsStillOptions): Promise<void> {
  return expectHoldsStill(container, () => control.click(), { ...options, target: control });
}

test.describe("the player holds still", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
  test.beforeEach(({}, testInfo) => {
    expectKnownIssue(testInfo, "player-bar-holds-still");
  });

  test("setting loop start A", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 2);
    await tap(controls.container, controls.setA, {
      message: "setting A at measure 2",
      until: () => expect(controls.setA).toHaveAttribute("aria-pressed", "true"),
    });
  });

  test("setting loop end B: the range appears (A 9, B 11)", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 9);
    await controls.setA.click();
    await expect(controls.setA).toHaveAttribute("aria-pressed", "true");
    await stepToMeasure(controls, 11, 9);
    await tap(controls.container, controls.setB, {
      message: "setting B at measure 11 after A at 9",
      until: () => expect(controls.setB).toHaveAttribute("aria-pressed", "true"),
    });
  });

  test("setting loop end B for a short range (A 2, B 4)", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 2);
    await controls.setA.click();
    await stepToMeasure(controls, 4, 2);
    await tap(controls.container, controls.setB, {
      message: "setting B at measure 4 after A at 2",
      until: () => expect(controls.setB).toHaveAttribute("aria-pressed", "true"),
    });
  });

  test("moving B so the range goes from one digit to two (A 2, B 4 to 12)", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 2);
    await controls.setA.click();
    await stepToMeasure(controls, 4, 2);
    await controls.setB.click();
    await expect(controls.setB).toHaveAttribute("aria-pressed", "true");
    await stepToMeasure(controls, 12, 4);
    await tap(controls.container, controls.setB, {
      message: "moving B from measure 4 to 12",
      // Specific to the loop (the current measure already reads 12 before the tap): the bar's range label, or the
      // side panel's B button, which said 第 4 小節 until now.
      until: () => (isTouchProject(testInfo)
        ? expect(controls.container.locator(".bar-loop-range")).toHaveText("第 2–12 小節")
        : expect(controls.setB).toContainText("第 12 小節")),
    });
  });

  test("clearing the loop", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 9);
    await controls.setA.click();
    await stepToMeasure(controls, 11, 9);
    await controls.setB.click();
    await expect(controls.setB).toHaveAttribute("aria-pressed", "true");
    await tap(controls.container, controls.clear, {
      message: "clearing the loop (A 9, B 11)",
      until: () => expect(controls.setA).toHaveAttribute("aria-pressed", "false"),
    });
  });

  test("the measure going from 9 to 10", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await stepToMeasure(controls, 9);
    await tap(controls.container, controls.next, {
      message: "measure 9 to 10",
      until: () => expect(controls.measureText).toContainText("第 10 小節"),
    });
    await tap(controls.container, controls.previous, {
      message: "measure 10 back to 9",
      until: () => expect(controls.measureText).toContainText("第 9 小節"),
    });
  });

  test("the BPM crossing 100 and 99", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    await setBpmTo100(page, testInfo, controls);
    await tap(controls.container, controls.bpmMinus, {
      message: "BPM 100 to 99",
      until: () => expect.poll(() => bpmNow(controls)).toBe(99),
    });
    await tap(controls.container, controls.bpmPlus, {
      message: "BPM 99 to 100",
      until: () => expect.poll(() => bpmNow(controls)).toBe(100),
    });
  });

  test("the BPM crossing 100 and 99, from a song that starts at 90", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo, songWithPages(1));
    await setBpmTo100(page, testInfo, controls);
    await tap(controls.container, controls.bpmMinus, {
      message: "BPM 100 to 99",
      until: () => expect.poll(() => bpmNow(controls)).toBe(99),
    });
    await tap(controls.container, controls.bpmPlus, {
      message: "BPM 99 to 100",
      until: () => expect.poll(() => bpmNow(controls)).toBe(100),
    });
  });

  test("play and pause", async ({ page }, testInfo) => {
    const controls = await openPlayer(page, testInfo);
    // Playwright's WebKit build for Windows ships without Web Audio; real iPad Safari has it.
    test.skip(!await hasAudio(page), "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
    await tap(controls.container, controls.play, {
      message: "play",
      until: () => expect(controls.play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 }),
    });
    await tap(controls.container, controls.play, {
      message: "pause",
      until: () => expect(controls.play).toHaveAttribute("aria-label", "播放樂譜"),
    });
  });

  test("opening and closing the tempo panel moves no bar button", async ({ page }, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the tempo panel is the iPad and phone bar's; the desktop side panel has the sliders in place");
    const controls = await openPlayer(page, testInfo);
    await tap(controls.container, tempoButton(page), {
      message: "opening the tempo panel",
      until: () => expect(tempoPanel(page)).toBeVisible(),
    });
    await tap(controls.container, tempoPanel(page).getByRole("button", { name: "完成", exact: true }), {
      message: "closing the tempo panel",
      until: () => expect(tempoPanel(page)).toHaveCount(0),
    });
  });

  test("opening and closing the control drawer moves no bar button", async ({ page }, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the drawer toggle is the iPad and phone bar's");
    const controls = await openPlayer(page, testInfo);
    const toggle = controls.container.getByRole("button", { name: "控制", exact: true });
    await tap(controls.container, toggle, {
      message: "opening the drawer",
      until: () => expect(toggle).toHaveAttribute("aria-expanded", "true"),
    });
    await tap(controls.container, toggle, {
      message: "closing the drawer",
      until: () => expect(toggle).toHaveAttribute("aria-expanded", "false"),
    });
  });
});

// The YouTube section's 加入, 配對 and 解除配對 answer with a message. It shows where the button was pressed, in every
// layout, once, and nothing moves for it. The library and the server's answers are made up here: nothing is written.
test.describe("the YouTube section's messages show where the button was pressed", () => {
  const songId = () => songWithPages(3).id;
  const video = (videoId: string, title: string, pairedWith: string | null = null) => ({ videoId, songId: pairedWith, title, segments: [] });
  const library = (...added: Array<ReturnType<typeof video>>) => {
    const videos = [video("listed-vid1", "清單裡的合成影片"), ...added];
    return {
      playlist: { playlistId: "PLsynthetic01", url: "https://www.youtube.com/playlist?list=PLsynthetic01" },
      playlistVideoIds: ["listed-vid1"],
      standaloneVideoIds: added.map((item) => item.videoId),
      videos: Object.fromEntries(videos.map((item) => [item.videoId, item])),
    };
  };

  /** Open the section on a library with a playlist and one video; the server answers each press with the next of `answers` (a string: refused, saying so). */
  async function openYouTubeSection(page: Page, testInfo: TestInfo, answers: Array<ReturnType<typeof library> | string>): Promise<void> {
    await rewriteSongsResponse(page, (body) => { body.youtubeLibrary = library(video("single-vid1", "合成影片")); });
    await page.route("**/api/youtube/*", (route) => {
      const answer = answers.shift();
      return typeof answer === "string"
        ? route.fulfill({ status: 400, json: { error: answer } })
        : route.fulfill({ json: { youtubeLibrary: answer } });
    });
    // The embedded player of a paired video never gets past loading: no request leaves the machine.
    await page.route("https://www.youtube.com/iframe_api", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    await openSong(page, songWithPages(3));
    if (isTouchProject(testInfo)) await openDrawerTab(page, "YouTube");
  }

  async function expectMessage(page: Page, role: "status" | "alert", text: string): Promise<void> {
    const message = page.getByRole(role).filter({ hasText: text });
    await expect(message, "one message, for screen readers too").toHaveCount(1);
    await expect(message, "it is in view").toBeInViewport({ ratio: 0.95 });
  }

  // The desktop has two layouts: the side column that scrolls, and below 900px one page that scrolls as a whole.
  for (const narrow of [false, true]) {
    test.describe(narrow ? "in a narrow desktop window" : "in the project's layout", () => {
      if (narrow) test.use({ viewport: { width: 850, height: 900 } });
      // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
      test.beforeEach(({}, testInfo) => {
        test.skip(narrow && isTouchProject(testInfo), "a desktop window's layout");
      });

      test("adding a link, and one that is refused", async ({ page }, testInfo) => {
        await openYouTubeSection(page, testInfo, [library(video("single-vid1", "合成影片"), video("single-vid2", "另一支合成影片")), "目前只接受 YouTube 影片或播放清單連結"]);
        const player = page.locator("main.practice-app");
        const field = page.getByRole("textbox", { name: "YouTube 連結", exact: true });
        const add = page.getByRole("button", { name: "加入 YouTube 來源", exact: true });
        await field.fill("https://youtu.be/single-vid2");
        await tap(player, add, {
          message: "adding a video",
          until: () => expectMessage(page, "status", "YouTube 影片已加入；請再明確配對到這份樂譜"),
        });
        await field.fill("https://example.test/video");
        await tap(player, add, {
          message: "a refused link",
          until: () => expectMessage(page, "alert", "目前只接受 YouTube 影片或播放清單連結"),
        });
      });

      test("a message of two lines covers nothing at the end of the section", async ({ page }, testInfo) => {
        const refusal = "YouTube 自動合輯會隨帳號變動；請貼單支影片或自己建立的播放清單連結";
        await openYouTubeSection(page, testInfo, [refusal]);
        await page.getByRole("textbox", { name: "YouTube 連結", exact: true }).fill("https://www.youtube.com/watch?list=RDsynthetic");
        await page.getByRole("button", { name: "加入 YouTube 來源", exact: true }).click();
        const message = page.getByRole("alert").filter({ hasText: refusal });
        await expect(message).toBeVisible();
        await page.locator(".youtube-messages").evaluate((element) => element.parentElement?.scrollIntoView({ block: "end" }));
        const overlap = () => message.evaluate((element) => {
          const card = element.closest(".youtube-messages")?.previousElementSibling;
          return card ? Math.max(0, card.getBoundingClientRect().bottom - element.getBoundingClientRect().top) : null;
        });
        await expect.poll(overlap, "how far the message reaches over the card above it, in px").toBe(0);
      });

      test("pairing and unpairing", async ({ page }, testInfo) => {
        await openYouTubeSection(page, testInfo, [library(video("single-vid1", "合成影片", songId())), library(video("single-vid1", "合成影片"))]);
        await page.getByRole("combobox", { name: "選擇要配對的 YouTube 影片", exact: true }).selectOption("single-vid1");
        await page.getByRole("button", { name: "配對到這份樂譜", exact: true }).click();
        await expectMessage(page, "status", "已將「合成影片」配對到這份樂譜");
        await page.getByRole("button", { name: "解除配對", exact: true }).click();
        await expectMessage(page, "status", "已解除「合成影片」與這份樂譜的配對");
      });
    });
  }
});

// The library: rows and their buttons stay where they are while the 管理資料夾 dialog opens and closes (on an
// iPad a tap just after it closed once opened the row below the one aimed at). Creating and deleting a folder
// inside it writes folders.json, which only the "folders-*" projects may do (folders-flow.spec.ts); here the
// dialog is only opened and closed.
test("the library holds still while the 管理資料夾 dialog opens and closes", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "library-dialog-holds-still");
  await openLibrary(page);
  const library = page.locator("main.library-app");
  const open = page.getByRole("button", { name: "管理資料夾", exact: true });
  // Start scrolled down the way a finger leaves the page (the button just inside the top of the screen), so a
  // dialog that resets or shifts the scroll position moves every row and is caught, not only a page at the top.
  const anchor = testInfo.project.name.endsWith("-phone") ? page.locator(".more-menu-button") : open;
  await anchor.evaluate((button) => window.scrollTo(0, button.getBoundingClientRect().top + window.scrollY - 8));
  expect(await page.evaluate(() => window.scrollY), "the library is scrolled before the dialog opens").toBeGreaterThan(0);
  const dialog = page.getByRole("dialog", { name: "我的資料夾" });
  // Compare the entire transition. The phone's intermediate menu closes when its item is chosen.
  await expectHoldsStill(library, async () => (await folderManagerButton(page)).click(), {
    target: anchor,
    message: "opening 管理資料夾",
    until: () => expect(dialog).toBeVisible(),
  });
  await tap(library, dialog.getByRole("button", { name: "完成", exact: true }), {
    message: "closing 管理資料夾",
    until: () => expect(dialog).toBeHidden(),
  });
});
