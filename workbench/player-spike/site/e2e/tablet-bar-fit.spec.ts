import type { Page, TestInfo } from "@playwright/test";
import { controlProblems, expect, expectHoldsStill, openSong, songWithPages, test } from "./fixtures";

// The tablet bar held sideways does not wrap: back, title, play, measure, BPM, loop and drawer share one
// row, and the title takes what is left. The bar now reserves room for the loop range and a three-digit
// measure, so this checks that on every landscape width a tablet can have (the layout is "tablet" from
// 701px wide with a touch screen; sideways means wider than tall) every control is on screen, at least
// 44×44 and uncovered, and the title keeps a readable width: no loop, with a loop, and with three-digit bar
// numbers. Below 960px sideways the bar wraps to two rows (touch.css) to manage that, and the wrapped bar must
// manage it too; the hold-still check (the bar's controls do not slide when the loop range appears) must pass
// at every width, wrapped or not, so no width is excused from it.

/** The title keeps at least this much room (CSS px): about five characters of the 16px heading. */
const MIN_TITLE_WIDTH = 80;

// The narrowest the tablet layout gets sideways, a split-view width, then real iPad screens.
const SIZES = [
  { width: 701, height: 600, label: "narrowest tablet width, sideways" },
  { width: 800, height: 600, label: "800×600" },
  { width: 900, height: 700, label: "900×700" },
  { width: 959, height: 700, label: "959×700, the widest wrapped bar" },
  { width: 960, height: 700, label: "960×700, the narrowest one-row bar" },
  { width: 1024, height: 768, label: "iPad 1024×768" },
  { width: 1080, height: 810, label: "iPad 1080×810" },
  { width: 1133, height: 744, label: "iPad mini 1133×744" },
];

const bar = (page: Page) => page.locator("header.topbar");

async function expectBarFits(page: Page, when: string): Promise<void> {
  const header = bar(page);
  const loop = header.getByRole("group", { name: "樂譜 A–B 循環", exact: true });
  expect(await controlProblems(page, [
    { name: "back to library", locator: header.getByRole("button", { name: "返回曲庫", exact: true }) },
    { name: "play", locator: header.locator(".play-button") },
    { name: "previous measure", locator: header.getByRole("button", { name: "上一小節", exact: true }) },
    { name: "next measure", locator: header.getByRole("button", { name: "下一小節", exact: true }) },
    { name: "BPM minus", locator: header.getByRole("button", { name: "BPM 減一", exact: true }) },
    { name: "BPM value", locator: header.getByRole("button", { name: /^速度 \d+ BPM$/ }) },
    { name: "BPM plus", locator: header.getByRole("button", { name: "BPM 加一", exact: true }) },
    { name: "loop A", locator: loop.getByRole("button", { name: /^A / }) },
    { name: "loop B", locator: loop.getByRole("button", { name: /^B / }) },
    { name: "clear loop", locator: loop.getByRole("button", { name: "清除循環", exact: true }) },
    { name: "control drawer", locator: header.getByRole("button", { name: "控制", exact: true }) },
  ]), `controls ${when}`).toEqual([]);
  const title = await header.getByRole("heading", { level: 1 }).evaluate((element) => element.getBoundingClientRect().width);
  expect(title, `the title's width ${when} (at least ${MIN_TITLE_WIDTH})`).toBeGreaterThanOrEqual(MIN_TITLE_WIDTH);
}

function skipUnlessIpadLandscape(testInfo: TestInfo): void {
  test.skip(!testInfo.project.name.endsWith("-ipad-landscape"), "a touch screen held sideways: the iPad landscape projects, resized per case");
}

for (const { width, height, label } of SIZES) {
  test(`the tablet bar fits at ${label}, with no loop, a loop and three-digit numbers, and holds still`, async ({ page }, testInfo) => {
    skipUnlessIpadLandscape(testInfo);
    await page.setViewportSize({ width, height });
    await openSong(page, songWithPages(3));
    await expect(page.locator("main.practice-app")).toHaveAttribute("data-layout", "tablet");
    const loop = bar(page).getByRole("group", { name: "樂譜 A–B 循環", exact: true });
    await expectBarFits(page, `at ${label} with no loop`);

    const next = bar(page).getByRole("button", { name: "下一小節", exact: true });
    await next.click();
    await loop.getByRole("button", { name: /^A / }).click();
    await next.click();
    await next.click();
    // The loop range appearing must not move any control, at any width.
    const setB = loop.getByRole("button", { name: /^B / });
    await expectHoldsStill(bar(page), () => setB.click(), {
      message: `setting B at ${label}`,
      target: setB,
      until: () => expect(loop.locator(".bar-loop-range")).toHaveText("第 2–4 小節"),
    });
    await expectBarFits(page, `at ${label} with a loop`);

    // Long part: three-digit numbers in the bar's own markup (the synthetic songs are short).
    await page.evaluate(() => {
      document.querySelector(".bar-measure")!.innerHTML = '<span class="bar-word">第 </span>123<span class="bar-word"> 小節</span>';
      document.querySelector(".bar-loop-range")!.innerHTML = '<span class="bar-word">第 </span>112–116<span class="bar-word"> 小節</span>';
    });
    await expectBarFits(page, `at ${label} with three-digit numbers`);
  });
}
