import { expect, horizontalScrollers, isTouchProject, openDrawerTab, openLibrary, openSongFromLibrary, rewriteSongsResponse, songWithPages, test } from "./fixtures";

// The server's own messages, with a long title. backend/test_unreadable_files.py damages real files; here only this
// page's answer is rewritten, because every project shares one server.
const SONGS_ERROR = "有 1 首曲目的資料檔損壞，沒有列在下面：「一首名字很長的合成練習曲，看訊息會不會把畫面撐寬」（0123456789abcdef）。樂譜檔案都還在 PC 上，修好曲目資料夾裡的 manifest.json 就會回來。";
const YOUTUBE_ERROR = "YouTube 設定檔損壞，目前先不顯示影片和配對；下次修改 YouTube 設定時，會先把損壞的舊檔另存備份再重新建立。";

test("a damaged song and damaged YouTube settings are named, and the other songs still open", async ({ page }, testInfo) => {
  await rewriteSongsResponse(page, (body) => {
    body.songsError = SONGS_ERROR;
    body.youtubeLibrary = null;
    body.youtubeLibraryError = YOUTUBE_ERROR;
  });
  await openLibrary(page);
  for (const message of [SONGS_ERROR, YOUTUBE_ERROR]) {
    await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
  }
  expect(await horizontalScrollers(page)).toEqual([]);

  await openSongFromLibrary(page, songWithPages(1));
  if (isTouchProject(testInfo)) await openDrawerTab(page, "YouTube");
  await expect(page.getByRole("region", { name: "YouTube 伴奏", exact: true }).getByRole("alert")).toHaveText(YOUTUBE_ERROR);
  expect(await horizontalScrollers(page, { exceptScoreViewport: true })).toEqual([]);
});
