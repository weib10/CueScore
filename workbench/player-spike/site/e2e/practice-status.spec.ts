import type { Page } from "@playwright/test";
import {
  backToLibrary, expect, expectKnownIssue, isTouchProject, openDrawerTab, openLibrary, openSong, openSongMenu, scratchSong,
  serverSong, songCard, songMenuButton, statusChip, test, type FixtureSong,
} from "./fixtures";

// Changing a song's practice status writes to the server. Each test uses the
// scratch song of its own project (see scratchSong), so projects can run in parallel.
// Every scratch song starts as "practicing" (練習中).

const sheetStatusButton = (page: Page, song: FixtureSong, label: string) => (
  page.getByRole("dialog", { name: song.title, exact: true }).getByRole("group", { name: `${song.title} 練習狀態`, exact: true }).getByRole("button", { name: label, exact: true })
);

const filterButton = (page: Page, label: string) => (
  page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) })
);

/** The row's chip and, in the ⋯ sheet, the pressed button both show the status; the sheet is closed again afterwards. */
async function expectCardStatus(page: Page, song: FixtureSong, label: string): Promise<void> {
  await expect(statusChip(page, song), "the row's chip").toHaveText(label);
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
  await expectCardStatus(page, song, "練習中");

  await openSongMenu(page, song);
  await sheetStatusButton(page, song, "不練了").click();
  await expect(page.getByRole("dialog", { name: song.title, exact: true }), "choosing closes the sheet").toBeHidden();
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
  await expectCardStatus(page, song, "待練");
  await expect.poll(async () => (await serverSong(page, song))?.practiceStatus, { message: "status on the server" }).toBe("todo");

  await reloadLibrary(page);
  await expectCardStatus(page, song, "待練");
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
