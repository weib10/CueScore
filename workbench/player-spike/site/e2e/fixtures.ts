import { readFileSync } from "node:fs";
import { expect, test as base, type Locator, type Page, type TestInfo } from "@playwright/test";
import { formatDisplayTitle } from "../app/libraryFilter";
import { knownIssues, type KnownIssueCheck } from "./knownIssues";

export { expect };
export { expectHoldsStill, type HoldsStillOptions } from "./holdStill";

/** The instruments a synthetic song or folder can belong to (each has its own library). */
export type FixtureInstrument = "clarinet3" | "cello";

/** `flow` and `project` are set only on scratch songs (see scratchSong). */
export type FixtureSong = { id: string; title: string; pages: number; instrument: FixtureInstrument; flow?: string; project?: string };

/** A folder of the synthetic folders.json; `songs` are the ids it starts with. */
export type FixtureFolder = { id: string; name: string; songs: string[]; instrument: FixtureInstrument };

function fixtureSummary(): { songs: FixtureSong[]; folders: FixtureFolder[] } {
  const path = process.env.CUESCORE_E2E_SONGS;
  if (!path) throw new Error("CUESCORE_E2E_SONGS is not set: run the browser tests through test-e2e.ps1.");
  return JSON.parse(readFileSync(path, "utf-8")) as { songs: FixtureSong[]; folders: FixtureFolder[] };
}

/** Every song fixtures/make_e2e_library.py wrote for this run, scratch songs included. */
export function fixtureSongs(): FixtureSong[] {
  return fixtureSummary().songs;
}

/**
 * The synthetic folders, in their starting order. Only the folder flow (the "folders-*"
 * projects, run one after another) creates, renames, reorders or deletes folders, and it
 * leaves these as it found them; every other test only reads them.
 */
export function fixtureFolders(): FixtureFolder[] {
  return fixtureSummary().folders;
}

export function fixtureFolder(name: string): FixtureFolder {
  const folder = fixtureFolders().find((candidate) => candidate.name === name);
  if (!folder) throw new Error(`The synthetic library has no folder named ${name}.`);
  return folder;
}

/**
 * The songs no test writes to: they stay in the library for the whole run. By default the Clarinet 3
 * ones, which a fresh browser's library shows (the instrument switch starts on Clarinet 3).
 */
export function readOnlySongs(instrument: FixtureInstrument = "clarinet3"): FixtureSong[] {
  return fixtureSongs().filter((song) => !song.flow && song.instrument === instrument);
}

/** The one read-only 大提琴 song; the cello's other songs are scratch songs. */
export function celloSong(): FixtureSong {
  const [song] = readOnlySongs("cello");
  if (!song) throw new Error("The synthetic library has no 大提琴 song.");
  return song;
}

const INSTRUMENT_LABELS = ["Clarinet 3", "大提琴"];

/** The 聲部 switch's button for an instrument ("Clarinet 3" or "大提琴"): in the header, or in the ⋯ menu on the phone. */
export function instrumentButton(page: Page, label: string) {
  return page.getByRole("group", { name: "聲部", exact: true }).getByRole("button", { name: label, exact: true });
}

/** Run `step` with the 聲部 switch in view: the phone folds it into the ⋯ menu, which is opened for it (and closed after, if still open). */
async function withInstrumentSwitch(page: Page, step: () => Promise<void>): Promise<void> {
  const more = page.locator("header.library-header").getByRole("button", { name: "更多", exact: true });
  const folded = !await page.locator(".instrument-switch.is-in-header").isVisible();
  if (folded) {
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
  }
  await step();
  if (folded && await more.getAttribute("aria-expanded") === "true") {
    await page.keyboard.press("Escape");
    await expect(more).toHaveAttribute("aria-expanded", "false");
  }
}

/** Show an instrument's library with the 聲部 switch. */
export async function chooseInstrument(page: Page, label: string): Promise<void> {
  await withInstrumentSwitch(page, () => instrumentButton(page, label).click());
}

/** The library shows `label`'s songs: its switch button is the pressed one (the phone also names it after the app's name). */
export async function expectInstrument(page: Page, label: string): Promise<void> {
  const detail = page.locator("header.library-header .title-block .brand-detail");
  if (await detail.isVisible()) await expect(detail).toHaveText(` · ${label}`);
  await withInstrumentSwitch(page, async () => {
    for (const other of INSTRUMENT_LABELS) {
      await expect(instrumentButton(page, other)).toHaveAttribute("aria-pressed", String(other === label));
    }
  });
}

export function songWithPages(pages: number): FixtureSong {
  const song = readOnlySongs().find((candidate) => candidate.pages === pages);
  if (!song) throw new Error(`The synthetic library has no read-only ${pages}-page song.`);
  return song;
}

/**
 * The song a test that changes or deletes data may use: one per writing flow
 * and per Playwright project, so projects running in parallel against the same
 * server never touch each other's song. Add a flow to SCRATCH_FLOWS in
 * fixtures/make_e2e_library.py before using a new name here.
 */
export function scratchSong(testInfo: TestInfo, flow: string): FixtureSong {
  const song = fixtureSongs().find((candidate) => candidate.flow === flow && candidate.project === testInfo.project.name);
  if (!song) {
    throw new Error(`No scratch song for flow "${flow}" in project "${testInfo.project.name}": check SCRATCH_FLOWS and SCRATCH_PROJECTS in make_e2e_library.py.`);
  }
  return song;
}

/**
 * Every test gets a guard that aborts any request leaving 127.0.0.1 and fails
 * the test if one was attempted, so "no network" is checked, not assumed.
 */
export const test = base.extend<{ offlineGuard: string[]; pageErrorGuard: string[] }>({
  offlineGuard: [async ({ context }, provide) => {
    const blocked: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "127.0.0.1") return route.continue();
      blocked.push(url.href);
      return route.abort();
    });
    await provide(blocked);
    expect(blocked, "requests to hosts other than 127.0.0.1").toEqual([]);
  }, { auto: true }],

  // An uncaught JavaScript error in the page fails the test, even if every assertion passed.
  pageErrorGuard: [async ({ page, browserName }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => {
      // The one known exception: Playwright's WebKit build for Windows has no Web Audio, so the
      // player's audio start-up (on opening a song, not only on play) rejects with a ReferenceError
      // naming AudioContext. Real iPad Safari has it.
      if (browserName === "webkit" && /Can't find variable: AudioContext/.test(error.message)) return;
      errors.push(`${error.name}: ${error.message}`);
    });
    await provide(errors);
    // The library asks for /api/songs again by itself. A test that ends during such a request must not fail in its route handler.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    expect(errors, "uncaught JavaScript errors on the page").toEqual([]);
  }, { auto: true }],
});

/** Mark this test as an expected failure in projects where knownIssues.ts lists the check. */
export function expectKnownIssue(testInfo: TestInfo, check: KnownIssueCheck): void {
  const reason = knownIssues[testInfo.project.name]?.[check];
  test.fail(Boolean(reason), reason);
}

/** Before the page loads: show the library as compact rows (清單); a device that never chose opens with cards. */
export async function useListView(page: Page): Promise<void> {
  await page.addInitScript(() => { if (!localStorage.getItem("library-view")) localStorage.setItem("library-view", "list"); });
}

/** `path` is where the library opens: "/?dev=1" is developer mode (the recognized score and its switches). */
export async function openLibrary(page: Page, path = "/"): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
  await expect(page.locator("article.song-card h3").first()).toBeVisible();
}

/** The library's folder button for `name` ("全部", a folder's name, or "未分類"). */
export function folderButton(page: Page, name: string) {
  return page.getByRole("group", { name: "依資料夾篩選曲目", exact: true })
    .getByRole("button").filter({ has: page.getByText(name, { exact: true }) });
}

/** The practice-status pill for `label` ("全部", "練習中", "待練", "不練了"). */
export function practicePill(page: Page, label: string) {
  return page.getByRole("group", { name: "依練習狀態篩選曲目", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) });
}

export function songCard(page: Page, song: FixtureSong) {
  return page.locator("article.song-card").filter({ has: page.getByRole("heading", { level: 3, name: song.title, exact: true }) });
}

/** The titles of the songs the library shows, in order. A card shows a title in two parts; its button is named by the whole. */
export function listedTitles(page: Page): Promise<string[]> {
  return page.locator("article.song-card .song-row-open").evaluateAll((buttons) => (
    buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "")));
}

/** Phones keep folder management in the header menu, even before the first folder exists. */
export async function folderManagerButton(page: Page) {
  if (await page.locator('.library-app[data-layout="mobile"]').count()) {
    await page.getByRole("button", { name: "更多", exact: true }).click();
  }
  return page.getByRole("button", { name: "管理資料夾", exact: true });
}

/** The row's ⋯ button (its label names the song; the header's ⋯ is called 更多). */
export function songMenuButton(page: Page, song: FixtureSong) {
  return songCard(page, song).getByRole("button", { name: `${song.title} 的操作`, exact: true });
}

/** Open the song's ⋯ sheet and return it. */
export async function openSongMenu(page: Page, song: FixtureSong) {
  await songMenuButton(page, song).click();
  const sheet = page.getByRole("dialog", { name: song.title, exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
}

/**
 * The row's chip. A row has one only while it is opening, processing or failed, or when its practice status is not
 * the one its place tells (its group's under 全部, the selected pill's otherwise): expect no chip otherwise.
 */
export function statusChip(page: Page, song: FixtureSong) {
  return songCard(page, song).locator(".song-status");
}

/** A group of the list under 全部: "busy" (處理中), "practicing", "todo" or "archived" (the 不練了 group, folded at first). */
export function songSection(page: Page, key: "busy" | "practicing" | "todo" | "archived") {
  return page.locator(`section.song-section[data-section="${key}"]`);
}

/** The 不練了 heading's button, which folds and opens its group. */
export function archivedToggle(page: Page) {
  return page.locator(".song-section-toggle");
}

/** Open the 不練了 group if it is folded. */
export async function openArchivedSection(page: Page): Promise<void> {
  const toggle = archivedToggle(page);
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

/**
 * Answer GET /api/songs with the real body after `change` has altered it (songs' practice status, folders...), so a test
 * can show the library any mix without writing to the shared server. Call before the page loads.
 */
export async function rewriteSongsResponse(page: Page, change: (body: { songs: Array<Record<string, unknown>> } & Record<string, unknown>) => void): Promise<void> {
  await page.route("**/api/songs", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = await response.json() as { songs: Array<Record<string, unknown>> } & Record<string, unknown>;
    change(body);
    await route.fulfill({ response, json: body });
  });
}

/** From the library, open a song and wait until its first page image has really loaded. */
export async function openSong(page: Page, song: FixtureSong, { path }: { path?: string } = {}): Promise<void> {
  await openLibrary(page, path);
  await openSongFromLibrary(page, song);
}

/** Like openSong, for a page that already shows the library (no reload). */
export async function openSongFromLibrary(page: Page, song: FixtureSong): Promise<void> {
  await songCard(page, song).getByRole("button", { name: song.title, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: formatDisplayTitle(song.title), exact: true })).toBeVisible();
  await expectPageImageLoaded(page, 1);
}

/**
 * Before the page loads, store a whole-page (整頁) choice for this song unless one is stored already: for tests
 * about whole-page mode, because without a choice an iPad held sideways opens a score in continuous mode (連續).
 */
export async function chooseWholePage(page: Page, song: FixtureSong): Promise<void> {
  await page.addInitScript((id) => {
    const key = `practice-settings:${id}`;
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ version: 6, displayMode: "page" }));
  }, song.id);
}

/** The iPad and phone projects emulate a touch screen: (pointer: coarse) holds there, and the player has a bar and a drawer. */
export const isTouchProject = (testInfo: TestInfo) => !testInfo.project.name.endsWith("-desktop");

/**
 * The score's play/pause button the user can see: in the side panel on the desktop, in the bar on
 * the iPad and phone (the side panel's copy is hidden there, and the bar's on the desktop).
 */
export function visiblePlayButton(page: Page) {
  return page.locator(".play-button").filter({ visible: true });
}

/** The player's control drawer on the iPad and phone. */
export function drawer(page: Page) {
  return page.locator("aside.control-panel");
}

/** On the iPad and phone: open the control drawer from the bar and switch to one of its tabs. */
export async function openDrawerTab(page: Page, tab: "混音" | "YouTube" | "練習與譜面" | "獨立節拍器"): Promise<void> {
  const toggle = page.getByRole("button", { name: "控制", exact: true });
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(drawer(page)).not.toHaveAttribute("inert", /.*/);
  await page.getByRole("tab", { name: tab, exact: true }).click();
  await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
}

/** From the player, go back to the library. */
export async function backToLibrary(page: Page): Promise<void> {
  await page.getByRole("button", { name: "返回曲庫" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "我的曲庫" })).toBeVisible();
}

/** What the server itself says about one song, read straight from /api/songs; undefined when it is not listed. */
export async function serverSong(page: Page, song: FixtureSong): Promise<{ id: string; practiceStatus?: string } | undefined> {
  const response = await page.request.get("/api/songs");
  expect(response.ok(), "GET /api/songs").toBe(true);
  const body = await response.json() as { songs: Array<{ id: string; practiceStatus?: string }> };
  return body.songs.find((candidate) => candidate.id === song.id);
}

export async function expectPageImageLoaded(page: Page, pageNumber: number): Promise<void> {
  const image = page.getByRole("img", { name: `樂譜第 ${pageNumber} 頁`, exact: true });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
}

/**
 * Everything that can scroll sideways: the page itself, plus any element whose
 * overflow-x lets it scroll and whose content is wider than its box. Each entry
 * names the element and how many CSS pixels it overflows; [] means none.
 * `exceptScoreViewport` leaves out the one element that may: the score area, which scrolls
 * sideways when the score is zoomed in. The phone library's folder row is always left out:
 * it is a single line that scrolls sideways by design (folders-layout.spec.ts checks it is
 * the only thing that does). Nothing else, and not the page, is ever excused.
 */
export function horizontalScrollers(page: Page, { exceptScoreViewport = false } = {}): Promise<string[]> {
  return page.evaluate((skipScoreViewport) => {
    // The phone's folder row is one line that scrolls sideways by design (the iPad and desktop wrap it).
    const phoneFolderRow = document.querySelector('main.library-app[data-layout="mobile"] .folder-scroll');
    const found: string[] = [];
    const root = document.scrollingElement ?? document.documentElement;
    const pageOverflow = Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
    if (pageOverflow > 0) found.push(`page +${pageOverflow}px`);
    for (const element of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
      const overflowX = getComputedStyle(element).overflowX;
      if (overflowX !== "auto" && overflowX !== "scroll") continue;
      if (skipScoreViewport && element.matches(".score-viewport")) continue;
      if (element === phoneFolderRow) continue;
      const extra = element.scrollWidth - element.clientWidth;
      if (extra > 0 && element.offsetParent !== null) {
        const name = element.className && typeof element.className === "string"
          ? `${element.tagName.toLowerCase()}.${element.className.trim().split(/\s+/).join(".")}`
          : element.tagName.toLowerCase();
        found.push(`${name} +${extra}px`);
      }
    }
    return found;
  }, exceptScoreViewport);
}

/** Every listed control: at least 44×44, wholly inside the window, and the topmost element at its centre. */
export function controlProblems(page: Page, controls: Array<{ name: string; locator: Locator }>): Promise<string[]> {
  return Promise.all(controls.map(async ({ name, locator }) => {
    await expect(locator, name).toBeVisible();
    return locator.evaluate((element, label) => {
      const box = element.getBoundingClientRect();
      const problems: string[] = [];
      if (box.width < 44 || box.height < 44) problems.push(`${label}: ${Math.round(box.width)}×${Math.round(box.height)}`);
      if (box.left < -0.5 || box.top < -0.5 || box.right > window.innerWidth + 0.5 || box.bottom > window.innerHeight + 0.5) {
        problems.push(`${label}: outside the window (${Math.round(box.left)},${Math.round(box.top)})–(${Math.round(box.right)},${Math.round(box.bottom)})`);
      }
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (!top || (top !== element && !element.contains(top))) problems.push(`${label}: covered by ${top?.tagName.toLowerCase()}.${top?.className}`);
      return problems.join("; ");
    }, name);
  })).then((found) => found.filter(Boolean));
}
