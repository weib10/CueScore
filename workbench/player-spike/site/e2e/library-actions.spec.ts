import type { Page } from "@playwright/test";
import {
  expect, expectKnownIssue, folderManagerButton, openLibrary, openSongMenu, scratchSong, serverSong, songCard, songWithPages, test,
} from "./fixtures";

// Deleting a song (the last item of its ⋯ sheet) and the import dialog. Deleting uses the scratch song of the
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

  const sheet = await openSongMenu(page, song);
  const question = answerNextConfirm(page, true);
  await sheet.getByRole("button", { name: "刪除曲目", exact: true }).click();
  const asked = await question;
  expect(asked, "the question names the song").toContain(`「${song.title}」`);
  expect(asked, "and says what goes with it").toMatch(/PDF.*辨識結果/);
  await expect(songCard(page, song)).toHaveCount(0);
  await expect(sheet).toBeHidden();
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

  const sheet = await openSongMenu(page, song);
  const question = answerNextConfirm(page, false);
  await sheet.getByRole("button", { name: "刪除曲目", exact: true }).click();
  expect(await question).toContain(`「${song.title}」`);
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


test("folder management stays open while a song is opening", async ({ page }) => {
  const song = songWithPages(3);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => { requested = resolve; });
  await page.route(`**/library/${song.id}/clarinet3.musicxml`, async (route) => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  await openLibrary(page);
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  await started;
  await (await folderManagerButton(page)).click();
  const dialog = page.getByRole("dialog", { name: "我的資料夾" });
  await expect(dialog).toBeVisible();
  release();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await expect(dialog).toBeVisible();
});


test("a song menu stays open when another song finishes opening", async ({ page }) => {
  const opening = songWithPages(3);
  const other = songWithPages(1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => { requested = resolve; });
  await page.route(`**/library/${opening.id}/clarinet3.musicxml`, async (route) => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  await openLibrary(page);
  await songCard(page, opening).getByRole("button", { name: opening.title, exact: true }).click();
  await started;
  await songCard(page, other).evaluate((card) => card.scrollIntoView({ block: "center" }));
  const sheet = await openSongMenu(page, other);
  release();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
});


test("the help dialog stays open while a song is opening", async ({ page }) => {
  const song = songWithPages(3);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => { requested = resolve; });
  await page.route(`**/library/${song.id}/clarinet3.musicxml`, async (route) => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  await openLibrary(page);
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  await started;
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("button", { name: "？ 使用說明" }).click();
  const dialog = page.getByRole("dialog", { name: "練習指南" });
  await expect(dialog).toBeVisible();
  release();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await expect(dialog).toBeVisible();
});


test("an import started while opening keeps its title and file and submits them", async ({ page }) => {
  const song = songWithPages(3);
  const pdf = await page.request.get(`/library/${song.id}/clarinet3-original.pdf`);
  expect(pdf.ok()).toBe(true);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => { requested = resolve; });
  await page.route(`**/library/${song.id}/clarinet3.musicxml`, async (route) => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  let submitted = "";
  await page.route("**/api/import", async (route) => {
    submitted = route.request().postDataBuffer()?.toString("latin1") ?? "";
    await route.fulfill({ status: 200, json: { ok: true, existing: true, id: song.id } });
  });
  await openLibrary(page);
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  await started;
  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const dialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
  await dialog.getByLabel(/Clarinet 3 分部譜 PDF/).setInputFiles({ name: "synthetic.pdf", mimeType: "application/pdf", buffer: await pdf.body() });
  await dialog.getByLabel("曲名（可不填）").fill("Example title");
  release();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await expect(dialog.getByLabel("曲名（可不填）")).toHaveValue("Example title");
  await expect(dialog.getByLabel(/Clarinet 3 分部譜 PDF/)).toHaveValue(/synthetic\.pdf$/);
  await dialog.getByRole("button", { name: "加入並辨識" }).click();
  await expect(dialog).toBeHidden();
  expect(submitted).toContain("Example title");
  expect(submitted).toContain('filename="synthetic.pdf"');
});


test("the YouTube dialog stays open while a song is opening", async ({ page }) => {
  const song = songWithPages(3);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => { requested = resolve; });
  await page.route(`**/library/${song.id}/clarinet3.musicxml`, async (route) => {
    requested();
    await held;
    await route.continue().catch(() => {});
  });
  await openLibrary(page);
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  await started;
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("button", { name: "YouTube 清單" }).click();
  const dialog = page.getByRole("dialog", { name: "YouTube 影片／播放清單" });
  await expect(dialog).toBeVisible();
  release();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await expect(dialog).toBeVisible();
});
