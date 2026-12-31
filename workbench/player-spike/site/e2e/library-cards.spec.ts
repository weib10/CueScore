import type { Page } from "@playwright/test";
import {
  backToLibrary, expect, expectPageImageLoaded, horizontalScrollers, isTouchProject, openArchivedSection, openLibrary, rewriteSongsResponse,
  songCard, songMenuButton, scratchSong, songWithPages, test,
} from "./fixtures";

// The library as cards, which is how a device that never chose opens it: the opening of the score over the card's
// scene. Nothing here writes to the server.

const viewButton = (page: Page, name: "清單" | "卡片") => (
  page.getByRole("group", { name: "顯示方式", exact: true }).getByRole("button", { name, exact: true })
);

/** How far apart two pictures of the same size are where they differ most: blending rounds, so it is rarely 0. */
function largestDifference(page: Page, first: Buffer, second: Buffer): Promise<number> {
  return page.evaluate(async (pictures) => {
    const [a, b] = await Promise.all(pictures.map(async (picture) => {
      const image = new Image();
      image.src = `data:image/png;base64,${picture}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [image.naturalWidth, image.naturalHeight];
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    }));
    return a.reduce((most, value, index) => Math.max(most, Math.abs(value - b[index])), 0);
  }, [first.toString("base64"), second.toString("base64")]);
}

test("a card shows the opening of its score, the title, the pages and ⋯, and nothing overflows", async ({ page }) => {
  await openLibrary(page);
  await expect(viewButton(page, "卡片")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("article.song-row")).toHaveCount(0);
  const card = songCard(page, songWithPages(3));
  await card.scrollIntoViewIfNeeded();
  await expect.poll(() => card.locator(".song-scene-notes img").evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]), "the picture came").toEqual([1000, 680]);
  await expect(card.locator(".song-row-meta")).toContainText("3 頁");
  await expect(card.locator(".song-status"), "its group tells its status").toHaveCount(0);

  const problems = await page.locator("article.song-tile").evaluateAll((cards) => cards.flatMap((element) => {
    const name = element.querySelector("h3")?.textContent;
    const box = element.getBoundingClientRect();
    const found: string[] = [];
    if (element.scrollWidth > element.clientWidth) found.push(`${name}: wider than its card`);
    if (box.left < 0 || box.right > document.documentElement.clientWidth) found.push(`${name}: outside the page`);
    // What is said on the card lies inside it, and the words are not under ⋯.
    const more = element.querySelector(".song-row-more")?.getBoundingClientRect();
    for (const selector of [".song-row-open span", ".song-row-meta"]) {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector(selector)!);
      for (const line of Array.from(range.getClientRects())) {
        if (line.left < box.left || line.right > box.right + .5 || line.bottom > box.bottom) found.push(`${name}: ${selector} leaves the card`);
        if (more && line.right > more.left && line.bottom > more.top && line.top < more.bottom) found.push(`${name}: ${selector} is under ⋯`);
      }
    }
    return found;
  }));
  expect(problems).toEqual([]);
  expect(await horizontalScrollers(page), "the library").toEqual([]);
});

test("清單 and 卡片 switch the view, and the device remembers it", async ({ page }, testInfo) => {
  await openLibrary(page);
  const shown = await page.locator("article.song-card").count();
  await viewButton(page, "清單").click();
  await expect(page.locator("article.song-row")).toHaveCount(shown);
  await expect(page.locator(".song-scene")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("article.song-row").first()).toBeVisible();
  await expect(viewButton(page, "清單")).toHaveAttribute("aria-pressed", "true");
  // Counted again: tests running beside this one add and delete songs, and the reload picks that up.
  const afterReload = await page.locator("article.song-row").count();
  await viewButton(page, "卡片").click();
  await expect(page.locator("article.song-tile")).toHaveCount(afterReload);
  await page.reload();
  await expect(page.locator("article.song-tile").first()).toBeVisible();

  if (!isTouchProject(testInfo)) return;
  for (const name of ["清單", "卡片"] as const) {
    const box = (await viewButton(page, name).boundingBox())!;
    expect(box.width >= 44 && box.height >= 44, `${name} is at least 44×44`).toBe(true);
  }
});

test("a tap on the picture opens the song, ⋯ only opens its sheet, and the keyboard shows where it is", async ({ page }) => {
  const song = songWithPages(3);
  await openLibrary(page);
  const card = songCard(page, song);
  await card.locator(".song-scene").scrollIntoViewIfNeeded();
  const scene = (await card.locator(".song-scene").boundingBox())!;
  await page.mouse.click(scene.x + scene.width / 2, scene.y + scene.height / 2);
  await expect(page.getByRole("heading", { level: 1, name: song.title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
  await backToLibrary(page);

  const more = songMenuButton(page, song);
  await more.scrollIntoViewIfNeeded();
  const box = (await more.boundingBox())!;
  expect(box.width >= 44 && box.height >= 44, "⋯ is at least 44×44").toBe(true);
  await more.click();
  await expect(page.getByRole("dialog", { name: song.title, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  // From ⋯ back to the title: the ring goes round the whole card.
  await page.keyboard.press("Shift+Tab");
  const title = card.locator(".song-row-open");
  if (await title.evaluate((element) => element === document.activeElement)) {
    expect(await title.evaluate((element) => {
      const ring = getComputedStyle(element, "::after");
      return `${ring.outlineStyle} ${ring.outlineWidth}`;
    })).toBe("solid 3px");
  }
});

test("a song without a picture, or whose picture cannot be had, is the same card without notes", async ({ page }, testInfo) => {
  // The scratch song no test deletes or changes.
  const [none, broken, ready] = [songWithPages(1), scratchSong(testInfo, "delete-cancel"), songWithPages(3)];
  await rewriteSongsResponse(page, (body) => {
    for (const entry of body.songs) {
      if (entry.id === none.id) entry.openingUrl = null;
      if (entry.id === broken.id) entry.openingUrl = `/api/songs/${broken.id}/no-such-picture`;
      entry.practiceStatus = "practicing";
    }
  });
  // Listening first: a card already on screen asks for its picture as the library opens.
  const failed = page.waitForResponse((response) => response.url().includes("no-such-picture"));
  await openLibrary(page);
  const card = songCard(page, broken);
  await card.scrollIntoViewIfNeeded();
  expect((await failed).status()).toBe(404);
  await expect(songCard(page, none).locator(".song-scene-notes")).toHaveCount(0);
  // Nothing to see where the notes would be: no block of ink, no broken-picture sign.
  const scene = card.locator(".song-scene");
  await page.mouse.move(0, 0);
  const withLayer = await scene.screenshot();
  await card.locator(".song-scene-notes").evaluate((layer) => { (layer as HTMLElement).style.display = "none"; });
  expect(await largestDifference(page, withLayer, await scene.screenshot()), "of 255, in any colour of any pixel").toBeLessThan(25);
  const heights = await Promise.all([none, broken, ready].map((song) => songCard(page, song).locator(".song-scene").evaluate((scene) => Math.round(scene.getBoundingClientRect().height))));
  expect(new Set(heights).size, `scene heights ${heights}`).toBe(1);
});

test("an archived card looks the same, paler, and has the colours it had before", async ({ page }) => {
  const song = songWithPages(3);
  let status = "practicing";
  await rewriteSongsResponse(page, (body) => {
    for (const entry of body.songs) if (entry.id === song.id) entry.practiceStatus = status;
  });
  const sky = () => songCard(page, song).evaluate((card) => (card as HTMLElement).style.getPropertyValue("--sky"));
  await openLibrary(page);
  const before = await sky();
  expect(before).toMatch(/^#/);
  status = "archived";
  await page.reload();
  await openArchivedSection(page);
  await expect(songCard(page, song)).toHaveClass(/\bis-archived\b/);
  expect(await sky()).toBe(before);
  expect(Number(await songCard(page, song).locator(".song-scene").evaluate((scene) => getComputedStyle(scene).opacity))).toBeLessThan(1);
});
