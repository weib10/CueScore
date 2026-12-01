import type { Page } from "@playwright/test";
import { expect, isTouchProject, openSong, songWithPages, test } from "./fixtures";

// The tip that the screen could not be held awake must be seen: on the iPad and phone the control
// panel is the drawer (closed, off screen), on the desktop it can be collapsed to a rail.

const tip = (page: Page) => page.locator(".awake-tip");

/**
 * Make both ways of holding the screen awake fail, in the page itself (no hook in the product):
 * there is no wake lock, and the No Sleep clip, the only element the player plays itself, is refused.
 */
async function breakScreenAwake(page: Page) {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, "wakeLock");
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function refuseClip(this: HTMLMediaElement) {
      if (this.title !== "No Sleep") return play.call(this);
      return Promise.reject(new DOMException("blocked for the test", "NotAllowedError"));
    };
  });
}

/** Tap a neutral spot until the tip shows: a refused clip may take a few taps before the player gives up. */
async function tapUntilTip(page: Page, heading: string) {
  for (let attempt = 0; attempt < 6 && !(await tip(page).isVisible()); attempt += 1) {
    await page.getByRole("heading", { level: 1, name: heading, exact: true }).click();
  }
  await expect(tip(page)).toBeVisible();
}

/** The tip's 知道了 button is what a finger or pointer would hit at its centre, and the whole tip is on screen. */
async function expectReachable(page: Page) {
  await expect(tip(page)).toBeInViewport({ ratio: 1 });
  const dismiss = tip(page).getByRole("button", { name: "知道了" });
  await expect(dismiss).toBeInViewport({ ratio: 1 });
  expect(await dismiss.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === button;
  }), "nothing covers the button").toBe(true);
  expect(await tip(page).evaluate((element) => element.closest("aside") === null), "not inside the control panel").toBe(true);
}

test("the tip shows with the drawer closed (iPad, phone) or the column collapsed (desktop), and is dismissed with 知道了", async ({ page }, testInfo) => {
  const song = songWithPages(3);
  await breakScreenAwake(page);
  await openSong(page, song);
  const touch = isTouchProject(testInfo);

  if (touch) {
    await expect(page.getByRole("button", { name: "控制", exact: true })).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("aside.control-panel")).toHaveAttribute("inert", "");
  } else {
    await page.keyboard.press("Backslash");
    await expect(page.locator("main.practice-app")).toHaveAttribute("data-column", "collapsed");
  }

  await tapUntilTip(page, song.title);
  await expectReachable(page);

  const dismiss = tip(page).getByRole("button", { name: "知道了" });
  if (touch) {
    const box = (await dismiss.boundingBox())!;
    expect(box.width, "the button is at least 44px wide").toBeGreaterThanOrEqual(44);
    expect(box.height, "and 44px tall").toBeGreaterThanOrEqual(44);
  }
  await dismiss.click();
  await expect(tip(page)).toHaveCount(0);
});
