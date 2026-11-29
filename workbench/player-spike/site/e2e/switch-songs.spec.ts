import {
  backToLibrary, expectKnownIssue, expectPageImageLoaded, openLibrary, openSongFromLibrary, songWithPages, test,
} from "./fixtures";

// Opening songs back and forth used to leave the player stuck without a page image.
// Both songs are read-only, so this test never needs a scratch song.

test("switching between two songs five times always loads page 1", async ({ page }, testInfo) => {
  expectKnownIssue(testInfo, "switch-songs");
  const songA = songWithPages(3);
  const songB = songWithPages(1);
  await openLibrary(page);
  const order = [songA, songB, songA, songB, songA];
  for (const [round, song] of order.entries()) {
    await openSongFromLibrary(page, song);
    await expectPageImageLoaded(page, 1);
    if (round < order.length - 1) await backToLibrary(page);
  }
});
