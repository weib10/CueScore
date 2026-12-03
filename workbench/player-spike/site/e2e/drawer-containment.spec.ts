import type { Page } from "@playwright/test";
import { drawer, expect, isTouchProject, openDrawerTab, openSong, songWithPages, test } from "./fixtures";

// The closed control drawer must not show up when the score scrolls to a measure.

const scoreViewport = (page: Page) => page.locator(".score-viewport");

async function chooseContinuous150(page: Page): Promise<void> {
  await openDrawerTab(page, "練習與譜面");
  await page.getByRole("group", { name: "樂譜顯示模式", exact: true }).getByRole("button", { name: "符合寬度", exact: true }).click();
  const zoom = page.getByRole("group", { name: "樂譜大小", exact: true }).getByRole("button", { name: "150%", exact: true });
  await zoom.click();
  await expect(zoom).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "關閉控制抽屜", exact: true }).filter({ visible: true }).click();
  await expect(drawer(page)).toHaveAttribute("inert", "");
  await expect(scoreViewport(page)).toHaveAttribute("data-score-zoom", "150");
}

/** The wait for a smooth scroll to stop. */
async function scrollSettled(page: Page): Promise<void> {
  let last = "";
  await expect.poll(async () => {
    const now = await scoreViewport(page).evaluate((element) => `${element.scrollLeft},${element.scrollTop}`);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [150, 150, 150, 250], message: "the score has stopped scrolling" }).toBe(true);
}

/** Scrolls the score area (instantly) so the measure furthest right, down or up-left is in its middle; where it is now. */
function bringToMiddle(page: Page, which: "right" | "bottom" | "top-left") {
  return scoreViewport(page).evaluate((area, edge) => {
    const spots = Array.from(document.querySelectorAll<HTMLElement>(".measure-hotspot")).filter((element) => element.getBoundingClientRect().width > 0);
    if (!spots.length) return null;
    const key = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      return edge === "right" ? box.right : edge === "bottom" ? box.bottom : -(box.left + box.top);
    };
    const pick = spots.reduce((best, element) => (key(element) > key(best) ? element : best));
    const view = area.getBoundingClientRect();
    const box = pick.getBoundingClientRect();
    area.style.scrollBehavior = "auto";
    area.scrollLeft += box.left + box.width / 2 - (view.left + view.width / 2);
    area.scrollTop += box.top + box.height / 2 - (view.top + view.height / 2);
    area.style.scrollBehavior = "";
    const now = pick.getBoundingClientRect();
    return { label: pick.getAttribute("aria-label")!, x: now.left + now.width / 2, y: now.top + now.height / 2 };
  }, which);
}

/** Every scroll offset outside the score area: the workspace and the app clip their children, the page does not scroll. */
function strayScroll(page: Page) {
  return page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    const offsets = (element: Element) => [element.scrollLeft, element.scrollTop];
    return {
      workspace: offsets(document.querySelector(".workspace")!),
      app: offsets(document.querySelector(".practice-app")!),
      page: offsets(root),
    };
  });
}

/** True when the closed drawer's box is wholly outside the part of the workspace that shows. */
function drawerHidden(page: Page): Promise<boolean> {
  return drawer(page).evaluate((element) => {
    const box = element.getBoundingClientRect();
    const clip = element.closest(".workspace")!.getBoundingClientRect();
    const width = Math.max(0, Math.min(box.right, window.innerWidth, clip.right) - Math.max(box.left, 0, clip.left));
    const height = Math.max(0, Math.min(box.bottom, window.innerHeight, clip.bottom) - Math.max(box.top, 0, clip.top));
    return width * height === 0;
  });
}

test.describe("the closed drawer stays out of sight while the score scrolls to a measure", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
  test.beforeEach(({}, testInfo) => {
    test.skip(!isTouchProject(testInfo), "the drawer exists on the iPad and phone layouts");
  });

  test("tapping the right-most and the bottom-most measure at 150% (continuous)", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await chooseContinuous150(page);

    // Bring the measure furthest right, furthest down and furthest up-left to the middle of the score area
    // (instantly), then tap it: that is the move that makes the score scroll to a measure by itself.
    for (const corner of ["right", "bottom", "top-left"] as const) {
      let spot: { label: string; x: number; y: number } | null = null;
      await expect.poll(async () => (spot = await bringToMiddle(page, corner)), { message: `a measure to tap at the ${corner}` }).not.toBeNull();
      const { label, x, y } = spot!;
      await page.mouse.click(x, y);
      await expect(page.getByRole("button", { name: label, exact: true }).first()).toHaveClass(/is-current/);
      await scrollSettled(page);

      expect(await strayScroll(page), `no stray scroll after tapping ${label} at ${corner}`)
        .toEqual({ workspace: [0, 0], app: [0, 0], page: [0, 0] });
      expect(await drawerHidden(page), "the closed drawer is still off screen").toBe(true);
      await expect(drawer(page)).toHaveAttribute("inert", "");
    }
  });

  test("playback following the bar through the score", async ({ page }) => {
    await openSong(page, songWithPages(3));
    await chooseContinuous150(page);
    // Step to the last measure with the bar's +1, the way playback advances: each step scrolls to the bar.
    const next = page.getByRole("button", { name: "下一小節", exact: true }).filter({ visible: true });
    const measure = page.locator(".bar-measure");
    for (let step = 0; step < 12; step++) {
      await next.click();
      await scrollSettled(page);
      expect(await strayScroll(page), `after step ${step + 1} (${await measure.textContent()})`)
        .toEqual({ workspace: [0, 0], app: [0, 0], page: [0, 0] });
      expect(await drawerHidden(page)).toBe(true);
    }
  });
});
