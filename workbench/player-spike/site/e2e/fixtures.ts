import { readFileSync } from "node:fs";
import { expect, test as base, type Page, type TestInfo } from "@playwright/test";
import { knownIssues, type KnownIssueCheck } from "./knownIssues";

export { expect };

export type FixtureSong = { id: string; title: string; pages: number };

/** The songs fixtures/make_e2e_library.py wrote for this run. */
export function fixtureSongs(): FixtureSong[] {
  const path = process.env.CUESCORE_E2E_SONGS;
  if (!path) throw new Error("CUESCORE_E2E_SONGS is not set: run the browser tests through test-e2e.ps1.");
  return (JSON.parse(readFileSync(path, "utf-8")) as { songs: FixtureSong[] }).songs;
}

export function songWithPages(pages: number): FixtureSong {
  const song = fixtureSongs().find((candidate) => candidate.pages === pages);
  if (!song) throw new Error(`The synthetic library has no ${pages}-page song.`);
  return song;
}

/**
 * Every test gets a guard that aborts any request leaving 127.0.0.1 and fails
 * the test if one was attempted, so "no network" is checked, not assumed.
 */
export const test = base.extend<{ offlineGuard: string[] }>({
  offlineGuard: [async ({ context }, provide) => {
    const blocked: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "127.0.0.1") return route.continue();
      blocked.push(url.href);
      return route.abort();
    });
    await provide(blocked);
    expect(blocked, "requests to hosts other than 127.0.0.1").toEqual([]);
  }, { auto: true }],
});

/** Mark this test as an expected failure in projects where knownIssues.ts lists the check. */
export function expectKnownIssue(testInfo: TestInfo, check: KnownIssueCheck): void {
  const reason = knownIssues[testInfo.project.name]?.[check];
  test.fail(Boolean(reason), reason);
}

export async function openLibrary(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(page.locator("article.song-card h3").first()).toBeVisible();
}

export function songCard(page: Page, song: FixtureSong) {
  return page.locator("article.song-card").filter({ has: page.getByRole("heading", { level: 3, name: song.title, exact: true }) });
}

/** From the library, open a song and wait until its first page image has really loaded. */
export async function openSong(page: Page, song: FixtureSong): Promise<void> {
  await openLibrary(page);
  await songCard(page, song).getByRole("button", { name: "開啟練習" }).click();
  await expect(page.getByRole("heading", { level: 1, name: song.title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
}

export async function expectPageImageLoaded(page: Page, pageNumber: number): Promise<void> {
  const image = page.getByRole("img", { name: `樂譜第 ${pageNumber} 頁`, exact: true });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
}

/**
 * Everything that can scroll sideways: the page itself, plus any element whose
 * overflow-x lets it scroll and whose content is wider than its box. Each entry
 * names the element and how many CSS pixels it overflows; [] means none.
 */
export function horizontalScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const root = document.scrollingElement ?? document.documentElement;
    const pageOverflow = Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
    if (pageOverflow > 0) found.push(`page +${pageOverflow}px`);
    for (const element of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
      const overflowX = getComputedStyle(element).overflowX;
      if (overflowX !== "auto" && overflowX !== "scroll") continue;
      const extra = element.scrollWidth - element.clientWidth;
      if (extra > 0 && element.offsetParent !== null) {
        const name = element.className && typeof element.className === "string"
          ? `${element.tagName.toLowerCase()}.${element.className.trim().split(/\s+/).join(".")}`
          : element.tagName.toLowerCase();
        found.push(`${name} +${extra}px`);
      }
    }
    return found;
  });
}
