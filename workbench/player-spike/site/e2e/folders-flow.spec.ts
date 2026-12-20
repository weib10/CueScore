import type { Page } from "@playwright/test";
import {
  expect, fixtureFolders, folderButton, openLibrary, openSongMenu, scratchSong, serverSong, songCard, test,
} from "./fixtures";

// The whole folder flow against the real server: create, a refused duplicate, rename, reorder,
// put a song in the folder, filter, search, import into it, delete it (the song stays).
//
// folders.json is one file for the whole library, so this spec runs only in the "folders-*"
// projects (playwright.config.ts), which run one after another; the normal projects only read
// folders. The flow works on a folder it creates and its own scratch song, and leaves the
// synthetic folders exactly as it found them. It works in Clarinet 3's library (the default); the 大提琴
// folder among the synthetic ones is never shown here, and keeps its place in folders.json.

type ServerFolders = { folders: Array<{ id: string; name: string; instrument: string }>; assignments: Record<string, string> };

async function serverFolders(page: Page): Promise<ServerFolders> {
  const response = await page.request.get("/api/songs");
  expect(response.ok(), "GET /api/songs").toBe(true);
  return (await response.json() as { folders: ServerFolders }).folders;
}

/** Clarinet 3's folders, in their order: the library this flow works in. */
const folderIds = async (page: Page) => (await serverFolders(page)).folders
  .filter((folder) => folder.instrument === "clarinet3").map((folder) => folder.id);

test("folders: create, rename, reorder, assign, filter, search, import into, delete (songs stay)", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const song = scratchSong(testInfo, "folder-assign");
  const combination = testInfo.project.name.replace(/^folders-/, "");
  const name = `流程資料夾 ${combination}`;
  const renamed = `流程改名 ${combination}`;
  const otherInstruments = fixtureFolders().filter((folder) => folder.instrument !== "clarinet3").map((folder) => folder.id);
  const original = fixtureFolders().filter((folder) => folder.instrument === "clarinet3").map((folder) => folder.id);
  expect(await folderIds(page), "the synthetic folders, untouched").toEqual(original);

  await openLibrary(page);
  const dialog = page.getByRole("dialog", { name: "我的資料夾" });
  const status = dialog.locator(".manage-folders-status");
  let folderId = "";

  await test.step("create a folder; a duplicate name is refused", async () => {
    await page.getByRole("button", { name: "管理資料夾", exact: true }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox", { name: "新資料夾名稱" }).fill(name);
    await dialog.getByRole("button", { name: "＋ 建立", exact: true }).click();
    await expect(status).toHaveText(`已建立「${name}」`);
    await expect(dialog.getByRole("button", { name: `改名 ${name}`, exact: true })).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "新資料夾名稱" })).toHaveValue("");
    const ids = await folderIds(page);
    expect(ids.slice(0, -1), "added at the end").toEqual(original);
    folderId = ids[ids.length - 1];

    // Names compare without case or width: 合奏 a is 合奏 A.
    await dialog.getByRole("textbox", { name: "新資料夾名稱" }).fill("合奏 ａ");
    await dialog.getByRole("button", { name: "＋ 建立", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("已經有同名的資料夾");
    expect(await folderIds(page), "nothing created").toEqual([...original, folderId]);
    await dialog.getByRole("textbox", { name: "新資料夾名稱" }).fill("");
  });

  await test.step("rename it", async () => {
    await dialog.getByRole("button", { name: `改名 ${name}`, exact: true }).click();
    const field = dialog.getByRole("textbox", { name: `${name} 的新名稱` });
    await expect(field).toBeFocused();
    await field.fill(renamed);
    await field.press("Enter");
    await expect(status).toHaveText(`已改名為「${renamed}」`);
    await expect(dialog.getByRole("button", { name: `改名 ${renamed}`, exact: true })).toBeVisible();
    expect((await serverFolders(page)).folders.find((folder) => folder.id === folderId)?.name).toBe(renamed);
  });

  await test.step("move it up twice and down once with ▲▼", async () => {
    for (const label of ["上移", "上移", "下移"]) {
      const before = await folderIds(page);
      await dialog.getByRole("button", { name: `${label} ${renamed}`, exact: true }).click();
      await expect.poll(async () => (await folderIds(page)).indexOf(folderId)).toBe(before.indexOf(folderId) + (label === "上移" ? -1 : 1));
      await expect(dialog.getByRole("button", { name: `${label} ${renamed}`, exact: true })).toBeEnabled();
    }
    const ids = await folderIds(page);
    expect(ids.indexOf(folderId)).toBe(original.length - 1);
    const rows = await dialog.locator(".manage-folder-name span").allTextContents();
    expect(rows.indexOf(renamed), "the dialog shows the new order").toBe(original.length - 1);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await expect(dialog).toBeHidden();
    const chips = await page.getByRole("group", { name: "依資料夾篩選曲目", exact: true }).getByRole("button").locator("span").allTextContents();
    expect(chips.indexOf(renamed), "the folder row follows (全部 comes first)").toBe(original.length);
    await expect(folderButton(page, renamed).locator("b")).toHaveText("0");
  });

  await test.step("put the scratch song in it from the folder menu of its ⋯ sheet", async () => {
    const sheet = await openSongMenu(page, song);
    const menu = sheet.getByRole("combobox", { name: `${song.title} 的資料夾` });
    await expect(menu).toHaveValue("");
    await menu.selectOption({ label: renamed });
    await expect(sheet, "choosing closes the sheet").toBeHidden();
    await expect(page.locator(".library-toast")).toContainText(`已把「${song.title}」放進「${renamed}」`);
    await expect(songCard(page, song).locator(".song-row-meta")).toContainText(renamed);
    await expect(folderButton(page, renamed).locator("b")).toHaveText("1");
    expect((await serverFolders(page)).assignments[song.id]).toBe(folderId);
  });

  await test.step("filter by it and search inside it", async () => {
    await folderButton(page, renamed).click();
    await expect(folderButton(page, renamed)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("article.song-row h3")).toHaveText([song.title]);
    const search = page.getByRole("searchbox", { name: "搜尋曲名" });
    await search.fill("FOLDER-ASSIGN");
    await expect(page.locator("article.song-row h3")).toHaveText([song.title]);
    await search.fill("Synthetic Etude");
    await expect(page.locator("article.empty-card")).toContainText(`「${renamed}」裡找不到「Synthetic Etude」`);
    await expect(page.getByRole("button", { name: "在全部資料夾找" })).toBeVisible();
    await page.locator("article.empty-card").getByRole("button", { name: "清除搜尋" }).click();
    await expect(songCard(page, song)).toBeVisible();
  });

  await test.step("import into it: the dialog defaults to it and sends its id", async () => {
    // No real upload (there is no recognition engine here and it would add a song mid-run): the request is
    // checked and answered here, the way the server answers a PDF it already has.
    const sent: string[] = [];
    await page.route("**/api/import", async (route) => {
      sent.push(route.request().postDataBuffer()?.toString("latin1") ?? "");
      await route.fulfill({ status: 200, json: { ok: true, existing: true, id: song.id } });
    });
    const pdf = await page.request.get(`/library/${song.id}/clarinet3-original.pdf`);
    expect(pdf.ok(), "the scratch song's PDF").toBe(true);
    await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
    const importDialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
    await expect(importDialog.getByLabel("放進資料夾")).toHaveValue(folderId);
    await importDialog.getByLabel(/Clarinet 3 分部譜 PDF/).setInputFiles({ name: "synthetic.pdf", mimeType: "application/pdf", buffer: await pdf.body() });
    await expect(importDialog.getByLabel("結束頁")).toHaveValue("1");
    await importDialog.getByRole("button", { name: "加入並辨識" }).click();
    await expect(importDialog).toBeHidden();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(new RegExp(`name="folderId"\\r\\n\\r\\n${folderId}\\r\\n`));
    await expect(page.locator(".library-toast")).toContainText(`已放進「${renamed}」`);
    await page.unroute("**/api/import");
  });

  await test.step("delete it: asked once, the song goes back to 未分類 and stays", async () => {
    await page.getByRole("button", { name: "管理資料夾", exact: true }).click();
    await dialog.getByRole("button", { name: `刪除 ${renamed}`, exact: true }).click();
    await expect(dialog.locator(".manage-folder-warning")).toHaveText(`刪除「${renamed}」？裡面 1 首歌會回到「未分類」，歌不會被刪掉。`);
    await dialog.getByRole("button", { name: "刪除資料夾", exact: true }).click();
    await expect(status).toHaveText(`已刪除「${renamed}」，1 首歌回到「未分類」`);
    await expect(dialog.getByRole("button", { name: `改名 ${renamed}`, exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    // The folder being viewed is gone: back to 全部, with the song still there and unfiled.
    await expect(folderButton(page, "全部")).toHaveAttribute("aria-pressed", "true");
    await expect(folderButton(page, renamed)).toHaveCount(0);
    await expect(songCard(page, song).locator(".song-row-meta")).toContainText("未分類");
    const unfiled = await openSongMenu(page, song);
    await expect(unfiled.getByRole("combobox", { name: `${song.title} 的資料夾` })).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(unfiled).toBeHidden();
    expect(await serverSong(page, song), "the song is still on the server").toBeDefined();
    const after = await serverFolders(page);
    expect(after.assignments[song.id]).toBeUndefined();
    expect(await folderIds(page), "the synthetic folders as they were").toEqual(original);
    // Each instrument's folders keep their order; where they sit among another instrument's is not shown anywhere.
    expect(after.folders.filter((folder) => folder.instrument !== "clarinet3").map((folder) => folder.id), "the cello's folder, untouched")
      .toEqual(otherInstruments);
  });
});
