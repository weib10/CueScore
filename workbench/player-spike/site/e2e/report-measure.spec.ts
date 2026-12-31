import type { Page, Response, TestInfo } from "@playwright/test";
import { drawer, expect, expectHoldsStill, isTouchProject, openDrawerTab, openSong, songWithPages, test, visiblePlayButton } from "./fixtures";

// 「這小節怪怪的」 in the playback card: one press, the server keeps which measures had just sounded, the button says so,
// the card's own line says which, and nothing on the card moves for it. The desktop has the card in its side panel, the iPad and phone in
// the drawer. The reports go to the test library, where every project's stand in one list; none of them changes a song.

type Report = { songId: string; title: string; at: string; measures: number[]; playing: boolean; led: string; bpm: number; appVersion: string };

const button = (page: Page) => page.locator(".report-button");
const line = (page: Page) => page.locator(".audio-status");
const measureShown = async (page: Page) => Number(/\d+/.exec(await page.locator(".local-transport-card .now-copy strong").textContent() ?? "")?.[0]);
const position = (page: Page) => page.getByRole("slider", { name: "樂譜播放位置", exact: true });

const song = () => songWithPages(3);
const FIRST_BEAT_OF_12 = 44;

async function openCard(page: Page, testInfo: TestInfo): Promise<void> {
  await openSong(page, song());
  if (isTouchProject(testInfo)) await openDrawerTab(page, "混音");
}

/** One press: nothing on the panel moves, the button ends up saying `answer` and the line `says`. Returns the server's answer. */
async function press(page: Page, says: RegExp, message: string, answer = "✓ 記下了"): Promise<Response> {
  // The drawer's sticky tabs can cover a button that counts as in view. A trial click makes Playwright scroll it clear
  // before the first snapshot, so that its own scrolling is not taken for the panel moving.
  await button(page).click({ trial: true });
  const answered = page.waitForResponse((response) => response.url().endsWith(`/api/songs/${song().id}/report`));
  await expectHoldsStill(drawer(page), () => button(page).click(), {
    message, target: button(page), until: async () => { await expect(button(page)).toHaveText(answer); await expect(line(page)).toHaveText(says); },
  });
  return answered;
}

/** The report the server answered with, once it is also in the list that whoever maintains the site reads. */
async function kept(page: Page, response: Response): Promise<Report> {
  expect(response.status()).toBe(200);
  const report = await response.json() as Report;
  const list = await (await page.request.get("/library/reports.jsonl")).text();
  expect(list.trimEnd().split("\n").map((entry) => JSON.parse(entry) as Report)).toContainEqual(report);
  return report;
}

/** Play at four measures in four seconds until `measure` is reached. */
async function playTo(page: Page, measure: number): Promise<void> {
  test.skip(!await page.evaluate(() => typeof window.AudioContext === "function"), "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  await page.getByRole("slider", { name: "樂譜 BPM", exact: true }).fill("240");
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  await expect.poll(() => measureShown(page)).toBeGreaterThanOrEqual(measure);
}

const from = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);

test("pressed while stopped, it names the measure the playhead was put on", async ({ page }, testInfo) => {
  await openCard(page, testInfo);
  await position(page).fill(String(FIRST_BEAT_OF_12));
  const report = await kept(page, await press(page, /^記下了：第 12 小節$/, "reporting measure 12"));
  expect(report).toMatchObject({ songId: song().id, title: song().title, measures: [12], playing: false, led: "score", bpm: 60 });
  expect(report.appVersion).toMatch(/^\d{8}T/);
  await expect(button(page), "said for a moment").toHaveText("這小節怪怪的", { timeout: 10_000 });
  await expect(line(page)).not.toContainText("記下了");
});

test("pressed while it plays and after stopping, it names the measures that have just sounded", async ({ page }, testInfo) => {
  await openCard(page, testInfo);
  await playTo(page, 3);
  const playing = await kept(page, await press(page, /^記下了：第 1–\d+ 小節$/, "reporting while it plays"));
  expect(playing).toMatchObject({ playing: true, bpm: 240 });
  expect(playing.measures.length).toBeGreaterThanOrEqual(3);
  expect(playing.measures).toEqual(from(1, playing.measures.length));

  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜");
  const last = await measureShown(page);
  const stopped = await kept(page, await press(page, new RegExp(`^記下了：第 \\d+–(${last - 1}|${last}) 小節$`), "reporting after stopping"));
  expect(stopped.playing).toBe(false);
});

test("moved while it plays, it no longer names what sounded before", async ({ page }, testInfo) => {
  await openCard(page, testInfo);
  await playTo(page, 3);
  await position(page).fill(String(FIRST_BEAT_OF_12));
  await expect.poll(() => measureShown(page)).toBeGreaterThanOrEqual(13);
  const { measures } = await kept(page, await press(page, /^記下了：第 12–\d+ 小節$/, "reporting after moving"));
  expect(measures).toEqual(from(12, 11 + measures.length));
});

test("a report that is refused says so until the next press, which sends the same measure again", async ({ page }, testInfo) => {
  await openCard(page, testInfo);
  await page.route("**/api/songs/*/report", (route) => route.fulfill({ status: 403, json: { error: "合成的拒絕" } }));
  await press(page, /^沒記到第 1 小節，請再按一次$/, "a refused report", "沒記到，再按");
  await position(page).fill(String(FIRST_BEAT_OF_12));
  await page.waitForTimeout(7_000);
  await expect(button(page), "longer than what was kept is said").toHaveText("沒記到，再按");
  await page.unroute("**/api/songs/*/report");
  const { measures } = await kept(page, await press(page, /^記下了：第 1 小節$/, "pressed again, now at measure 12"));
  expect(measures).toEqual([1]);
});

test("after a click on it the space bar still stops the music, and reports nothing", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "the space bar is for the desktop");
  await openCard(page, testInfo);
  await playTo(page, 3);
  await press(page, /^記下了：第 1–\d+ 小節$/, "reporting while it plays");
  let more = 0;
  page.on("request", (request) => { if (request.url().endsWith("/report")) more += 1; });
  await page.keyboard.press("Space");
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜");
  expect(more, "reports sent by the space bar").toBe(0);
});
