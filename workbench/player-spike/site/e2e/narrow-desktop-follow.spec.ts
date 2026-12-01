import type { TestInfo } from "@playwright/test";
import { expect, isTouchProject, openSong, songWithPages, test } from "./fixtures";

// A desktop window narrower than 900px is one page that scrolls as a whole. When the person has scrolled
// down to the control cards, the score must come back into the window as the playing bar moves.

function skipOnTouch(testInfo: TestInfo) {
  test.skip(isTouchProject(testInfo), "the desktop layout only");
}

test("at 800 x 700 the page scrolls back to the score when the bar moves to the next measure", async ({ page }, testInfo) => {
  skipOnTouch(testInfo);
  await page.setViewportSize({ width: 800, height: 700 });
  await openSong(page, songWithPages(3));
  await expect(page.locator("main.practice-app")).toHaveAttribute("data-layout", "desktop");
  const score = page.locator(".score-viewport");

  // The page keeps the scroll offset of the library it was opened from: start from the top, then scroll
  // to the bottom, as if to reach the cards, and make sure the score really is out of the window.
  await page.evaluate(() => {
    (document.activeElement instanceof HTMLElement ? document.activeElement : document.body).blur();
    window.scrollTo({ top: 0, behavior: "instant" });
  });
  await expect(score).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY), { message: "the page can scroll" }).toBeGreaterThan(100);
  await expect(score, "the score is out of the window before the step").not.toBeInViewport();

  for (let step = 0; step < 3; step += 1) {
    await page.keyboard.press("ArrowRight");
    await expect(score, `after step ${step + 1}`).toBeInViewport({ ratio: 1 });
    // Leave again for the next step.
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
    await expect(score).not.toBeInViewport();
  }
});
