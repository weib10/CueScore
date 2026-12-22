import {
  backToLibrary, celloSong, chooseInstrument, expect, expectInstrument, expectPageImageLoaded, folderButton, isTouchProject,
  openDrawerTab, openLibrary, readOnlySongs, songCard, test,
} from "./fixtures";

// Each instrument has a library of its own: the header's 聲部 switch (in the ⋯ menu on the phone) shows
// one instrument's songs and folders. Clarinet 3 is the default, and 大提琴 holds one read-only song in a folder of its own
// (fixtures/make_e2e_library.py). Nothing here writes to the server: the switch is remembered on the device.

const rowTitles = (page: Parameters<typeof openLibrary>[0]) => page.locator("article.song-row h3");

test("the 聲部 switch starts on Clarinet 3 and shows each instrument's songs and folders apart", async ({ page }) => {
  const cello = celloSong();
  await openLibrary(page);
  await expectInstrument(page, "Clarinet 3");
  for (const song of readOnlySongs()) await expect(songCard(page, song), song.title).toBeVisible();
  await expect(songCard(page, cello), "the cello song is not in Clarinet 3's library").toHaveCount(0);
  await expect(folderButton(page, "合奏 A")).toBeVisible();
  await expect(folderButton(page, "弦樂練習"), "nor is the cello's folder").toHaveCount(0);

  await chooseInstrument(page, "大提琴");
  await expectInstrument(page, "大提琴");
  await expect(rowTitles(page)).toHaveText([cello.title]);
  await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(folderButton(page, "全部").locator("b")).toHaveText("1");
  await expect(folderButton(page, "弦樂練習").locator("b")).toHaveText("1");
  await expect(folderButton(page, "合奏 A"), "Clarinet 3's folders are not offered").toHaveCount(0);

  // A new song added here is a cello song: the dialog says so (cancelled, nothing is sent).
  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const dialog = page.getByRole("dialog", { name: "匯入大提琴樂譜" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel(/大提琴分部譜 PDF/)).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();

  // This device remembers the instrument.
  await page.reload();
  await expectInstrument(page, "大提琴");
  await expect(rowTitles(page)).toHaveText([cello.title]);

  await chooseInstrument(page, "Clarinet 3");
  for (const song of readOnlySongs()) await expect(songCard(page, song), song.title).toBeVisible();
  await expect(songCard(page, cello)).toHaveCount(0);
});

test("the library's bar stays one row on a small iPad held upright", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("ipad-portrait"), "a size of its own, once per browser");
  // Only the PC itself is told the pairing code; an iPad's bar does not have it.
  await page.route("**/api/songs", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), pairingCode: null } });
  });
  for (const viewport of [{ width: 744, height: 1133 }, { width: 768, height: 1024 }, { width: 820, height: 1180 }]) {
    await page.setViewportSize(viewport);
    await openLibrary(page);
    const middles = await page.locator(".library-header > .instrument-switch, .library-actions > *").evaluateAll((items) => items
      .map((item) => item.getBoundingClientRect())
      .filter((box) => box.height > 0)
      .map((box) => Math.round(box.top + box.height / 2)));
    expect(middles.length, "the switch, help, YouTube, import and theme").toBe(5);
    expect(Math.max(...middles) - Math.min(...middles), `one row at ${viewport.width}px`).toBeLessThanOrEqual(2);
  }
});

test("the cello song opens with 大提琴 in its mixer, and going back shows the cello's library", async ({ page }, testInfo) => {
  const cello = celloSong();
  await openLibrary(page);
  await chooseInstrument(page, "大提琴");
  await songCard(page, cello).getByRole("button", { name: cello.title, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: cello.title, exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);

  if (isTouchProject(testInfo)) await openDrawerTab(page, "混音");
  const mixer = isTouchProject(testInfo)
    ? page.getByRole("tabpanel", { name: "混音", exact: true })
    : page.locator("aside.control-panel");
  await expect(mixer.getByRole("slider", { name: "大提琴音量", exact: true })).toBeVisible();
  await expect(mixer.getByRole("button", { name: "靜音大提琴", exact: true })).toBeVisible();
  await expect(mixer.locator("label").filter({ hasText: "大提琴" }).first()).toBeVisible();
  await expect(mixer).not.toContainText(/clarinet/i);

  if (isTouchProject(testInfo)) {
    const toggle = page.getByRole("button", { name: "控制", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  }
  await backToLibrary(page);
  await expectInstrument(page, "大提琴");
  await expect(rowTitles(page)).toHaveText([cello.title]);
});

test("a link to the cello song opens it even while the device shows Clarinet 3", async ({ page }) => {
  const cello = celloSong();
  await page.goto(`/#song=${cello.id}`);
  await expect(page.getByRole("heading", { level: 1, name: cello.title, exact: true })).toBeVisible();
  await backToLibrary(page);
  await expectInstrument(page, "大提琴");
  await expect(rowTitles(page)).toHaveText([cello.title]);
});
