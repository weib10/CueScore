import type { Page } from "@playwright/test";
import {
  backToLibrary, expect, expectKnownIssue, isTouchProject, openArchivedSection, openDrawerTab, openLibrary, openSong, openSongMenu,
  scratchSong, serverSong, songCard, songMenuButton, songSection, statusChip, test, type FixtureSong,
} from "./fixtures";

// Changing a song's practice status writes to the server. Each test uses the
// scratch song of its own project (see scratchSong), so projects can run in parallel.
// Every scratch song starts as "practicing" (練習中). Under 全部 the list is groups by status and a row has a chip
// only when its status is not its group's: a row just changed stays where it is (BUG-4) and shows the new status as its
// chip; after a reload it is sorted into the group of its status and has no chip.

const sheetStatusButton = (page: Page, song: FixtureSong, label: string) => (
  page.getByRole("dialog", { name: song.title, exact: true }).getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button", { name: label, exact: true })
);

const filterButton = (page: Page, label: string) => (
  page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) })
);

/**
 * The ⋯ sheet's pressed button shows the status; the sheet is closed again afterwards. The row's chip says the status
 * when `chip` is true (the row sits in another status's group), and there is none when it is false.
 */
async function expectCardStatus(page: Page, song: FixtureSong, label: string, chip: boolean): Promise<void> {
  if (chip) await expect(statusChip(page, song), "the row's chip").toHaveText(label);
  else await expect(statusChip(page, song), "the row has no chip").toHaveCount(0);
  await openSongMenu(page, song);
  for (const other of ["練習中", "待練", "不練了"]) {
    await expect(sheetStatusButton(page, song, other), `${other} in the sheet`).toHaveAttribute("aria-pressed", other === label ? "true" : "false");
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: song.title, exact: true })).toBeHidden();
  await expect(songMenuButton(page, song), "the focus goes back to the ⋯ button").toBeFocused();
}

/** Reload the page and wait until the library has listed the songs again. */
async function reloadLibrary(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(page.locator("article.song-card h3").first()).toBeVisible();
}

test("practice status changed in a song's ⋯ sheet is saved and filters follow it", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "card-practice-status");
  const song = scratchSong(testInfo, "status-card");
  await openLibrary(page);
  await expect(songSection(page, "practicing").locator(songCard(page, song))).toBeVisible();
  await expectCardStatus(page, song, "練習中", false);

  await openSongMenu(page, song);
  await sheetStatusButton(page, song, "不練了").click();
  await expect(page.getByRole("dialog", { name: song.title, exact: true }), "choosing closes the sheet").toBeHidden();
  // The row stays in its group and says what it is now.
  await expect(songSection(page, "practicing").locator(songCard(page, song))).toBeVisible();
  await expectCardStatus(page, song, "不練了", true);
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus, { message: "status on the server" }).toBe("archived");

  // After a reload it is sorted into 不練了, which starts folded; opened, the row has no chip.
  await reloadLibrary(page);
  await expect(songCard(page, song)).toHaveCount(0);
  await openArchivedSection(page);
  await expect(songSection(page, "archived").locator(songCard(page, song))).toBeVisible();
  await expectCardStatus(page, song, "不練了", false);

  // The filter row: the card is listed under its new status only.
  await filterButton(page, "不練了").click();
  await expect(filterButton(page, "不練了")).toHaveAttribute("aria-pressed", "true");
  await expect(songCard(page, song)).toBeVisible();
  await filterButton(page, "練習中").click();
  await expect(songCard(page, song)).toBeHidden();
  await filterButton(page, "待練").click();
  await expect(songCard(page, song)).toBeHidden();
  await filterButton(page, "全部").click();
  await openArchivedSection(page);
  await expect(songSection(page, "archived").locator(songCard(page, song))).toBeVisible();
});

/**
 * Change the scratch song's status from 練習中 to 待練 in the player, then check the library card,
 * the server and a reload. `reachSwitch` brings the player's status switch on screen first.
 */
async function changeStatusInPlayer(page: Page, song: FixtureSong, reachSwitch: () => Promise<void>): Promise<void> {
  await openSong(page, song);
  await reachSwitch();
  const group = page.getByRole("group", { name: "練習狀態", exact: true });
  await expect(group.getByRole("button", { name: "練習中", exact: true })).toHaveAttribute("aria-pressed", "true");

  await group.getByRole("button", { name: "待練", exact: true }).click();
  await expect(group.getByRole("button", { name: "待練", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: "練習中", exact: true })).toHaveAttribute("aria-pressed", "false");

  await backToLibrary(page);
  // The library came up with the song in 練習中 and holds still: it stays there, with its new status as a chip.
  await expect(songSection(page, "practicing").locator(songCard(page, song))).toBeVisible();
  await expectCardStatus(page, song, "待練", true);
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus, { message: "status on the server" }).toBe("todo");

  await reloadLibrary(page);
  await expect(songSection(page, "todo").locator(songCard(page, song))).toBeVisible();
  await expectCardStatus(page, song, "待練", false);
}

test("practice status changed in the player is saved and shown on the library card", async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), "the iPad and phone change it in the control drawer: see the next test");
  expectKnownIssue(testInfo, "player-practice-status");
  await changeStatusInPlayer(page, scratchSong(testInfo, "status-player"), async () => {});
});

// The same flow and scratch song as the test above, which skips the touch projects, so the two never share a song.
test("practice status changed in the control drawer is saved and shown on the library card", async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo), "the desktop changes it in the top bar: see the test above");
  expectKnownIssue(testInfo, "player-practice-status");
  await changeStatusInPlayer(page, scratchSong(testInfo, "status-player"), () => openDrawerTab(page, "練習與譜面"));
});
