import { expect, isTouchProject, openDrawerTab, openSong, songWithPages, test } from "./fixtures";

// The No Sleep clip must never start from a tap on the YouTube controls: that tap is about to start YouTube, and
// iOS allows one audible media session. The synthetic library has no YouTube video, so what can be checked here is the
// marking and the listener's reaction to it; the audio session itself needs a real iPad.

test("the YouTube section is marked data-awake-ignore and a tap in it does not start the clip", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the clip is used on the iPad and phone layouts only");
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, "wakeLock");
    const counter = window as unknown as { clipPlayCalls: number };
    counter.clipPlayCalls = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function countClip(this: HTMLMediaElement) {
      if (this.title === "No Sleep") counter.clipPlayCalls += 1;
      return play.call(this);
    };
  });
  await openSong(page, songWithPages(3));
  const calls = () => page.evaluate(() => (window as unknown as { clipPlayCalls: number }).clipPlayCalls);

  // The section exists whether or not a video is paired, and all its buttons are inside the marked element.
  const section = page.locator("section.youtube-section");
  await expect(section).toHaveAttribute("data-awake-ignore", /.*/);
  expect(await section.evaluate((element) => element.querySelectorAll("button").length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (
    Array.from(document.querySelectorAll("section.youtube-section button")).every((button) => button.closest("[data-awake-ignore]") !== null)
  ))).toBe(true);

  // A click event on the section's toggle (dispatched, so the closed drawer's inert does not matter) does not
  // start the clip; the same event on the title does.
  await page.evaluate(() => document.querySelector(".youtube-section-toggle")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(await calls(), "a tap in the YouTube section").toBe(0);
  await page.evaluate(() => document.querySelector("h1")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await expect.poll(calls, { message: "a tap elsewhere starts the clip" }).toBe(1);

  // The drawer's own YouTube tab still shows the section.
  await openDrawerTab(page, "YouTube");
  await expect(section).toBeVisible();
});
