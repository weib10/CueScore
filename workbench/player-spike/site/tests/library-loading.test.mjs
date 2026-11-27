import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import test, { after } from "node:test";
import { createHookRuntime, findByText, findElement, jsxRuntime } from "./hookRuntime.mjs";

const librarySourceUrl = new URL("../../portable-src/LibraryApp.tsx", import.meta.url);
const errorBoundarySourceUrl = new URL("../../portable-src/ErrorBoundary.tsx", import.meta.url);

const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-data-boundary-"));
const songParserBundle = join(buildDirectory, "song-parser.mjs");
const homrLayoutBundle = join(buildDirectory, "homr-layout.mjs");
const esbuildBin = fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url));
execFileSync(process.execPath, [
  esbuildBin,
  fileURLToPath(new URL("../../portable-src/songParser.ts", import.meta.url)),
  "--bundle",
  "--format=esm",
  "--platform=node",
  `--outfile=${songParserBundle}`,
]);
execFileSync(process.execPath, [
  esbuildBin,
  fileURLToPath(new URL("../../portable-src/homrLayout.ts", import.meta.url)),
  "--bundle",
  "--format=esm",
  "--platform=node",
  `--outfile=${homrLayoutBundle}`,
]);
const songParserMod = await import(pathToFileURL(songParserBundle).href);
const homrLayoutMod = await import(pathToFileURL(homrLayoutBundle).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

const practiceStatusSourceUrl = new URL("../app/practiceStatus.ts", import.meta.url);

async function compilePracticeStatusModule(context) {
  const source = await readFile(practiceStatusSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "practiceStatus.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, {
    context,
    identifier: practiceStatusSourceUrl.href,
  });
  await mod.link(() => { throw new Error("Unexpected import in practiceStatus.ts"); });
  await mod.evaluate();
  return mod;
}

const reviewedSong = {
  id: "song-1",
  title: "公開測試曲",
  status: "review",
  statusText: "辨識完成，可對照原譜與辨識譜試聽",
  practiceStatus: "todo",
  pageUrls: ["/library/song-1/page-1.png"],
  musicXml: "clarinet3.musicxml",
  measureMap: null,
  totalMusicXml: null,
  detectedParts: [],
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
// The score parse waits for a paint first, which costs a few timer turns.
const settledAfterPaint = async () => { for (let turn = 0; turn < 4; turn += 1) await settled(); };

async function renderLibrary({ handleRequest, origin = "http://192.168.0.10:3000" }) {
  const source = await readFile(librarySourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "LibraryApp.tsx",
  }).outputText;

  const requests = [];
  const confirmations = [];
  const fakeWindow = {
    requestAnimationFrame: (callback) => { setTimeout(callback, 0); return 1; },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => undefined,
    confirm: (question) => { confirmations.push(question); return true; },
    location: { origin },
  };
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    fetch: (url, options) => {
      requests.push({ url, method: options?.method ?? "GET" });
      return handleRequest(url, options);
    },
    window: fakeWindow,
  });

  const { hooks, render } = createHookRuntime();
  const parsedSongs = [];
  const practicePlayerType = function FakePracticePlayer() {};
  const practiceStatusModule = await compilePracticeStatusModule(context);
  const modules = new Map([
    ["react", syntheticModule(context, hooks)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["../site/app/ThemeSwitch", syntheticModule(context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["../site/app/PracticePlayer", syntheticModule(context, {
      PracticePlayer: practicePlayerType,
    })],
    ["../site/app/practiceStatus", practiceStatusModule],
    ["../site/app/TotalScoreReview", syntheticModule(context, {
      TotalScoreReview: function FakeTotalScoreReview() {},
    })],
    ["./ErrorBoundary", syntheticModule(context, {
      ErrorBoundary: function FakeErrorBoundary({ children }) { return children; },
    })],
    ["../site/app/youtubeTypes", syntheticModule(context, {
      emptyYouTubeLibrary: () => ({ playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} }),
      normalizeYouTubeLibrary: (raw) => raw ?? ({ playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} }),
    })],
    ["./songParser", syntheticModule(context, {
      normalizeSongManifest: songParserMod.normalizeSongManifest,
      resolveSongAssetUrl: songParserMod.resolveSongAssetUrl,
      songDataFromMusicXml: (xmlText) => {
        parsedSongs.push(xmlText);
        return { song: { songId: "song-1" } };
      },
    })],
  ]);

  const libraryModule = new vm.SourceTextModule(javascript, {
    context,
    identifier: librarySourceUrl.href,
  });
  await libraryModule.link((specifier) => {
    const dependency = modules.get(specifier);
    if (!dependency) throw new Error(`Unexpected import: ${specifier}`);
    return dependency;
  });
  await libraryModule.evaluate();

  const rerender = () => render(libraryModule.namespace.LibraryApp, {});
  return { confirmations, parsedSongs, practicePlayerType, requests, rerender, tree: rerender() };
}

const jsonResponse = (body, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});
const textResponse = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => ({}) });

test("library help displays the iPad address without using a loopback link", async () => {
  const lanUrl = "http://192.168.0.55:3000/";
  const tailnetUrl = "http://100.101.102.103:3000/";
  for (const [origin, ipadUrl, expected] of [
    ["http://127.0.0.1:3000", null, null],
    ["http://localhost:3000", lanUrl, lanUrl],
    ["http://[::1]:3000", lanUrl, lanUrl],
    [tailnetUrl.slice(0, -1), lanUrl, tailnetUrl],
  ]) {
    const library = await renderLibrary({
      origin,
      handleRequest: async () => jsonResponse({ songs: [], canWrite: true, ipadUrl }),
    });
    await settled();
    const helpButton = findElement(library.rerender(), (node) => node.props?.className === "help-button");
    helpButton.props.onClick();
    const notes = findElement(library.rerender(), (node) => node.props?.className === "help-notes");
    const link = findElement(notes, (node) => node.type === "a");
    assert.equal(link?.props.href ?? null, expected, origin);
  }
});

for (const failure of ["network", "http"]) {
  test(`shutdown ${failure} failure does not claim the service stopped`, async () => {
    const library = await renderLibrary({ handleRequest: async (url) => {
      if (url === "/api/songs") return jsonResponse({ songs: [], canWrite: true });
      if (failure === "network") throw new Error("offline");
      return jsonResponse({ error: "服務仍在執行" }, { ok: false, status: 503 });
    } });
    await settled();
    const button = findElement(library.rerender(), (node) => node.type === "button"
      && ["關閉", "停止練習室服務"].includes(node.props.children));
    assert.ok(button);
    await button.props.onClick();
    await settled();
    const tree = library.rerender();
    assert.ok(findElement(tree, (node) => node.props?.className === "notice error"));
    assert.equal(findByText(tree, "播放器已關閉；下次點應用程式即可重新啟動"), null);
    assert.equal(findElement(tree, (node) => node.props?.className === "busy-overlay"), null);
  });
}

test("shutdown success explains the effect on other devices", async () => {
  const library = await renderLibrary({ handleRequest: async (url) => (
    url === "/api/songs" ? jsonResponse({ songs: [], canWrite: true }) : jsonResponse({ ok: true })
  ) });
  await settled();
  const button = findElement(library.rerender(), (node) => node.type === "button"
    && ["關閉", "停止練習室服務"].includes(node.props.children));
  await button.props.onClick();
  await settled();
  assert.match(library.confirmations[0], /所有裝置/);
  assert.ok(findByText(library.rerender(), "已送出停止服務要求；所有裝置將中斷連線。請在 Windows 通知區右鍵點選 C 圖示「啟動播放器」，或在工作排程器啟動 CueScore Player。"));
});

test("a new iPad pairs once before the private library is shown", async () => {
  let songsRequests = 0;
  const library = await renderLibrary({
    handleRequest: async (url, options) => {
      if (String(url) === "/api/pair") {
        assert.equal(options?.method, "POST");
        assert.deepEqual(JSON.parse(options.body), { code: "123456" });
        return jsonResponse({ ok: true });
      }
      if (String(url) === "/api/songs") {
        songsRequests += 1;
        if (songsRequests === 1) {
          return jsonResponse(
            { error: "請先配對", pairingRequired: true },
            { ok: false, status: 401 },
          );
        }
        return jsonResponse({ songs: [reviewedSong], canWrite: true });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });

  await settled();
  const pairingScreen = library.rerender();
  const input = findElement(pairingScreen, (node) => node.props?.["aria-label"] === "六位數配對碼");
  assert.ok(input, "an unpaired device should see the code field");
  assert.equal(findByText(pairingScreen, reviewedSong.title), null, "songs stay private before pairing");

  input.props.onChange({ target: { value: "123 456" } });
  const readyToPair = library.rerender();
  const form = findElement(readyToPair, (node) => node.type === "form" && node.props?.className === "pairing-panel");
  assert.ok(form, "the pairing form should remain visible while entering the code");
  form.props.onSubmit({ preventDefault() {} });

  await settledAfterPaint();
  const paired = library.rerender();
  assert.ok(findByText(paired, reviewedSong.title), "the library appears after a successful pairing");
  assert.equal(songsRequests, 2, "pairing should refresh the library exactly once");
});

test("a Tailscale-authorized device opens the library without a pairing request", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => {
      assert.equal(String(url), "/api/songs");
      return jsonResponse({ songs: [reviewedSong], canWrite: true, canControlHost: false, pairingCode: null });
    },
  });
  await settled();
  const loaded = library.rerender();
  assert.ok(findByText(loaded, reviewedSong.title));
  assert.ok(findByText(loaded, "＋ 新增樂譜"));
  assert.equal(findElement(loaded, (node) => node.props?.className === "pairing-panel"), null);
  assert.equal(findElement(loaded, (node) => node.props?.className === "pairing-code"), null);
  assert.deepEqual(library.requests, [{ url: "/api/songs", method: "GET" }]);
});

test("the library says it is loading before the song list arrives", async () => {
  let releaseSongs = () => {};
  const pending = new Promise((resolve) => { releaseSongs = resolve; });
  const library = await renderLibrary({
    handleRequest: async () => {
      await pending;
      return jsonResponse({ songs: [reviewedSong], canWrite: true });
    },
  });

  assert.ok(
    findByText(library.tree, "正在載入曲庫…"),
    "an empty screen must announce the wait rather than look like an empty library",
  );
  assert.equal(
    findElement(library.tree, (node) => typeof node.props?.className === "string" && node.props.className === "song-grid"),
    null,
    "the grid must stay hidden until the real list is known",
  );

  releaseSongs();
  await settled();
  const loaded = library.rerender();
  assert.equal(findByText(loaded, "正在載入曲庫…"), null, "the loading notice clears once the list arrives");
  assert.ok(findByText(loaded, reviewedSong.title), "the song should be listed");
});

test("opening a score shows a blocking notice and ignores impatient extra taps", async () => {
  let releaseScore = () => {};
  const scoreReady = new Promise((resolve) => { releaseScore = resolve; });
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url).startsWith("/api/songs")) {
        return jsonResponse({ songs: [reviewedSong], canWrite: true });
      }
      await scoreReady;
      return textResponse("<score-partwise/>");
    },
  });
  await settled();
  const loaded = library.rerender();

  const open = findElement(loaded, (node) => (
    node.type === "button" && node.props.children === "開啟練習" && "aria-busy" in node.props
  ));
  assert.ok(open && !open.props.disabled, "a recognised score should be openable");
  open.props.onClick();
  await settled();
  const opening = library.rerender();

  assert.ok(findByText(opening, "正在開啟樂譜，請稍候…"), "the wait must be stated on screen");
  assert.ok(
    findElement(opening, (node) => node.props?.className === "busy-overlay"),
    "a shield must cover the screen so stray taps cannot reach the buttons",
  );
  const busyButton = findElement(opening, (node) => (
    node.type === "button" && node.props.children === "正在開啟…"
  ));
  assert.ok(busyButton, "the button itself should report the work");
  assert.equal(busyButton.props.disabled, true);

  // Every other action on the screen is locked while the score is read.
  const deleteButton = findElement(opening, (node) => (
    node.type === "button" && node.props.children === "刪除曲目"
  ));
  assert.equal(deleteButton?.props.disabled, true, "deleting mid-open must not be possible");

  busyButton.props.onClick();
  await settled();
  const scoreFetches = library.requests.filter((request) => String(request.url).includes("clarinet3.musicxml"));
  assert.equal(scoreFetches.length, 1, "a second tap must not fetch the score twice");

  releaseScore();
  await settledAfterPaint();
  library.rerender();
  assert.equal(library.parsedSongs.length, 1, "the score is parsed once and the player opens");
  assert.equal(
    findElement(library.rerender(), (node) => node.props?.className === "busy-overlay"),
    null,
    "the shield lifts as soon as the score is open",
  );
});

test("a failed practice status update explains itself instead of leaving the screen busy", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      throw new Error("network down");
    },
  });
  await settled();
  const loaded = library.rerender();

  assert.equal(
    findElement(loaded, (node) => node.type === "button" && node.props.children === "在 PC 開啟 MuseScore"),
    null,
    "MuseScore launch button must be removed",
  );
  assert.equal(
    findElement(loaded, (node) => node.type === "button" && node.props.children === "媽媽確認正確"),
    null,
    "legacy confirmation button must be removed",
  );

  const practiceGroup = findElement(loaded, (node) => (
    node.props?.role === "group" && node.props["aria-label"] === `${reviewedSong.title} 練習狀態`
  ));
  const practicingButton = findElement(practiceGroup, (node) => (
    node.type === "button" && node.props.children === "練習中"
  ));
  assert.ok(practicingButton, "a score offers practice status buttons");
  practicingButton.props.onClick();
  await settled();
  const failed = library.rerender();

  assert.equal(
    findElement(failed, (node) => node.props?.className === "busy-overlay"),
    null,
    "a failure must release the screen",
  );
  const message = findElement(failed, (node) => (
    node.props?.className === "notice error"
    && String(node.props.children).includes("單簧管練習室")
  ));
  assert.ok(message, "the failure should say what to check on the PC");
});

test("library orders practicing first, dims archived, and filters by practice status", async () => {
  const songs = [
    { ...reviewedSong, id: "archived-1", title: "不練曲", practiceStatus: "archived" },
    { ...reviewedSong, id: "todo-1", title: "待練曲", practiceStatus: undefined },
    { ...reviewedSong, id: "practicing-1", title: "練習曲", practiceStatus: "practicing" },
  ];
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs, canWrite: true });
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  const loaded = library.rerender();

  const cardTitles = (tree) => {
    const titles = [];
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.type === "article" && String(node.props?.className ?? "").includes("song-card")) {
        const heading = findElement(node, (child) => child.type === "h3");
        if (heading) titles.push({ title: heading.props.children, className: node.props.className });
      }
      walk(node.props?.children);
    };
    walk(tree);
    return titles;
  };

  assert.deepEqual(
    cardTitles(loaded).map((item) => item.title),
    ["練習曲", "待練曲", "不練曲"],
    "practicing songs appear first and archived songs last",
  );
  assert.match(cardTitles(loaded)[2].className, /\bis-archived\b/);

  const filterBar = findElement(loaded, (node) => node.props?.className === "practice-filter-bar");
  const practicingFilter = findElement(filterBar, (node) => (
    node.type === "button" && findByText(node, "練習中")
  ));
  practicingFilter.props.onClick();
  const filtered = library.rerender();
  assert.deepEqual(cardTitles(filtered).map((item) => item.title), ["練習曲"]);
});

test("a practice status save started in the player blocks overlapping card saves after going back", async () => {
  let releaseSave;
  let savedStatus = "todo";
  const library = await renderLibrary({
    handleRequest: async (url, options) => {
      if (String(url) === "/api/songs") {
        return jsonResponse({ songs: [{ ...reviewedSong, practiceStatus: savedStatus }], canWrite: true });
      }
      if (String(url).endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
      if (String(url) === "/api/songs/song-1/practice") {
        const body = JSON.parse(options.body);
        await new Promise((resolve) => { releaseSave = resolve; });
        savedStatus = body.practiceStatus;
        return jsonResponse({ ...reviewedSong, practiceStatus: savedStatus });
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  const openButton = findElement(library.rerender(), (node) => (
    node.type === "button" && node.props.children === "開啟練習"
  ));
  openButton.props.onClick();
  await settledAfterPaint();

  const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(playerNode, "opens PracticePlayer");
  const savePromise = playerNode.props.onPracticeStatusChange("practicing");
  playerNode.props.onBack();

  const backInLibrary = library.rerender();
  const practiceGroup = findElement(backInLibrary, (node) => (
    node.props?.role === "group" && node.props["aria-label"] === `${reviewedSong.title} 練習狀態`
  ));
  const archivedButton = findElement(practiceGroup, (node) => (
    node.type === "button" && node.props.children === "不練了"
  ));
  assert.equal(archivedButton.props.disabled, true, "card buttons stay locked until the player save completes");
  archivedButton.props.onClick();
  await settled();

  const practiceRequests = library.requests.filter((request) => String(request.url) === "/api/songs/song-1/practice");
  assert.equal(practiceRequests.length, 1, "cannot start a second overlapping save while the first is in flight");

  releaseSave();
  await savePromise;
  await settled();
  const afterSave = library.rerender();
  assert.equal(findElement(afterSave, (node) => node.props?.className === "busy-overlay"), null);
});

test("normalizeSongManifest safely normalizes missing pageUrls, pdf fallback, nullable fields, and malformed detectedParts", () => {
  const normalized = songParserMod.normalizeSongManifest({
    id: "song 1#draft",
    pdf: "legacy part.pdf",
    pageUrls: null,
    status: "unexpected-status",
    statusText: null,
    practiceStatus: "invalid",
    bpm: -5,
    totalPdf: null,
    musicXml: "clarinet3.musicxml",
    totalMusicXml: "",
    measureMap: null,
    clarinetPartId: null,
    detectedParts: [
      null,
      { name: "Missing Id" },
      { id: "P1", name: "Clarinet 3 in Bb", abbreviation: null, instrumentName: null, midiProgram: null, midiChannel: null },
      { id: "P2", name: "Trumpet", midiProgram: 57, midiChannel: 2 },
    ],
  });

  assert.equal(normalized.id, "song 1#draft");
  assert.equal(normalized.title, "song 1#draft");
  assert.equal(normalized.partPdf, "legacy part.pdf");
  assert.deepEqual(normalized.pageUrls, []);
  assert.equal(normalized.status, "review");
  assert.equal(normalized.statusText, "");
  assert.equal(normalized.practiceStatus, "todo");
  assert.equal(normalized.bpm, 76);
  assert.equal(normalized.totalPdf, null);
  assert.equal(normalized.totalMusicXml, null);
  assert.equal(normalized.measureMap, null);
  assert.equal(normalized.clarinetPartId, null);
  assert.equal(normalized.detectedParts.length, 2);
  assert.deepEqual(normalized.detectedParts[0], {
    id: "P1",
    name: "Clarinet 3 in Bb",
    abbreviation: null,
    instrumentName: null,
    midiProgram: null,
    midiChannel: null,
    instrumentFamily: "woodwind",
  });
  assert.equal(normalized.detectedParts[1].instrumentFamily, "brass");

  const emptyNormalized = songParserMod.normalizeSongManifest(null);
  assert.equal(emptyNormalized.status, "error");
  assert.deepEqual(emptyNormalized.pageUrls, []);
  assert.deepEqual(emptyNormalized.detectedParts, []);
  assert.equal(emptyNormalized.partPdf, "");
});

test("resolveSongAssetUrl encodes id/filenames and avoids double-prefixing rooted or external URLs", () => {
  assert.equal(
    songParserMod.resolveSongAssetUrl("song #1", "pages/page 1.png"),
    "/library/song%20%231/pages/page%201.png",
  );
  assert.equal(
    songParserMod.resolveSongAssetUrl("song-1", "/library/song-1/page-1.png"),
    "/library/song-1/page-1.png",
  );
  assert.equal(
    songParserMod.resolveSongAssetUrl("song-1", "https://cdn.example.com/page-1.png"),
    "https://cdn.example.com/page-1.png",
  );
  assert.equal(songParserMod.resolveSongAssetUrl("song-1", ""), "");
});

test("songDataFromMusicXml handles missing pageUrls, pdf fallback, and leading-slash pageUrls without throwing", () => {
  const createElement = (localName, { attrs = {}, children = [] } = {}) => ({
    localName,
    textContent: "",
    children,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    hasAttribute: (name) => name in attrs,
    getElementsByTagName: () => [],
  });
  const fakeMeasure = createElement("measure", { attrs: { number: "1" } });
  const fakePart = createElement("part", { attrs: { id: "P1" }, children: [fakeMeasure] });
  const fakeRoot = createElement("score-partwise", { children: [fakePart] });
  const previousDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = class FakeDOMParser {
    parseFromString() {
      return {
        documentElement: fakeRoot,
        getElementsByTagName: () => [],
      };
    }
  };

  try {
    const missingPagesData = songParserMod.songDataFromMusicXml("<score-partwise/>", {
      id: "song #1",
      title: "測試曲",
      status: "review",
      statusText: "ok",
      createdAt: "2026-11-25T00:00:00Z",
      bpm: 80,
      pdf: "my part.pdf",
      pageUrls: undefined,
    });
    assert.deepEqual(missingPagesData.song.pageUrls, []);
    assert.equal(missingPagesData.song.pdfUrl, "/library/song%20%231/my%20part.pdf");
    assert.equal(missingPagesData.song.scoreTempoAvailable, true);

    const legacyManifest = songParserMod.normalizeSongManifest({ id: "legacy", pdf: "part.pdf", bpm: 76 });
    const withoutTempo = songParserMod.songDataFromMusicXml("<score-partwise/>", legacyManifest);
    assert.equal(withoutTempo.song.bpm, 76, "preserves the score player's legacy fallback");
    assert.equal(withoutTempo.song.scoreTempoAvailable, false, "the service default is not a declared tempo");
    const declaredTempo = songParserMod.songDataFromMusicXml("<score-partwise/>", { ...legacyManifest, bpmIsFallback: false });
    assert.equal(declaredTempo.song.scoreTempoAvailable, true, "an explicitly declared 76 BPM remains available");

    const rootedPagesData = songParserMod.songDataFromMusicXml("<score-partwise/>", {
      id: "song-1",
      title: "測試曲",
      status: "review",
      statusText: "ok",
      createdAt: "2026-11-25T00:00:00Z",
      bpm: 80,
      partPdf: "clarinet3-original.pdf",
      pageUrls: ["/library/song-1/page-1.png", "pages/page-2.png"],
    });
    assert.deepEqual(rootedPagesData.song.pageUrls, [
      "/library/song-1/page-1.png",
      "/library/song-1/pages/page-2.png",
    ]);
  } finally {
    globalThis.DOMParser = previousDOMParser;
  }
});

test("homrMusicRects and homrWeightedRects safely ignore maps with missing or non-array pages", () => {
  const measures = [
    { pageIndex: 0, sequenceIndex: 0, rect: { x: .1, y: .176, width: .8, height: .078 } },
  ];
  const headers = [{ sequenceIndex: 0, keyFifths: 0, hasTimeSignature: false }];
  for (const badPages of [undefined, null, {}, "bad"]) {
    const map = {
      schemaVersion: 1,
      source: "homr-staff-boxes",
      pages: badPages,
      measures,
    };
    assert.deepEqual(homrLayoutMod.homrMusicRects(map, headers), measures);
    assert.deepEqual(homrLayoutMod.homrWeightedRects(map, measures, []), measures);
  }
});

test("ErrorBoundary renders children normally and shows Chinese error card with reload/reset actions on crash", async () => {
  const source = await readFile(errorBoundarySourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "ErrorBoundary.tsx",
  }).outputText;

  let reloadCount = 0;
  const context = vm.createContext({
    console: { error: () => {} },
    window: { location: { reload: () => { reloadCount += 1; } } },
  });
  class FakeComponent {
    constructor(props) {
      this.props = props;
      this.state = {};
    }
    setState(patch) {
      this.state = { ...this.state, ...(typeof patch === "function" ? patch(this.state) : patch) };
    }
  }
  const modules = new Map([
    ["react", syntheticModule(context, { Component: FakeComponent })],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
  ]);
  const mod = new vm.SourceTextModule(javascript, { context, identifier: errorBoundarySourceUrl.href });
  await mod.link((specifier) => modules.get(specifier));
  await mod.evaluate();

  const { ErrorBoundary } = mod.namespace;
  let resetCalls = 0;
  const boundary = new ErrorBoundary({
    children: { type: "div", props: { children: "OK" } },
    onReset: () => { resetCalls += 1; },
  });
  assert.equal(boundary.render().props.children, "OK");

  boundary.state = ErrorBoundary.getDerivedStateFromError(new Error("pageUrls is undefined"));
  const errorTree = boundary.render();
  assert.equal(errorTree.props.role, "alert");
  assert.ok(findByText(errorTree, "畫面發生錯誤"));
  assert.ok(findByText(errorTree, "pageUrls is undefined"));

  const reloadBtn = findElement(errorTree, (node) => node.type === "button" && node.props.children === "重新整理");
  const resetBtn = findElement(errorTree, (node) => node.type === "button" && node.props.children === "返回曲庫");
  assert.ok(reloadBtn && resetBtn);
  reloadBtn.props.onClick();
  assert.equal(reloadCount, 1);
  resetBtn.props.onClick();
  assert.equal(resetCalls, 1);
  assert.equal(boundary.state.error, null);
});
