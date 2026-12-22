import {
  backToLibrary, celloSong, chooseInstrument, controlProblems, expect, expectInstrument, expectPageImageLoaded, folderButton, isTouchProject,
  openDrawerTab, openLibrary, fixtureSongs, readOnlySongs, songCard, test,
} from "./fixtures";

// Each instrument has a library of its own: the header's 聲部 switch (in the ⋯ menu on the phone) shows
// one instrument's songs and folders. Clarinet 3 is the default, and 大提琴 holds one read-only song in a folder of its own,
// and scratch songs (fixtures/make_e2e_library.py). Nothing here writes to the server: the switch is remembered on the device.

const celloTitles = () => fixtureSongs().filter((song) => song.instrument === "cello").map((song) => song.title).sort();

/** The library lists the cello's songs, all of them and no others. */
async function expectCelloSongs(page: Parameters<typeof openLibrary>[0]): Promise<void> {
  await expect.poll(async () => (await page.locator("article.song-row h3").allTextContents()).sort()).toEqual(celloTitles());
}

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
  await expectCelloSongs(page);
  await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(folderButton(page, "全部").locator("b")).toHaveText(String(celloTitles().length));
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
  await expectCelloSongs(page);

  await chooseInstrument(page, "Clarinet 3");
  for (const song of readOnlySongs()) await expect(songCard(page, song), song.title).toBeVisible();
  await expect(songCard(page, cello)).toHaveCount(0);
});

test("the library's bar stays one row on a small iPad held upright, and in the PC's window from 744px", async ({ page }, testInfo) => {
  test.skip(!/-(desktop|ipad-portrait)$/.test(testInfo.project.name), "sizes of its own, once per layout and browser");
  // Only the PC itself is told the pairing code; an iPad's bar does not have it.
  let pairingCode: string | null = null;
  await page.route("**/api/songs", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), pairingCode } });
  });
  const header = page.locator("header.library-header");
  const expectOneRow = async (width: number, height: number, items: number) => {
    await page.setViewportSize({ width, height });
    await openLibrary(page);
    const middles = await page.locator(".library-header > .instrument-switch, .library-actions > *").evaluateAll((elements) => elements
      .map((element) => element.getBoundingClientRect())
      .filter((box) => box.height > 0)
      .map((box) => Math.round(box.top + box.height / 2)));
    expect(middles.length, "the switch, the pairing code on the PC, help, YouTube, import and theme").toBe(items);
    expect(Math.max(...middles) - Math.min(...middles), `one row at ${width}px, pairing code ${pairingCode}`).toBeLessThanOrEqual(2);
    if (!isTouchProject(testInfo)) return;
    const buttons = ["Clarinet 3", "大提琴", "？ 使用說明", "YouTube 清單", "＋ 新增樂譜"].map((name) => ({ name, locator: header.getByRole("button", { name, exact: true }) }));
    expect(await controlProblems(page, [...buttons, { name: "深色模式", locator: header.getByRole("switch", { name: "深色模式" }) }]), `at ${width}px`).toEqual([]);
  };
  await expectOneRow(744, 1133, 5);
  await expectOneRow(768, 1024, 5);
  await expectOneRow(820, 1180, 5);

  pairingCode = "808080";
  // 727: a 744px window less Windows' 17px scrollbar, which these browsers do not draw. 919: just under where the brand mark fits.
  for (const width of [727, 744, 768, 815, 861, 901, 919, 961]) {
    await expectOneRow(width, 900, 6);
    await expect(header.locator(".library-actions > .pairing-code")).toHaveText("iPad 配對碼808080");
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
  await expectCelloSongs(page);
});

test("a link to the cello song opens it even while the device shows Clarinet 3", async ({ page }) => {
  const cello = celloSong();
  await page.goto(`/#song=${cello.id}`);
  await expect(page.getByRole("heading", { level: 1, name: cello.title, exact: true })).toBeVisible();
  await backToLibrary(page);
  await expectInstrument(page, "大提琴");
  await expectCelloSongs(page);
});
