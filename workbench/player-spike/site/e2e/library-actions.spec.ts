import type { Locator, Page } from "@playwright/test";
import { formatDisplayTitle } from "../app/libraryFilter";
import {
  expect, expectKnownIssue, expectPageImageLoaded, folderManagerButton, openLibrary, openSongMenu, scratchSong, serverSong, songCard, songWithPages, test, useListView,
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

for (const [where, block] of [["the middle", "center"], ["the bottom edge", "end"]] as const) {
  test(`an action that fails on a song at ${where} of the screen says so there, and nothing moves`, async ({ page }, testInfo) => {
    const song = scratchSong(testInfo, "hold-still");
    // Scrolling the whole list would have the server draw every card's picture for the first time and hold up the tests beside this one.
    await page.route("**/api/songs/*/opening?*", (route) => route.abort());
    await page.route("**/api/songs/*/practice", (route) => route.abort());
    await page.route(`**/library/${song.id}/clarinet3.musicxml`, (route) => route.abort());
    await openLibrary(page);
    const card = songCard(page, song);
    await card.evaluate((element, to) => element.scrollIntoView({ block: to, behavior: "instant" }), block);
    const place = async () => ({ scrolled: await page.evaluate(() => window.scrollY), card: await card.boundingBox() });
    const before = await place();
    expect(before.scrolled, "the list is scrolled down").toBeGreaterThan(100);

    const notice = page.getByRole("alert");
    const expectInView = async (what: string) => {
      await expect(notice).toBeVisible();
      await expect(notice, `${what}: wholly on the screen`).toBeInViewport({ ratio: 1 });
      const box = (await notice.boundingBox())!;
      const now = await place();
      expect(now, `${what}: the list stays where it is`).toEqual(before);
      expect(box.y >= now.card!.y + now.card!.height || box.y + box.height <= now.card!.y, `${what}: clear of the song`).toBe(true);
    };
    const sheet = await openSongMenu(page, song);
    await sheet.getByRole("button", { name: "待練", exact: true }).click();
    await expectInView("practice status");
    await notice.getByRole("button", { name: "關閉訊息", exact: true }).click();
    await expect(notice).toHaveCount(0);

    await card.getByRole("button", { name: song.title, exact: true }).click();
    await expect(page.locator(".opening-banner")).toHaveCount(0);
    await expectInView("opening");

    // It keeps clear of the song while the list is scrolled on, also after it has settled at the foot of the screen.
    const expectClear = (what: string) => expect.poll(async () => {
      const [said, about] = [(await notice.boundingBox())!, (await card.boundingBox())!];
      return Math.max(0, Math.min(said.y + said.height, about.y + about.height) - Math.max(said.y, about.y));
    }, { message: `${what}: pixels of the song under the notice` }).toBe(0);
    for (const to of ["center", "end", "center", "end"] as const) {
      await card.evaluate((element, block) => element.scrollIntoView({ block, behavior: "instant" }), to);
      await expectClear(`scrolled to ${to}`);
    }
    // And when the screen gets shorter, as when a tablet is turned: the song is now at its foot.
    await card.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
    await expectClear("before the screen gets shorter");
    const full = page.viewportSize()!;
    const about = (await card.boundingBox())!;
    await page.setViewportSize({ width: full.width, height: Math.ceil(about.y + about.height) + 4 });
    await expectClear("on a shorter screen");
    await page.setViewportSize(full);

    // Wherever it was put, the header is free again once the list is scrolled back to its top.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const box = async (target: Locator) => (await target.boundingBox())!;
    const add = await box(page.getByRole("button", { name: "＋ 新增樂譜" }).first());
    await expect.poll(async () => (await box(notice)).y, { message: "below the header's buttons" }).toBeGreaterThan(add.y + add.height);

    // Two quick taps on × only close it: the song underneath stays shut.
    const close = await box(notice.getByRole("button", { name: "關閉訊息", exact: true }));
    await page.mouse.dblclick(close.x + close.width / 2, close.y + close.height / 2, { delay: 40 });
    await expect(notice).toHaveCount(0);
    await page.waitForTimeout(600); // long enough for a song that was tapped to start opening
    await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
    expect(new URL(page.url()).hash, "no song is opened").toBe("");
  });
}

for (const view of ["cards", "rows"] as const) {
  test(`at the end of the list (${view}) a failure leaves the last song's menu button free`, async ({ page }) => {
    await page.route("**/api/songs/*/opening?*", (route) => route.abort()); // a new library draws its pictures first
    await page.route("**/library/*/clarinet3.musicxml", (route) => route.abort());
    if (view === "rows") await useListView(page);
    await openLibrary(page);
    await page.locator("article.song-card").first().locator(".song-row-open").click(); // not the last song: the notice keeps clear of its own
    const notice = page.getByRole("alert");
    await expect(notice).toBeVisible();
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
    const last = page.locator("article.song-card").last().getByRole("button", { name: / 的操作$/ });
    await expect.poll(async () => {
      const [said, button] = [(await notice.boundingBox())!, (await last.boundingBox())!];
      return Math.max(0, Math.min(said.y + said.height, button.y + button.height) - Math.max(said.y, button.y));
    }, { message: "pixels of the button under the notice" }).toBe(0);
  });
}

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

test("without a connection, opening a song says so in Chinese, and 重試 opens it once the PC is back", async ({ page }) => {
  const song = songWithPages(3);
  const score = `**/library/${song.id}/clarinet3.musicxml`;
  await page.route("**/api/songs/*/opening?*", (route) => route.abort()); // a new library draws its pictures first
  await openLibrary(page);
  await page.route(score, (route) => route.abort());
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  const notice = page.getByRole("alert");
  await expect(notice).toContainText(`目前連不上 PC，無法開啟「${song.title}」`);
  const retry = notice.getByRole("button", { name: "重試", exact: true });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.click();
  await expect(retry, "still down: it says so again").toBeVisible();
  await page.unroute(score);
  await page.route(score, async (route) => { await new Promise((resolve) => { setTimeout(resolve, 600); }); await route.continue(); });
  // Two quick taps are one: the second must not open the song underneath instead.
  const spot = (await retry.boundingBox())!;
  await page.mouse.dblclick(spot.x + spot.width / 2, spot.y + spot.height / 2, { delay: 40 });
  await expect(page.getByRole("heading", { level: 1, name: formatDisplayTitle(song.title), exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
});

test("without a connection, an import says so in Chinese, keeps what was filled in, and 重試 sends it once", async ({ page }) => {
  const song = songWithPages(1);
  let down = true;
  const arrived: string[] = [];
  await page.route("**/api/import", async (route) => {
    if (down) return route.abort();
    arrived.push(route.request().postDataBuffer()!.toString("utf-8"));
    await new Promise((resolve) => { setTimeout(resolve, 300); }); // long enough for a second tap to land while it is sent
    // Uploading would start recognition, which this environment has no engine for.
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/songs/*/opening?*", (route) => route.abort()); // a new library draws its pictures first
  await openLibrary(page);
  const pdf = await page.request.get(`/library/${song.id}/clarinet3-original.pdf`);
  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const dialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
  await dialog.getByLabel(/Clarinet 3 分部譜 PDF/).setInputFiles({ name: "synthetic.pdf", mimeType: "application/pdf", buffer: await pdf.body() });
  await expect(dialog.getByLabel("結束頁")).toHaveValue("1");
  await dialog.getByLabel("曲名（可不填）").fill("Kept While Offline");
  await dialog.getByRole("button", { name: "加入並辨識" }).click();

  const notice = dialog.getByRole("alert");
  await expect(notice).toContainText("目前連不上 PC，無法匯入樂譜");
  await expect(dialog.getByLabel("曲名（可不填）")).toHaveValue("Kept While Offline");
  down = false;
  // Two quick taps are one: they send one song, and the second presses nothing else.
  const spot = (await notice.getByRole("button", { name: "重試", exact: true }).boundingBox())!;
  await page.mouse.dblclick(spot.x + spot.width / 2, spot.y + spot.height / 2, { delay: 40 });
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(600); // long enough for a second request, or for a song that was tapped to start opening
  expect(new URL(page.url()).hash, "no song is opened").toBe("");
  expect(arrived, "one song is sent").toHaveLength(1);
  expect(arrived[0]).toContain("Kept While Offline");
  expect(arrived[0], "with its file").toContain("synthetic.pdf");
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


test("changing another song's status while opening is saved", async ({ page }, testInfo) => {
  const opening = songWithPages(3);
  const other = scratchSong(testInfo, "open-status");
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
  const sheet = await openSongMenu(page, other);
  release();
  await sheet.getByRole("group", { name: `${other.title} 練習狀態` }).getByRole("button", { name: "不練了", exact: true }).click();
  await expect.poll(async () => (await serverSong(page, other))?.practiceStatus).toBe("archived");
});


test("deleting another song while opening asks and removes it", async ({ page }, testInfo) => {
  const opening = songWithPages(3);
  const other = scratchSong(testInfo, "open-delete");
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
  const sheet = await openSongMenu(page, other);
  release();
  const question = answerNextConfirm(page, true);
  await sheet.getByRole("button", { name: "刪除曲目", exact: true }).click();
  expect(await question).toContain(other.title);
  await expect.poll(() => serverSong(page, other)).toBeUndefined();
});


test("adding a background score to another song while opening sends the file", async ({ page }, testInfo) => {
  const opening = songWithPages(3);
  const other = scratchSong(testInfo, "open-background");
  const xml = await page.request.get(`/library/${opening.id}/clarinet3.musicxml`);
  expect(xml.ok()).toBe(true);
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
  const sheet = await openSongMenu(page, other);
  release();
  const response = page.waitForResponse(`**/api/songs/${other.id}/import-background`);
  await sheet.getByLabel(`為${other.title}匯入總譜 MusicXML`).setInputFiles({ name: "synthetic.musicxml", mimeType: "application/xml", buffer: await xml.body() });
  expect((await response).ok()).toBe(true);
  await expect(page.locator(".library-toast")).toContainText(other.title);
});


test("a pending open still permits searching, cancelling and opening a different song", async ({ page }) => {
  const opening = songWithPages(3);
  const other = songWithPages(1);
  let requests = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/library/${opening.id}/clarinet3.musicxml`, async (route) => {
    requests += 1;
    await held;
    await route.continue().catch(() => {});
  });
  await openLibrary(page);
  const open = () => songCard(page, opening).getByRole("button", { name: opening.title, exact: true }).click();
  await open();
  await expect.poll(() => requests).toBe(1);
  const search = page.getByRole("searchbox", { name: "搜尋曲名" });
  await search.fill(other.title);
  await expect(songCard(page, other)).toBeVisible();
  await search.clear();
  await page.locator(".opening-banner").getByRole("button", { name: "取消" }).click();
  await expect(page.locator(".opening-banner")).toBeHidden();
  await open();
  await expect.poll(() => requests).toBe(2);
  await songCard(page, other).getByRole("button", { name: other.title, exact: true }).click();
  release();
  await expect(page.getByRole("heading", { level: 1, name: other.title, exact: true })).toBeVisible();
});
