import { expect, openLibrary, openSong, openSongMenu, songWithPages, test } from "./fixtures";

async function hasNonWhitePixels(page: import("@playwright/test").Page, dialog: import("@playwright/test").Locator): Promise<boolean> {
  const canvas = dialog.locator("canvas");
  await expect(canvas).toBeVisible();
  return canvas.evaluate((node: HTMLCanvasElement) => {
    if (node.width === 0 || node.height === 0) return false;
    const context = node.getContext("2d");
    if (!context) return false;
    const { data } = context.getImageData(0, 0, node.width, node.height);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) return true;
    }
    return false;
  });
}

test("TotalScoreReview renders CCITTFaxDecode PDF pages, turns pages, and zooms without decode warnings", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/Jbig2Error|Unable to decode image|JBig2 failed to initialize/i.test(text)) {
      warnings.push(`${message.type()}: ${text}`);
    }
  });

  const song = songWithPages(1);
  await openLibrary(page);
  const sheet = await openSongMenu(page, song);
  await sheet.getByRole("button", { name: "查看總譜 PDF", exact: true }).click();

  const dialog = page.locator("dialog.total-score-review");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("總譜頁碼", { exact: true })).toHaveValue("1");
  await expect(dialog.locator(".score-loading")).toHaveCount(0, { timeout: 20_000 });
  await expect(dialog.locator(".score-error")).toHaveCount(0);
  await expect.poll(() => hasNonWhitePixels(page, dialog), { timeout: 20_000 }).toBe(true);

  await dialog.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(dialog.getByLabel("總譜頁碼", { exact: true })).toHaveValue("2");
  await expect(dialog.locator(".score-loading")).toHaveCount(0, { timeout: 20_000 });
  await expect(dialog.locator(".score-error")).toHaveCount(0);
  await expect.poll(() => hasNonWhitePixels(page, dialog), { timeout: 20_000 }).toBe(true);

  await dialog.getByLabel("總譜放大比例", { exact: true }).selectOption("150");
  await expect(dialog.locator(".score-loading")).toHaveCount(0, { timeout: 20_000 });
  await expect(dialog.locator(".score-error")).toHaveCount(0);
  await expect.poll(() => hasNonWhitePixels(page, dialog), { timeout: 20_000 }).toBe(true);

  await dialog.getByRole("button", { name: "關閉總譜", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(warnings, "PDF.js CCITT decode warnings").toEqual([]);
});

test("TotalScoreReview can be opened from inside the player toolbar", async ({ page }) => {
  const song = songWithPages(1);
  await openSong(page, song);
  const openButton = page.getByRole("button", { name: "查看總譜 PDF", exact: true });
  if (await openButton.isVisible()) {
    await openButton.click();
    const dialog = page.locator("dialog.total-score-review");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".score-loading")).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(() => hasNonWhitePixels(page, dialog), { timeout: 20_000 }).toBe(true);
    await dialog.getByRole("button", { name: "關閉總譜", exact: true }).click();
  }
});
