import type { Page } from "@playwright/test";
import {
  backToLibrary, expect, expectKnownIssue, openLibrary, openSong, scratchSong, serverSong, songCard, test,
  type FixtureSong,
} from "./fixtures";

// Changing a song's practice status writes to the server. Each test uses the
// scratch song of its own project (see scratchSong), so projects can run in parallel.
// Every scratch song starts as "practicing" (練習中).

const cardStatusButton = (page: Page, song: FixtureSong, label: string) => (
  songCard(page, song).getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button", { name: label, exact: true })
);

const filterButton = (page: Page, label: string) => (
  page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) })
);

async function expectCardStatus(page: Page, song: FixtureSong, label: string): Promise<void> {
  for (const other of ["練習中", "待練", "不練了"]) {
    await expect(cardStatusButton(page, song, other), `${other} on the card`).toHaveAttribute("aria-pressed", other === label ? "true" : "false");
  }
}

/** Reload the page and wait until the library has listed the songs again. */
async function reloadLibrary(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(page.locator("article.song-card h3").first()).toBeVisible();
}

test("practice status changed on a library card is saved and filters follow it", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "card-practice-status");
  const song = scratchSong(testInfo, "status-card");
  await openLibrary(page);
  await expectCardStatus(page, song, "練習中");

  await cardStatusButton(page, song, "不練了").click();
  await expectCardStatus(page, song, "不練了");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus, { message: "status on the server" }).toBe("archived");

  await reloadLibrary(page);
  await expectCardStatus(page, song, "不練了");

  // The filter row: the card is listed under its new status only.
  await filterButton(page, "不練了").click();
  await expect(filterButton(page, "不練了")).toHaveAttribute("aria-pressed", "true");
  await expect(songCard(page, song)).toBeVisible();
  await filterButton(page, "練習中").click();
  await expect(songCard(page, song)).toBeHidden();
  await filterButton(page, "待練").click();
  await expect(songCard(page, song)).toBeHidden();
  await filterButton(page, "全部").click();
  await expect(songCard(page, song)).toBeVisible();
});

test("practice status changed in the player is saved and shown on the library card", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "player-practice-status");
  const song = scratchSong(testInfo, "status-player");
  await openSong(page, song);
  const group = page.getByRole("group", { name: "練習狀態", exact: true });
  await expect(group.getByRole("button", { name: "練習中", exact: true })).toHaveAttribute("aria-pressed", "true");

  await group.getByRole("button", { name: "待練", exact: true }).click();
  await expect(group.getByRole("button", { name: "待練", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: "練習中", exact: true })).toHaveAttribute("aria-pressed", "false");

  await backToLibrary(page);
  await expectCardStatus(page, song, "待練");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus, { message: "status on the server" }).toBe("todo");

  await reloadLibrary(page);
  await expectCardStatus(page, song, "待練");
});
