import type { Page } from "@playwright/test";
import {
  expect, expectKnownIssue, openLibrary, scratchSong, serverSong, songCard, songWithPages, test,
} from "./fixtures";

// Deleting a song and the import dialog. Deleting uses the scratch song of the
// test's own project (see scratchSong); the read-only songs are never touched.

/** Answer the next window.confirm(); resolves to the question the page asked. */
function answerNextConfirm(page: Page, accept: boolean): Promise<string> {
  return new Promise((resolve) => {
    page.once("dialog", (dialog) => {
      expect(dialog.type()).toBe("confirm");
      resolve(dialog.message());
      void (accept ? dialog.accept() : dialog.dismiss());
    });
  });
}

async function reloadLibrary(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(page.locator("article.song-card h3").first()).toBeVisible();
}

test("deleting a song removes it for good", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "delete-song");
  const song = scratchSong(testInfo, "delete");
  await openLibrary(page);
  await expect(songCard(page, song)).toBeVisible();

  const question = answerNextConfirm(page, true);
  await songCard(page, song).getByRole("button", { name: "刪除曲目" }).click();
  expect(await question).toContain(song.title);
  await expect(songCard(page, song)).toHaveCount(0);
  await expect.poll(() => serverSong(page, song), { message: "song on the server" }).toBeUndefined();

  await reloadLibrary(page);
  await expect(songCard(page, song)).toHaveCount(0);
  await expect(songCard(page, songWithPages(3))).toBeVisible();
});

test("cancelling the delete confirmation keeps the song", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "delete-song");
  const song = scratchSong(testInfo, "delete-cancel");
  await openLibrary(page);
  await expect(songCard(page, song)).toBeVisible();

  const question = answerNextConfirm(page, false);
  await songCard(page, song).getByRole("button", { name: "刪除曲目" }).click();
  expect(await question).toContain(song.title);
  await expect(songCard(page, song)).toBeVisible();
  expect(await serverSong(page, song), "song on the server").toBeDefined();

  await reloadLibrary(page);
  await expect(songCard(page, song)).toBeVisible();
});

test("import dialog opens and closes without uploading", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "import-dialog");
  // Uploading would start recognition, which this environment has no engine for: only open and cancel.
  const uploads: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/api/import")) uploads.push(request.url()); });
  await openLibrary(page);

  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const dialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel(/Clarinet 3 分部譜 PDF/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "加入並辨識" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "取消" })).toBeVisible();

  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(songCard(page, songWithPages(3))).toBeVisible();
  expect(uploads, "requests to /api/import").toEqual([]);
});
