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
import { createHookRuntime, findByText, findElement, findElements, jsxRuntime } from "./hookRuntime.mjs";
import { linkLibraryParts } from "./libraryParts.mjs";

const librarySourceUrl = new URL("../../portable-src/LibraryApp.tsx", import.meta.url);
const apiClientSourceUrl = new URL("../app/apiClient.ts", import.meta.url);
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

// The real apiClient, loaded into the same vm context as LibraryApp so the
// fake `fetch` in that context sees every request exactly as the browser would.
async function compileApiClientModule(context) {
  const source = await readFile(apiClientSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "apiClient.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, {
    context,
    identifier: apiClientSourceUrl.href,
  });
  await mod.link(() => { throw new Error("Unexpected import in apiClient.ts"); });
  await mod.evaluate();
  return mod;
}

const reviewedSong = {
  id: "song-1",
  title: "公開測試曲",
  status: "review",
  statusText: "辨識完成",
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

/** The button that opens a song: the title button of a song row (the first one in the tree, or in the row given). */
const openSongButton = (tree) => findElement(tree, (node) => node.type === "button" && String(node.props?.className ?? "").includes("song-row-open"));
/** A row's title text (its title button holds it in one span). */
const rowTitle = (row) => openSongButton(row)?.props.children.props.children;
const rowChip = (row) => findElement(row, (node) => node.type === "span" && String(node.props?.className ?? "").startsWith("song-status"));
const sheetNodeIn = (tree) => findElement(tree, (node) => node.props?.className === "song-sheet");
/** Press a row's ⋯ button (found by its label, which names the song) and return the sheet that opens. */
function openSheetByTitle(library, title) {
  const trigger = findElement(library.rerender(), (node) => node.type === "button" && node.props?.["aria-label"] === `${title} 的操作`);
  assert.ok(trigger, `the row of 「${title}」 has a ⋯ button`);
  trigger.props.onClick();
  const sheet = sheetNodeIn(library.rerender());
  assert.ok(sheet, "the sheet opens");
  return sheet;
}
const openSheet = (library, song = reviewedSong) => openSheetByTitle(library, song.title);
const sheetButton = (sheet, label) => findElement(sheet, (node) => node.type === "button" && node.props.children === label);

async function renderLibrary({ handleRequest, origin = "http://192.168.0.10:3000", hash = "", search = "", storage = undefined }) {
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
  const requestDetails = [];
  const confirmations = [];
  const scrollCalls = [];
  const listeners = new Map();
  const fakeWindow = {
    scrollY: 0,
    scrollTo: (options) => { scrollCalls.push(options); },
    requestAnimationFrame: (callback) => { setTimeout(callback, 0); return 1; },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => undefined,
    confirm: (question) => { confirmations.push(question); return true; },
    location: { origin, pathname: "/", search, hash },
    localStorage: storage,
    history: {
      pushState: (_state, _title, url) => {
        fakeWindow.location.hash = typeof url === "string" && url.includes("#") ? url.slice(url.indexOf("#")) : "";
      },
      replaceState: (_state, _title, url) => {
        fakeWindow.location.hash = typeof url === "string" && url.includes("#") ? url.slice(url.indexOf("#")) : "";
      },
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };
  const fakeDocument = { title: "CueScore", getElementById: () => null };
  const context = vm.createContext({
    AbortController,
    console,
    document: fakeDocument,
    URLSearchParams,
    FormData: class FakeFormData {
      // A test's stand-in form element may carry its fields as `syntheticFields`.
      constructor(form) { this.fields = form?.syntheticFields ? [...form.syntheticFields] : []; }
      append(name, value) { this.fields.push([name, value]); }
      set(name, value) { this.fields = this.fields.filter(([field]) => field !== name); this.fields.push([name, value]); }
      get(name) { return this.fields.find(([field]) => field === name)?.[1] ?? null; }
    },
    setTimeout,
    clearTimeout,
    fetch: (url, options) => {
      requests.push({ url, method: options?.method ?? "GET" });
      requestDetails.push({ url: String(url), method: options?.method ?? "GET", cache: options?.cache, signal: options?.signal });
      return handleRequest(url, options);
    },
    window: fakeWindow,
  });

  const { hooks, render } = createHookRuntime();
  const parsedSongs = [];
  const parsedCalls = [];
  const practicePlayerType = function FakePracticePlayer() {};
  const practiceStatusModule = await compilePracticeStatusModule(context);
  const apiClientModule = await compileApiClientModule(context);
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(context, hooks)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime(inlineParts))],
    ["../site/app/ThemeSwitch", syntheticModule(context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["../site/app/useLayoutMode", syntheticModule(context, { useLayoutMode: () => "desktop" })],
    ["../site/app/PracticePlayer", syntheticModule(context, {
      PracticePlayer: practicePlayerType,
    })],
    ["../site/app/practiceStatus", practiceStatusModule],
    ["../site/app/apiClient", apiClientModule],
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
      songDataFromMusicXml: (xmlText, manifest, options) => {
        parsedSongs.push(xmlText);
        parsedCalls.push({ xmlText, manifest, options });
        return {
          song: {
            songId: manifest?.id ?? "song-1",
            title: manifest?.title ?? "公開測試曲",
            instrument: manifest?.instrument,
            musicXml: xmlText,
            practiceStatus: manifest?.practiceStatus ?? "todo",
          },
          backgroundXmlText: options?.backgroundXmlText ?? null,
          measureMap: options?.measureMap ?? null,
        };
      },
    })],
  ]);
  await linkLibraryParts(context, modules, inlineParts);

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
  const dispatchHashChange = (nextHash) => {
    fakeWindow.location.hash = nextHash;
    for (const fn of listeners.get("hashchange") ?? []) fn();
  };
  return {
    confirmations,
    context,
    dispatchHashChange,
    document: fakeDocument,
    exports: libraryModule.namespace,
    fakeWindow,
    parsedCalls,
    parsedSongs,
    practicePlayerType,
    requestDetails,
    requests,
    rerender,
    scrollCalls,
    tree: rerender(),
  };
}

const jsonResponse = (body, { ok = true, status = 200, etag = null } = {}) => ({
  ok,
  status,
  headers: etag ? { get: (name) => (String(name).toLowerCase() === "etag" ? etag : null) } : undefined,
  json: async () => body,
  text: async () => JSON.stringify(body),
});
const textResponse = (body, { ok = true, status = 200, etag = null, onTextRead = null } = {}) => ({
  ok,
  status,
  headers: etag ? { get: (name) => (String(name).toLowerCase() === "etag" ? etag : null) } : undefined,
  text: async () => {
    onTextRead?.();
    return body;
  },
  json: async () => ({}),
});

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
    findElement(library.rerender(), (node) => node.props?.["aria-label"] === "更多").props.onClick();
    const helpButton = findElement(library.rerender(), (node) => node.props?.children === "？ 使用說明");
    helpButton.props.onClick();
    const notes = findElement(library.rerender(), (node) => node.props?.className === "help-steps");
    const link = findElement(notes, (node) => node.type === "a");
    assert.equal(link?.props.href ?? null, expected, origin);
  }
});

test("the library offers no button that stops the service", async () => {
  const library = await renderLibrary({ handleRequest: async () => jsonResponse({ songs: [], canWrite: true }) });
  await settled();
  const tree = library.rerender();
  assert.equal(findByText(tree, "停止 CueScore 服務"), null);
  assert.equal(findElement(tree, (node) => node.type === "button" && /停止|關閉\s*(?:CueScore|練習室|服務)/.test(String(node.props.children))), null);
});

test("a practice status save the browser cannot send names the PC, whatever the browser's wording", async () => {
  // Chrome rejects fetch with TypeError("Failed to fetch"), iPad Safari with TypeError("Load failed").
  for (const wording of ["Load failed", "Failed to fetch"]) {
    let library;
    library = await renderLibrary({
      handleRequest: async (url) => {
        if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
        if (String(url).endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
        if (String(url) === "/api/songs/song-1/practice") {
          // The TypeError of the page's own realm, as fetch would throw it.
          const PageTypeError = vm.runInContext("TypeError", library.context);
          throw new PageTypeError(wording);
        }
        return jsonResponse({ ok: true });
      },
    });
    await settled();
    openSongButton(library.rerender()).props.onClick();
    await settledAfterPaint();
    const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
    assert.ok(playerNode, "opens PracticePlayer");
    await assert.rejects(
      playerNode.props.onPracticeStatusChange("archived"),
      (error) => error.message === "無法更新練習狀態；請確認 PC 的「CueScore」還開著",
      wording,
    );
  }
});

/** fetch's own rejection when nothing answers: the TypeError of the page's realm, with the browser's English. */
const unreachable = (library) => new (vm.runInContext("TypeError", library.context))("Failed to fetch");
const retryIn = (node) => findElement(node, (child) => child.type === "button" && child.props.children === "重試");

test("a song that cannot be fetched says the PC is out of reach, and 重試 opens it once it is back", async () => {
  let down = true;
  let library;
  library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      if (down) throw unreachable(library);
      return textResponse("<score-partwise/>");
    },
  });
  await settled();
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  const said = alertWith(library.rerender(), "目前連不上 PC，無法開啟「公開測試曲」；請確認 PC 的「CueScore」還開著");
  assert.ok(said);
  down = false;
  retryIn(said).props.onClick({ detail: 0 });
  await settledAfterPaint();
  const tree = library.rerender();
  assert.ok(findElement(tree, (node) => node.type === library.practicePlayerType), "the song opens");
});

test("a song that breaks off halfway through is a lost connection too", async () => {
  let library;
  library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs: [reviewedSong], canWrite: true })
      : { ...textResponse(""), text: async () => { throw unreachable(library); } }),
  });
  await settled();
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  assert.ok(retryIn(alertWith(library.rerender(), "目前連不上 PC，無法開啟「公開測試曲」；請確認 PC 的「CueScore」還開著")));
});

const importForm = (library) => findElement(library.rerender(), (node) => node.type === "form" && node.props.className === "import-modal");
const openImport = (library) => findElement(library.rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();

test("an import submitted twice at once is sent once", async () => {
  const answers = [];
  const library = await renderLibrary({
    handleRequest: (url) => (String(url) === "/api/import"
      ? new Promise((resolve) => { answers.push(resolve); })
      : Promise.resolve(jsonResponse({ songs: [reviewedSong], canWrite: true }))),
  });
  await settled();
  openImport(library);
  const form = importForm(library);
  form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  form.props.onSubmit({ preventDefault() {}, currentTarget: {} }); // the same render: nothing is drawn disabled yet
  await settled();
  assert.equal(answers.length, 1);
  answers[0](jsonResponse({ error: "這不是 PDF" }, { ok: false, status: 400 }));
  await settled();
  importForm(library).props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await settled();
  assert.equal(answers.length, 2, "once it is answered it can be sent again");
});

test("an import whose answer breaks off is a lost connection, and 重試 finds the song that had arrived", async () => {
  let library;
  let sent = 0;
  library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) !== "/api/import") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      sent += 1;
      return sent === 1
        ? { ...jsonResponse({}), text: async () => { throw unreachable(library); } }
        : jsonResponse({ existing: true });
    },
  });
  await settled();
  openImport(library);
  importForm(library).props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await settled();
  const said = alertWith(importForm(library), "目前連不上 PC，無法匯入樂譜；請確認 PC 的「CueScore」還開著");
  assert.ok(retryIn(said), "not taken for a success");
  importForm(library).props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await settled();
  assert.ok(findByText(toastNode(library.rerender()), "這份譜已經在曲庫裡"));
});

test("what the PC answers is not called a lost connection", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      if (String(url) === "/api/import") return jsonResponse({ error: "這不是 PDF" }, { ok: false, status: 400 });
      return textResponse("", { ok: false, status: 404 });
    },
  });
  await settled();
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  const opening = alertWith(library.rerender(), "無法讀取辨識結果");
  assert.ok(opening);
  assert.equal(retryIn(opening), null);

  findElement(library.rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
  const form = () => findElement(library.rerender(), (node) => node.type === "form" && node.props.className === "import-modal");
  form().props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await settled();
  const importing = alertWith(form(), "這不是 PDF");
  assert.ok(importing);
  assert.equal(retryIn(importing), null);
});

test("every other request that cannot reach the PC says so in Chinese", async () => {
  let down = false;
  let library;
  library = await renderLibrary({
    handleRequest: async (url) => {
      if (down) throw unreachable(library);
      return String(url) === "/api/songs"
        ? jsonResponse({ songs: [reviewedSong], canWrite: true })
        : textResponse("<score-partwise/>");
    },
  });
  await settled();
  const sheet = openSheetByTitle(library, reviewedSong.title);
  const picker = findElement(sheet, (node) => node.type === "input" && node.props.type === "file");
  down = true;
  picker.props.onChange({ currentTarget: { files: [{ name: "band.musicxml" }], value: "" }, target: { files: [{ name: "band.musicxml" }], value: "" } });
  await settled();
  assert.ok(alertWith(library.rerender(), "無法匯入總譜；請確認 PC 的「CueScore」還開著"));

  down = false;
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  const player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  down = true;
  await assert.rejects(
    player.props.onYouTubeAction("source", { url: "https://youtu.be/synthVideo1" }),
    (error) => error.message === "無法儲存 YouTube 設定；請確認 PC 的「CueScore」還開著",
  );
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

test("a link to a song still opens it when the device has to be paired first", async () => {
  let paired = false;
  const library = await renderLibrary({
    hash: "#song=song-1",
    handleRequest: async (url) => {
      if (String(url) === "/api/pair") { paired = true; return jsonResponse({ ok: true }); }
      if (String(url) !== "/api/songs") return textResponse("<score-partwise/>");
      // The list takes a moment, so the page is drawn once between pairing and the songs.
      if (paired) { library.rerender(); return jsonResponse({ songs: [reviewedSong], canWrite: true }); }
      return jsonResponse({ error: "需要配對", pairingRequired: true }, { ok: false, status: 401 });
    },
  });
  await settled();
  const panel = () => findElement(library.rerender(), (node) => node.props?.className === "pairing-panel");
  findElement(panel(), (node) => node.props?.name === "pairingCode").props.onChange({ target: { value: "123456" } });
  panel().props.onSubmit({ preventDefault() {} });
  await settled();
  library.rerender();
  await settledAfterPaint();
  assert.equal(library.parsedSongs.length, 1);
});

test("a list the PC cannot read right after pairing is explained", async () => {
  let paired = false;
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/pair") { paired = true; return jsonResponse({ ok: true }); }
      return paired ? jsonResponse({ error: "設定檔暫時讀不到" }, { ok: false, status: 503 })
        : jsonResponse({ error: "需要配對", pairingRequired: true }, { ok: false, status: 401 });
    },
  });
  await settled();
  const panel = () => findElement(library.rerender(), (node) => node.props?.className === "pairing-panel");
  findElement(panel(), (node) => node.props?.name === "pairingCode").props.onChange({ target: { value: "123456" } });
  panel().props.onSubmit({ preventDefault() {} });
  await settled();
  assert.ok(alertWith(library.rerender(), "設定檔暫時讀不到"));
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

test("opening a score shows an immediate cancellable banner and allows switching to another card", async () => {
  const secondSong = { ...reviewedSong, id: "song-2", title: "第二首測試曲" };
  let releaseFirst = () => {};
  const firstReady = new Promise((resolve) => { releaseFirst = resolve; });
  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target.startsWith("/api/songs")) {
        return jsonResponse({ songs: [reviewedSong, secondSong], canWrite: true });
      }
      if (target.includes("/song-1/")) {
        await firstReady;
        return textResponse("<score-partwise>first</score-partwise>");
      }
      return textResponse("<score-partwise>second</score-partwise>");
    },
  });
  await settled();
  const loaded = library.rerender();

  const openButtons = findElements(loaded, (node) => node.type === "button" && String(node.props?.className ?? "").includes("song-row-open"));
  assert.equal(openButtons.length, 2);
  openButtons[0].props.onClick();
  await settled();
  const opening = library.rerender();

  assert.ok(findByText(opening, "正在開啟樂譜，請稍候…"), "the wait must be stated immediately");
  assert.equal(
    findElement(opening, (node) => node.props?.className === "busy-overlay"),
    null,
    "opening a song must not mount a blocking full-screen overlay",
  );
  const cancelBtn = findElement(opening, (node) => node.type === "button" && node.props?.children === "取消");
  assert.ok(cancelBtn, "the opening banner must offer a cancel button");

  const openingButtons = findElements(opening, (node) => node.type === "button" && String(node.props?.className ?? "").includes("song-row-open"));
  assert.equal(openingButtons[0].props["aria-busy"], true, "the opening card reports work");
  assert.equal(openingButtons[1].props.disabled, false, "other cards stay clickable so the user can switch");
  assert.ok(findByText(rowChip(opening), "開啟中…"), "and the row's chip says so");

  // Double-tapping the same card does not issue a duplicate request.
  openingButtons[0].props.onClick();
  await settled();
  assert.equal(
    library.requests.filter((request) => String(request.url).includes("/song-1/clarinet3.musicxml")).length,
    1,
    "a second tap on the same card must not fetch the score twice",
  );

  // Clicking the second card cancels the first open and enters the second song.
  openingButtons[1].props.onClick();
  await settledAfterPaint();
  let player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "second song opens cleanly without waiting for the first");
  assert.equal(player.props.data.song.songId, "song-2");

  // Resolving the cancelled first request must not overwrite the second song.
  releaseFirst();
  await settledAfterPaint();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(player.props.data.song.songId, "song-2");
  assert.equal(library.parsedSongs.length, 1);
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

  const practiceGroup = findElement(openSheet(library), (node) => (
    node.props?.role === "group" && node.props["aria-label"] === `${reviewedSong.title} 練習狀態`
  ));
  const practicingButton = findElement(practiceGroup, (node) => (
    node.type === "button" && node.props.children === "練習中"
  ));
  assert.ok(practicingButton, "a score offers practice status buttons in its ⋯ sheet");
  practicingButton.props.onClick();
  await settled();
  const failed = library.rerender();

  assert.equal(
    findElement(failed, (node) => node.props?.className === "busy-overlay"),
    null,
    "a failure must release the screen",
  );
  assert.ok(
    alertWith(failed, "無法更新練習狀態；請確認 PC 的「CueScore」還開著"),
    "the failure should say what to check on the PC",
  );
});

/** All the text under a node, as a screen reader would read it (an svg or an empty element adds none). */
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.props?.children);
};
/** The groups the list shows under 全部, in order: the group's key, its heading text and the titles of its rows. */
const sectionsIn = (tree) => findElements(tree, (node) => node.type === "section" && node.props?.className === "song-section").map((section) => ({
  key: section.props["data-section"],
  heading: textOf(findElement(section, (node) => node.type === "h2")),
  titles: findElements(section, (node) => node.type === "article").map(rowTitle),
}));
const archivedToggle = (tree) => findElement(tree, (node) => node.type === "button" && node.props?.className === "song-section-toggle");
const rowIn = (tree, title) => findElement(tree, (node) => node.type === "article" && rowTitle(node) === title);

test("library groups songs by practice status under 全部, folds 不練了, dims it once open, and filters by practice status", async () => {
  const songs = [
    { ...reviewedSong, id: "archived-1", title: "不練曲", practiceStatus: "archived" },
    { ...reviewedSong, id: "todo-1", title: "待練曲", practiceStatus: undefined },
    { ...reviewedSong, id: "practicing-1", title: "練習曲", practiceStatus: "practicing" },
    { ...reviewedSong, id: "busy-1", title: "辨識中曲", status: "recognizing", statusText: "正在辨識", practiceStatus: undefined, musicXml: null },
  ];
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs, canWrite: true });
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  const loaded = library.rerender();

  assert.deepEqual(
    sectionsIn(loaded),
    [
      { key: "busy", heading: "處理中 1", titles: ["辨識中曲"] },
      { key: "practicing", heading: "練習中 1", titles: ["練習曲"] },
      { key: "todo", heading: "待練 1", titles: ["待練曲"] },
      { key: "archived", heading: "不練了 1", titles: [] },
    ],
    "processing songs first, then practicing, to-practice and archived, with their counts; 不練了 is folded",
  );
  const toggle = archivedToggle(loaded);
  assert.equal(toggle.props["aria-expanded"], false);
  assert.equal(findElement(loaded, (node) => node.props?.id === "song-section-archived"), null, "a folded group renders no grid");
  assert.equal(findElements(loaded, (node) => node.type === "h2" && node.props?.className === "song-section-title").length, 4, "each heading is a real h2");
  assert.equal(findElements(loaded, (node) => node.type === "h3").length, 3, "the row titles are h3");

  assert.equal(rowChip(rowIn(loaded, "練習曲")), null, "a row in its own group has no chip");
  assert.equal(rowChip(rowIn(loaded, "待練曲")), null);
  assert.equal(rowChip(rowIn(loaded, "辨識中曲")).props.children, "處理中", "a song being processed always says so");

  toggle.props.onClick();
  const opened = library.rerender();
  assert.equal(archivedToggle(opened).props["aria-expanded"], true);
  assert.equal(archivedToggle(opened).props["aria-controls"], "song-section-archived");
  assert.deepEqual(sectionsIn(opened).find((section) => section.key === "archived").titles, ["不練曲"]);
  assert.match(rowIn(opened, "不練曲").props.className, /\bis-archived\b/);
  assert.equal(rowChip(rowIn(opened, "不練曲")), null);
  archivedToggle(opened).props.onClick();
  assert.deepEqual(sectionsIn(library.rerender()).find((section) => section.key === "archived").titles, [], "the button folds it again");

  const pill = (label) => findElement(
    findElement(library.rerender(), (node) => node.props?.className === "practice-filter-bar"),
    (node) => node.type === "button" && findByText(node, label),
  );
  const flatTitles = (tree) => findElements(tree, (node) => node.type === "article").map(rowTitle);
  pill("練習中").props.onClick();
  const filtered = library.rerender();
  assert.deepEqual(flatTitles(filtered), ["練習曲"]);
  assert.deepEqual(sectionsIn(filtered), [], "under a pill the list is one flat grid");
  assert.equal(findElement(filtered, (node) => node.type === "h2" && node.props?.className === "song-section-title"), null, "with no headings");
  assert.equal(archivedToggle(filtered), null);
  assert.equal(rowChip(rowIn(filtered, "練習曲")), null, "a row matching the pill has no chip");

  pill("不練了").props.onClick();
  const archivedOnly = library.rerender();
  assert.deepEqual(flatTitles(archivedOnly), ["不練曲"], "the 不練了 pill lists them without folding");
  assert.equal(rowChip(rowIn(archivedOnly, "不練曲")), null);
});

test("the 不練了 group opens by itself while a search is typed and when nothing else is listed", async () => {
  const songs = [
    { ...reviewedSong, id: "archived-1", title: "不練曲", practiceStatus: "archived" },
    { ...reviewedSong, id: "todo-1", title: "待練曲", practiceStatus: "todo" },
  ];
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse({ songs, canWrite: true }) : jsonResponse({ ok: true })),
  });
  await settled();
  const archivedTitles = (tree) => sectionsIn(tree).find((section) => section.key === "archived")?.titles;
  assert.deepEqual(archivedTitles(library.rerender()), [], "folded at first");

  const search = () => findElement(library.rerender(), (node) => node.type === "input" && node.props.type === "search");
  search().props.onChange({ currentTarget: { value: "不練" }, nativeEvent: { isComposing: false } });
  let tree = library.rerender();
  assert.deepEqual(archivedTitles(tree), ["不練曲"], "a search for an archived title shows it");
  assert.equal(archivedToggle(tree).props["aria-expanded"], true, "the button stays and shows it open");
  assert.deepEqual(sectionsIn(tree).map((section) => section.key), ["archived"]);

  findElement(tree, (node) => node.type === "button" && node.props?.className === "search-clear").props.onClick();
  tree = library.rerender();
  assert.deepEqual(archivedTitles(tree), [], "clearing the search folds it again");
  assert.deepEqual(sectionsIn(tree).map((section) => section.key), ["todo", "archived"]);
});

test("a list of nothing but archived songs shows them without folding", async () => {
  const songs = [{ ...reviewedSong, id: "archived-1", title: "不練曲", practiceStatus: "archived" }];
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse({ songs, canWrite: true }) : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  assert.deepEqual(sectionsIn(tree), [{ key: "archived", heading: "不練了 1", titles: ["不練曲"] }]);
  assert.equal(archivedToggle(tree).props["aria-expanded"], true);
});

test("a song that finishes processing stays in the processing group and shows its practice status as a chip", async () => {
  let finished = false;
  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") {
        return jsonResponse({
          songs: [
            { ...reviewedSong, id: "ready", title: "完成曲" },
            finished
              ? { ...reviewedSong, id: "later", title: "後完成的曲", practiceStatus: "practicing" }
              : { ...reviewedSong, id: "later", title: "後完成的曲", status: "recognizing", statusText: "正在辨識", practiceStatus: "practicing", musicXml: null },
          ],
          canWrite: true,
        });
      }
      if (target.endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  let tree = library.rerender();
  assert.deepEqual(sectionsIn(tree).map((section) => [section.key, section.titles]), [["busy", ["後完成的曲"]], ["todo", ["完成曲"]]]);

  // Opening a score and going back lists the library again, now with the second song done.
  finished = true;
  openSongButton(rowIn(tree, "完成曲")).props.onClick();
  await settledAfterPaint();
  findElement(library.rerender(), (node) => node.type === library.practicePlayerType).props.onBack();
  await settled();
  tree = library.rerender();
  assert.deepEqual(sectionsIn(tree).map((section) => [section.key, section.titles]), [["busy", ["後完成的曲"]], ["todo", ["完成曲"]]], "the finished song keeps its place");
  assert.equal(rowChip(rowIn(tree, "後完成的曲")).props.children, "練習中", "it shows the status the group does not tell");
  assert.equal(rowChip(rowIn(tree, "完成曲")), null);
});

test("developer mode comes from the ?dev query alone and reaches the player", async () => {
  const devModeOf = async (search) => {
    const library = await renderLibrary({
      search,
      handleRequest: async (url) => {
        if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
        if (String(url).endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
        return jsonResponse({ ok: true });
      },
    });
    await settled();
    openSongButton(library.rerender()).props.onClick();
    await settledAfterPaint();
    const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
    assert.ok(playerNode, `opens PracticePlayer for "${search}"`);
    return playerNode.props.devMode;
  };
  assert.equal(await devModeOf(""), false, "a normal visit is not developer mode");
  assert.equal(await devModeOf("?dev=1"), true);
  assert.equal(await devModeOf("?dev"), true);
  assert.equal(await devModeOf("?dev=0"), false);
  assert.equal(await devModeOf("?dev=false"), false);
  assert.equal(await devModeOf("?x=1&dev=1"), true);
  assert.equal(await devModeOf("?developer=1"), false);
});

test("developer mode shows which build runs on the library and hands it to the player; a normal visit never asks", async () => {
  const visit = async (search, health) => {
    const library = await renderLibrary({
      search,
      handleRequest: async (url) => {
        if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
        if (String(url) === "/api/health") return health();
        if (String(url).endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
        return jsonResponse({}, { ok: false, status: 404 });
      },
    });
    await settled();
    const stamp = findElement(library.rerender(), (node) => node.props?.["data-dev-view"] === "build");
    openSongButton(library.rerender()).props.onClick();
    await settledAfterPaint();
    const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
    return { library, stamp, playerBuild: playerNode.props.devBuild };
  };
  const stampText = (stamp) => JSON.stringify(stamp.props.children);

  const dev = await visit("?dev=1", async () => jsonResponse({ ok: true, appVersion: "v-synthetic", appCommit: "abc1234+dirty" }));
  assert.ok(dev.library.requests.some((request) => request.url === "/api/health"), "developer mode asks the server");
  assert.ok(dev.stamp, "the library shows the build");
  assert.match(stampText(dev.stamp), /abc1234\+dirty/);
  assert.match(stampText(dev.stamp), /v-synthetic/);
  assert.deepEqual(JSON.parse(JSON.stringify(dev.playerBuild)), { version: "v-synthetic", commit: "abc1234+dirty" });

  const older = await visit("?dev=1", async () => jsonResponse({ ok: true, appVersion: "v-older" }));
  assert.match(stampText(older.stamp), /commit 不明/, "a build without a recorded commit says so");

  const down = await visit("?dev=1", async () => { throw new TypeError("Failed to fetch"); });
  assert.match(stampText(down.stamp), /版本不明/, "an unreachable health check still shows the stamp");

  const normal = await visit("", async () => jsonResponse({ ok: true, appVersion: "v-synthetic", appCommit: "abc1234" }));
  assert.ok(!normal.library.requests.some((request) => request.url === "/api/health"), "a normal visit never asks for the build");
  assert.equal(normal.stamp, null, "a normal visit shows no build");
  assert.equal(normal.playerBuild ?? null, null);
});

test("developer mode reads the baseline copies next to a song before opening it and hands them to the player", async () => {
  const mappedSong = { ...reviewedSong, measureMap: "measure-map.json" };
  const visit = async (search, files) => {
    const library = await renderLibrary({
      search,
      handleRequest: async (url) => {
        const path = String(url);
        if (path === "/api/songs") return jsonResponse({ songs: [mappedSong], canWrite: true });
        if (path === "/api/health") return jsonResponse({ ok: true, appVersion: "v-synthetic" });
        const name = path.split("/").pop();
        if (name in files) return files[name];
        return jsonResponse({}, { ok: false, status: 404 });
      },
    });
    await settled();
    openSongButton(library.rerender()).props.onClick();
    await settledAfterPaint();
    const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
    assert.ok(playerNode, "the player opens");
    return { library, baseline: JSON.parse(JSON.stringify(playerNode.props.devBaseline ?? null)) };
  };
  const current = { "clarinet3.musicxml": textResponse("<score-partwise>now</score-partwise>"), "measure-map.json": textResponse('{"measures":[1]}') };
  const baselineRequests = (library) => library.requests.map((request) => request.url).filter((url) => url.includes(".before."));

  const both = await visit("?dev=1", {
    ...current,
    "clarinet3.before.musicxml": textResponse("<score-partwise>then</score-partwise>"),
    "measure-map.before.json": textResponse('{"measures":[2]}'),
  });
  assert.deepEqual(baselineRequests(both.library).sort(), ["/library/song-1/clarinet3.before.musicxml", "/library/song-1/measure-map.before.json"]);
  assert.equal(both.baseline.state, "ready");
  assert.equal(both.baseline.musicXml, "<score-partwise>then</score-partwise>");
  const parsedBaseline = both.library.parsedCalls.find((call) => call.xmlText.includes("then"));
  assert.deepEqual(JSON.parse(JSON.stringify(parsedBaseline.options.measureMap)), { measures: [2] }, "the baseline is worked out from its own map");

  // A baseline map alone is laid over the current MusicXML; there is no MusicXML to compare.
  const mapOnly = await visit("?dev=1", { ...current, "measure-map.before.json": textResponse('{"measures":[3]}') });
  assert.equal(mapOnly.baseline.state, "ready");
  assert.equal(mapOnly.baseline.musicXml, null);
  const parsedMapOnly = mapOnly.library.parsedCalls.find((call) => call.options?.measureMap?.measures?.[0] === 3);
  assert.equal(parsedMapOnly.xmlText, "<score-partwise>now</score-partwise>");

  assert.deepEqual((await visit("?dev=1", current)).baseline, { state: "none" }, "no copies: no baseline");
  assert.deepEqual((await visit("?dev=1", { ...current, "measure-map.before.json": jsonResponse({}, { ok: false, status: 500 }) })).baseline,
    { state: "error" }, "a copy the server cannot give is reported, not taken for no baseline");

  const normal = await visit("", { ...current, "measure-map.before.json": textResponse('{"measures":[2]}') });
  assert.deepEqual(baselineRequests(normal.library), [], "a normal visit never asks for a baseline");
  assert.equal(normal.baseline, null);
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
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();

  const playerNode = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(playerNode, "opens PracticePlayer");
  const savePromise = playerNode.props.onPracticeStatusChange("practicing");
  playerNode.props.onBack();

  const backInLibrary = library.rerender();
  const moreButton = findElement(backInLibrary, (node) => node.type === "button" && node.props?.["aria-label"] === `${reviewedSong.title} 的操作`);
  assert.equal(moreButton.props.disabled, true, "the ⋯ button stays locked until the player save completes");
  // Even a sheet that were open (a keyboard race) offers nothing that works.
  const practiceGroup = findElement(openSheet(library), (node) => (
    node.props?.role === "group" && node.props["aria-label"] === `${reviewedSong.title} 練習狀態`
  ));
  const archivedButton = findElement(practiceGroup, (node) => (
    node.type === "button" && node.props.children === "不練了"
  ));
  assert.equal(archivedButton.props.disabled, true, "the sheet's buttons stay locked until the player save completes");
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
    partId: null,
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
  assert.equal(normalized.partId, null);
  assert.equal(normalized.instrument, "clarinet3");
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
  const brandUrl = new URL("../app/appBrand.tsx", import.meta.url);
  const brandJs = ts.transpileModule(await readFile(brandUrl, "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "appBrand.tsx",
  }).outputText;
  const brandMod = new vm.SourceTextModule(brandJs, { context, identifier: brandUrl.href });
  await brandMod.link((specifier) => modules.get(specifier));
  await brandMod.evaluate();
  modules.set("../site/app/appBrand", brandMod);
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

test("loadSongData fetches musicXml and measureMap in parallel first, then defers totalMusicXml until after player mounts", async () => {
  const fullSong = {
    ...reviewedSong,
    measureMap: "measure-map.json",
    totalMusicXml: "total-score.musicxml",
  };
  let releaseMainXml = () => {};
  const mainXmlGate = new Promise((resolve) => { releaseMainXml = resolve; });
  let releaseTotalXml = () => {};
  const totalXmlGate = new Promise((resolve) => { releaseTotalXml = resolve; });
  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [fullSong], canWrite: true });
      if (target.endsWith("/clarinet3.musicxml")) {
        await mainXmlGate;
        return textResponse("<score-partwise>main</score-partwise>");
      }
      if (target.endsWith("/measure-map.json")) {
        return jsonResponse({ schemaVersion: 1, measures: [] });
      }
      if (target.endsWith("/total-score.musicxml")) {
        await totalXmlGate;
        return textResponse("<score-partwise>total</score-partwise>");
      }
      throw new Error(`Unexpected request: ${target}`);
    },
  });
  await settled();

  const openBtn = openSongButton(library.rerender());
  openBtn.props.onClick();
  await settled();

  // Before clarinet3.musicxml resolves, only musicXml and measureMap are in flight.
  const initialFetches = library.requestDetails.filter((req) => req.url.startsWith("/library/song-1/"));
  assert.deepEqual(
    initialFetches.map((req) => req.url).sort(),
    [
      "/library/song-1/clarinet3.musicxml",
      "/library/song-1/measure-map.json",
    ],
    "total-score.musicxml must be deferred until after entering the player",
  );
  assert.ok(initialFetches.every((req) => req.cache === "no-cache"), "score assets must use conditional cache:'no-cache'");
  const apiSongsReq = library.requestDetails.find((req) => req.url === "/api/songs");
  assert.equal(apiSongsReq?.cache, "no-store", "/api/songs must remain cache:'no-store'");

  // Player mounts immediately once the part loads, and total-score.musicxml is NOT fetched until onInitialPageReady fires.
  releaseMainXml();
  await settledAfterPaint();
  let player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "player must mount without waiting for total-score.musicxml");
  assert.equal(player.props.data.song.backgroundLoading, true);
  assert.equal(library.parsedSongs.length, 1);
  assert.equal(library.parsedCalls[0].options.backgroundXmlText, null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(library.parsedCalls[0].options.measureMap)),
    { schemaVersion: 1, measures: [] },
  );
  assert.equal(
    library.requestDetails.some((req) => req.url.endsWith("/total-score.musicxml")),
    false,
    "total-score.musicxml must not be fetched before onInitialPageReady fires",
  );

  // Firing onInitialPageReady starts the background total-score.musicxml fetch.
  player.props.onInitialPageReady();
  await settled();
  assert.equal(
    library.requestDetails.some((req) => req.url.endsWith("/total-score.musicxml")),
    true,
    "total-score.musicxml starts fetching once onInitialPageReady fires",
  );

  // Once total-score.musicxml resolves, it merges into the mounted player.
  releaseTotalXml();
  for (let turn = 0; turn < 10; turn += 1) await settled();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(library.parsedSongs.length, 2);
  assert.equal(library.parsedCalls[1].options.backgroundXmlText, "<score-partwise>total</score-partwise>");
  assert.equal(player.props.data.song.backgroundLoading, false);
});

test("LRU cache skips text reads and re-parsing on ETag hit, syncs practiceStatus, and invalidates immediately on ETag or content change", async () => {
  let currentPracticeStatus = "todo";
  let currentEtag = '"etag-v1"';
  let currentXml = "<score-partwise>v1</score-partwise>";
  let textReads = 0;

  const makeSong = () => ({
    ...reviewedSong,
    practiceStatus: currentPracticeStatus,
    measureMap: "measure-map.json",
    totalMusicXml: "total-score.musicxml",
  });

  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [makeSong()], canWrite: true });
      if (target.endsWith("/clarinet3.musicxml")) {
        return textResponse(currentXml, { etag: currentEtag, onTextRead: () => { textReads += 1; } });
      }
      if (target.endsWith("/measure-map.json")) {
        return jsonResponse({ schemaVersion: 1, measures: [] }, { etag: '"map-v1"' });
      }
      if (target.endsWith("/total-score.musicxml")) {
        return textResponse("<score-partwise>bg</score-partwise>", { etag: '"bg-v1"', onTextRead: () => { textReads += 1; } });
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();

  const openFirst = () => openSongButton(library.rerender());

  const settledWithBg = async () => {
    await settledAfterPaint();
    findElement(library.rerender(), (node) => node.type === library.practicePlayerType)?.props?.onInitialPageReady?.();
    for (let turn = 0; turn < 10; turn += 1) await settled();
  };

  // 1. Cold open parses part immediately, then merges deferred background XML once loaded.
  openFirst().props.onClick();
  await settledWithBg();
  let player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player);
  assert.equal(library.parsedSongs.length, 2);
  assert.equal(textReads, 2);

  // 2. Back to library, update practiceStatus on manifest, reopen with identical ETags -> ETag fast hit (0 text reads, 0 re-parse).
  currentPracticeStatus = "practicing";
  player.props.onBack();
  await settled();
  openFirst().props.onClick();
  await settledWithBg();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player);
  assert.equal(library.parsedSongs.length, 2, "ETag fast hit must reuse cached PracticeSongData without re-parsing");
  assert.equal(textReads, 2, "ETag fast hit must skip reading response.text()");
  assert.equal(player.props.data.song.practiceStatus, "practicing", "practiceStatus must sync from latest manifest");

  // 3. Hot-edit score with new ETag and content -> immediate cache invalidation & re-parse (part + deferred bg).
  player.props.onBack();
  await settled();
  currentEtag = '"etag-v2"';
  currentXml = "<score-partwise>v2-edited</score-partwise>";
  openFirst().props.onClick();
  await settledWithBg();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(library.parsedSongs.length, 4, "changed ETag + content must trigger immediate re-parse");
  assert.equal(player.props.data.song.musicXml, "<score-partwise>v2-edited</score-partwise>");

  // 4. Fallback path without ETag: identical content hits cache; 1-char edit invalidates immediately.
  player.props.onBack();
  await settled();
  currentEtag = null;
  openFirst().props.onClick();
  await settledWithBg();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(library.parsedSongs.length, 4, "identical content without ETag must still hit content-fingerprint cache");

  player.props.onBack();
  await settled();
  currentXml = "<score-partwise>v2-editeD</score-partwise>";
  openFirst().props.onClick();
  await settledWithBg();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(library.parsedSongs.length, 6, "1-character content edit without ETag must invalidate cache immediately");
  assert.equal(player.props.data.song.musicXml, "<score-partwise>v2-editeD</score-partwise>");
});

test("LRU cache evicts least-recently-used songs past capacity 4 and clears on delete, retry-song, import-background, and select-part", async () => {
  const makeSongs = () => Array.from({ length: 6 }, (_, idx) => ({
    ...reviewedSong,
    id: `song-${idx + 1}`,
    title: `曲目 ${idx + 1}`,
    totalMusicXml: "total.musicxml",
    partId: "P1",
    detectedParts: [
      { id: "P1", name: "Clarinet 3" },
      { id: "P2", name: "Clarinet 2" },
    ],
  }));
  let songsList = makeSongs();

  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: songsList, canWrite: true });
      if (target.endsWith("/clarinet3.musicxml")) return textResponse(`<score-partwise>${target}</score-partwise>`, { etag: `"${target}"` });
      if (target.endsWith("/total.musicxml")) return textResponse(`<score-partwise>bg-${target}</score-partwise>`, { etag: `"bg-${target}"` });
      return jsonResponse({ ok: true, partId: "P2" });
    },
  });
  await settled();

  const findCardByTitle = (tree, title) => findElement(tree, (node) => (
    node.type === "article"
    && String(node.props?.className ?? "").includes("song-card")
    && Boolean(findByText(node, title))
  ));

  const openAndBack = async (index) => {
    const card = findCardByTitle(library.rerender(), `曲目 ${index}`);
    assert.ok(card, `card for 曲目 ${index} must exist`);
    const openBtn = openSongButton(card);
    openBtn.props.onClick();
    await settledAfterPaint();
    findElement(library.rerender(), (node) => node.type === library.practicePlayerType)?.props?.onInitialPageReady?.();
    for (let turn = 0; turn < 10; turn += 1) await settled();
    const player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
    assert.equal(player.props.data.song.songId, `song-${index}`);
    player.props.onBack();
    await settled();
  };

  // Open 6 songs sequentially -> cache holds {song-3, song-4, song-5, song-6}; song-1 & song-2 evicted.
  // Each cold open parses part + deferred background XML (2 calls per song).
  for (let i = 1; i <= 6; i += 1) {
    await openAndBack(i);
  }
  assert.equal(library.parsedSongs.length, 12);

  // Reopen song-3 (still cached) -> no new parse, promotes song-3 to MRU.
  await openAndBack(3);
  assert.equal(library.parsedSongs.length, 12, "song-3 should still be cached within capacity 4");

  // Reopen song-1 (was evicted) -> triggers a new parse and evicts song-4 (oldest remaining).
  await openAndBack(1);
  assert.equal(library.parsedSongs.length, 14, "evicted song-1 must re-parse");

  await openAndBack(4);
  assert.equal(library.parsedSongs.length, 16, "song-4 was evicted when song-1 re-entered");

  // Explicit invalidation 1: select-part on song-3 (currently cached)
  const select3 = findElement(openSheetByTitle(library, "曲目 3"), (node) => node.type === "select" && String(node.props.id).startsWith("cuescore-part-"));
  await select3.props.onChange({ target: { value: "P2" } });
  await settled();
  await openAndBack(3);
  assert.equal(library.parsedSongs.length, 18, "select-part must invalidate cache for that songId");

  // Explicit invalidation 2: import-background on song-3
  const bgInput = findElement(openSheetByTitle(library, "曲目 3"), (node) => node.type === "input" && node.props.type === "file");
  await bgInput.props.onChange({ currentTarget: { files: [{ name: "new-total.musicxml" }], value: "x" } });
  await settled();
  await openAndBack(3);
  assert.equal(library.parsedSongs.length, 20, "import-background must invalidate cache for that songId");

  // Explicit invalidation 3: delete on song-3 (even if song-3 later reappears with same ETag)
  const deleteBtn = sheetButton(openSheetByTitle(library, "曲目 3"), "刪除曲目");
  await deleteBtn.props.onClick();
  assert.match(library.confirmations.at(-1), /曲目 3.*PDF.*辨識結果/, "the delete question names the song and what goes with it");
  await settled();
  await openAndBack(3);
  assert.equal(library.parsedSongs.length, 22, "delete must invalidate cache for that songId");

  // Explicit invalidation 4: retry-song on song-3 (simulate error status -> retry -> review again)
  songsList = songsList.map((s) => (s.id === "song-3" ? { ...s, status: "error" } : s));
  // Trigger a refresh via opening another cached song's back? Instead use a separate render for retry-song cleanly:
  let song3Status = "review";
  const retryLib = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") {
        return jsonResponse({ songs: [{ ...reviewedSong, status: song3Status }], canWrite: true });
      }
      if (target.endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise>retry</score-partwise>", { etag: '"r1"' });
      if (target === "/api/songs/song-1/retry-song") {
        song3Status = "review";
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  openSongButton(retryLib.rerender()).props.onClick();
  await settledAfterPaint();
  assert.equal(retryLib.parsedSongs.length, 1);
  // Flip status to error on next refresh after backing out, click 重新辨識, then reopen -> must re-parse even with same ETag.
  song3Status = "error";
  findElement(retryLib.rerender(), (node) => node.type === retryLib.practicePlayerType).props.onBack();
  await settled();
  const retryBtn = sheetButton(openSheet(retryLib), "重新辨識");
  assert.ok(retryBtn);
  await retryBtn.props.onClick();
  await settled();
  openSongButton(retryLib.rerender()).props.onClick();
  await settledAfterPaint();
  assert.equal(retryLib.parsedSongs.length, 2, "retry-song must invalidate cached entry");
});

test("race protection prevents a stale song load from overwriting the library or a newer selected song", async () => {
  const songA = { ...reviewedSong, id: "song-a", title: "慢曲 A" };
  const songB = { ...reviewedSong, id: "song-b", title: "快曲 B" };
  let releaseA = () => {};
  const gateA = new Promise((resolve) => { releaseA = resolve; });

  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [songA, songB], canWrite: true });
      if (target.includes("/song-a/")) {
        await gateA;
        return textResponse("<score-partwise>A</score-partwise>");
      }
      if (target.includes("/song-b/")) {
        return textResponse("<score-partwise>B</score-partwise>");
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();

  // Start opening slow song A, then navigate via hash to song B before A resolves.
  const cardA = findElement(library.rerender(), (node) => node.type === "article" && Boolean(findByText(node, "慢曲 A")));
  openSongButton(cardA).props.onClick();
  await settled();

  library.dispatchHashChange("#song=song-b");
  await settledAfterPaint();
  let player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "song B must open without being blocked by superseded song A");
  assert.equal(player.props.data.song.songId, "song-b");

  // Now stale song A resolves -> must NOT overwrite song B or invoke parser for A!
  releaseA();
  await settledAfterPaint();
  player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(player.props.data.song.songId, "song-b", "stale song A must not overwrite active song B");
  assert.deepEqual(library.parsedSongs, ["<score-partwise>B</score-partwise>"]);

  // Also test leaving back to library while a song is loading: stale response must not reopen player.
  let releaseLeave = () => {};
  const gateLeave = new Promise((resolve) => { releaseLeave = resolve; });
  const leaveLib = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [songA], canWrite: true });
      await gateLeave;
      return textResponse("<score-partwise>A-late</score-partwise>");
    },
  });
  await settled();
  openSongButton(leaveLib.rerender()).props.onClick();
  await settled();
  leaveLib.dispatchHashChange("");
  releaseLeave();
  await settledAfterPaint();
  assert.equal(
    findElement(leaveLib.rerender(), (node) => node.type === leaveLib.practicePlayerType),
    null,
    "stale open after navigating back to library must not reopen player",
  );
  assert.equal(leaveLib.parsedSongs.length, 0);
});

test("SongDataLruCache, manifestParseSignature, and contentFingerprint uphold cache invariants directly", async () => {
  const library = await renderLibrary({
    handleRequest: async () => jsonResponse({ songs: [], canWrite: true }),
  });
  const { SongDataLruCache, manifestParseSignature, contentFingerprint } = library.exports;

  const cache = new SongDataLruCache(4);
  for (let i = 1; i <= 6; i += 1) cache.set(`s${i}`, i);
  assert.equal(cache.size, 4);
  assert.deepEqual([...cache.keys()], ["s3", "s4", "s5", "s6"]);
  assert.equal(cache.get("s3"), 3);
  cache.set("s7", 7);
  assert.deepEqual([...cache.keys()], ["s5", "s6", "s3", "s7"]);

  const baseSig = manifestParseSignature(reviewedSong);
  assert.equal(
    manifestParseSignature({ ...reviewedSong, practiceStatus: "archived" }),
    baseSig,
    "practiceStatus alone must not invalidate parse signature",
  );
  assert.notEqual(
    manifestParseSignature({ ...reviewedSong, partId: "P9" }),
    baseSig,
    "partId change must invalidate parse signature",
  );
  assert.notEqual(
    manifestParseSignature({ ...reviewedSong, instrument: "cello" }),
    baseSig,
    "an instrument change must invalidate parse signature (it transposes the part)",
  );
  assert.notEqual(
    manifestParseSignature({ ...reviewedSong, bpm: 120 }),
    baseSig,
    "bpm change must invalidate parse signature",
  );

  const sample = "A".repeat(10000) + "B" + "C".repeat(10000);
  const sampleMutated = "A".repeat(10000) + "X" + "C".repeat(10000);
  assert.notEqual(contentFingerprint(sample), contentFingerprint(sampleMutated));
});

// ---- Phase 3: folders, search and the held card order (BUG-4) ----

const FOLDER_A = "aaaaaaaaaaaaaaaa";
const FOLDER_B = "bbbbbbbbbbbbbbbb";
const syntheticFolders = (assignments) => ({
  folders: [
    { id: FOLDER_A, name: "合奏 A", createdAt: "2026-12-03T00:00:00+00:00" },
    { id: FOLDER_B, name: "獨奏", createdAt: "2026-12-03T00:00:01+00:00" },
  ],
  assignments,
});

const cardTitlesIn = (tree) => {
  const titles = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === "article" && /\bsong-(?:row|tile)\b/.test(String(node.props?.className ?? ""))) titles.push(rowTitle(node));
    walk(node.props?.children);
  };
  walk(tree);
  return titles;
};
/** Open the song's ⋯ sheet and return its practice status button. */
const cardStatusButton = (library, title, label) => {
  const group = findElement(openSheetByTitle(library, title), (node) => node.props?.role === "group" && node.props["aria-label"] === `${title} 練習狀態`);
  return findElement(group, (node) => node.type === "button" && node.props.children === label);
};
const pill = (tree, label) => {
  const bar = findElement(tree, (node) => node.props?.className === "practice-filter-bar");
  return findElement(bar, (node) => node.type === "button" && Boolean(findByText(node, label)));
};
const folderChip = (tree, label) => findElement(tree, (node) => (
  node.type === "button" && String(node.props?.className ?? "").startsWith("folder-chip") && Boolean(findByText(node, label))
));
const toastNode = (tree) => findElement(tree, (node) => String(node.props?.className ?? "").startsWith("library-toast"));
const memoryStorage = (initial = {}) => {
  const values = { ...initial };
  return { values, getItem: (key) => (key in values ? values[key] : null), setItem: (key, value) => { values[key] = String(value); } };
};

test("a practice status change on a card moves and hides no card until the list is filtered again (BUG-4)", async () => {
  const statuses = { a: "practicing", b: "practicing", c: "todo" };
  const library = await renderLibrary({
    handleRequest: async (url, options) => {
      const target = String(url);
      if (target === "/api/songs") {
        return jsonResponse({
          songs: Object.entries(statuses).map(([id, practiceStatus]) => ({ ...reviewedSong, id, title: `曲 ${id}`, practiceStatus })),
          canWrite: true,
        });
      }
      const match = target.match(/^\/api\/songs\/(\w+)\/practice$/);
      if (match) {
        statuses[match[1]] = JSON.parse(options.body).practiceStatus;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  let tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["曲 a", "曲 b", "曲 c"]);
  assert.deepEqual(sectionsIn(tree).map((section) => [section.key, section.titles]), [["practicing", ["曲 a", "曲 b"]], ["todo", ["曲 c"]]]);
  assert.equal(rowChip(rowIn(tree, "曲 a")), null, "no chip while the status is the group's");

  cardStatusButton(library, "曲 a", "不練了").props.onClick();
  await settled();
  tree = library.rerender();
  assert.equal(statuses.a, "archived");
  assert.equal(sheetNodeIn(tree), null, "choosing a status closes the sheet");
  assert.deepEqual(cardTitlesIn(tree), ["曲 a", "曲 b", "曲 c"], "the changed card keeps its place");
  assert.deepEqual(sectionsIn(tree).map((section) => [section.key, section.titles]), [["practicing", ["曲 a", "曲 b"]], ["todo", ["曲 c"]]], "and its group");
  assert.ok(findByText(rowChip(rowIn(tree, "曲 a")), "不練了"), "its chip shows the new status");
  assert.equal(rowChip(rowIn(tree, "曲 b")), null);
  assert.equal(cardStatusButton(library, "曲 a", "不練了").props["aria-pressed"], true);
  tree = library.rerender();
  const toast = toastNode(tree);
  assert.match(toast.props.className, /\bshow\b/);
  assert.ok(findByText(toast, "已將「曲 a」標記為「不練了」"), "the confirmation is the toast");
  assert.equal(findElement(tree, (node) => node.props?.className === "notice" && node.props.role === "status"), null, "no notice above the cards");
  assert.equal(findByText(pill(tree, "不練了"), 1).type, "b", "the pill counts follow at once");

  // Under the 練習中 pill a card changed to 待練 stays until the pill changes.
  pill(tree, "練習中").props.onClick();
  tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["曲 b"]);
  cardStatusButton(library, "曲 b", "待練").props.onClick();
  await settled();
  tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["曲 b"], "still shown although it no longer matches");
  assert.ok(findByText(rowChip(rowIn(tree, "曲 b")), "待練"), "with the status it has now as its chip");

  pill(tree, "全部").props.onClick();
  tree = library.rerender();
  assert.deepEqual(sectionsIn(tree).map((section) => [section.key, section.titles]), [["todo", ["曲 b", "曲 c"]], ["archived", []]], "a new filter sorts again; 不練了 is folded");
  assert.equal(rowChip(rowIn(tree, "曲 b")), null, "a row in its own group has no chip again");
  archivedToggle(tree).props.onClick();
  tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["曲 b", "曲 c", "曲 a"]);
  assert.equal(rowChip(rowIn(tree, "曲 a")), null);
});

test("folders: the remembered folder is restored, the folder buttons count every song and the search waits for the IME", async () => {
  const storage = memoryStorage({ "library-folder": FOLDER_A });
  const songs = [
    { ...reviewedSong, id: "s1", title: "Ｓｏｎａｔａ in A", practiceStatus: "practicing" },
    { ...reviewedSong, id: "s2", title: "Waltz", practiceStatus: "todo" },
    { ...reviewedSong, id: "s3", title: "序曲", practiceStatus: "todo" },
  ];
  const library = await renderLibrary({
    storage,
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs, canWrite: true, folders: syntheticFolders({ s1: FOLDER_A, s2: FOLDER_A, s3: FOLDER_B }) })
      : jsonResponse({ ok: true })),
  });
  await settled();
  let tree = library.rerender();
  assert.equal(folderChip(tree, "合奏 A").props["aria-pressed"], true, "this device's folder is selected again");
  assert.deepEqual(cardTitlesIn(tree), ["Ｓｏｎａｔａ in A", "Waltz"]);
  assert.ok(findByText(folderChip(tree, "全部"), 3));
  assert.ok(findByText(folderChip(tree, "獨奏"), 1));
  assert.ok(findByText(folderChip(tree, "未分類"), 0));
  assert.ok(findElement(tree, (node) => node.props?.className === "folder-bar"), "with folders the folder row is there");
  assert.ok(findElement(tree, (node) => node.type === "button" && node.props.className === "manage-folders-button"), "with its own 管理資料夾");
  assert.equal(findElement(tree, (node) => node.props?.className === "manage-folders-quiet"), null, "so the filter row has none");

  const search = () => findElement(library.rerender(), (node) => node.type === "input" && node.props.type === "search");
  search().props.onCompositionStart();
  search().props.onChange({ currentTarget: { value: "ㄙ" }, nativeEvent: { isComposing: true } });
  tree = library.rerender();
  assert.equal(search().props.value, "ㄙ", "the box shows what is being composed");
  assert.deepEqual(cardTitlesIn(tree), ["Ｓｏｎａｔａ in A", "Waltz"], "the list waits while composing");
  search().props.onCompositionEnd({ currentTarget: { value: "sonata" } });
  tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["Ｓｏｎａｔａ in A"], "full-width and case are ignored");
  assert.ok(findByText(folderChip(tree, "合奏 A"), 2), "the folder counts do not follow the search");
  assert.ok(findByText(pill(tree, "全部"), 1), "the pill counts do");

  // Nothing here: the empty card offers the other folders, keeping the search.
  search().props.onChange({ currentTarget: { value: "序曲" }, nativeEvent: { isComposing: false } });
  tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), []);
  findElement(tree, (node) => node.type === "button" && node.props.children === "在全部資料夾找").props.onClick();
  tree = library.rerender();
  assert.equal(folderChip(tree, "全部").props["aria-pressed"], true);
  assert.deepEqual(cardTitlesIn(tree), ["序曲"]);
  assert.equal(storage.values["library-folder"], "all", "choosing a folder is remembered");
});

test("folders: a remembered folder that is gone falls back to 全部; no folders means no folder row and no folder menus", async () => {
  const library = await renderLibrary({
    storage: memoryStorage({ "library-folder": "cccccccccccccccc" }),
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs: [{ ...reviewedSong, id: "s1", title: "曲一" }], canWrite: true })
      : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  assert.deepEqual(cardTitlesIn(tree), ["曲一"], "the gone folder shows every song");
  assert.equal(findElement(tree, (node) => node.props?.className === "folder-bar"), null, "no folders: no folder row, so no lone 全部 beside the pills");
  assert.equal(folderChip(tree, "全部"), null);
  assert.equal(findByText(tree, "練習狀態"), null, "the pills carry no label of their own");
  assert.equal(findElement(tree, (node) => node.props?.["aria-label"] === "依練習狀態篩選曲目").props.role, "group", "but the group keeps its name");
  assert.equal(findElement(openSheetByTitle(library, "曲一"), (node) => node.type === "select"), null, "no folders: the sheet has no folder field");
  assert.equal(findElement(tree, (node) => node.props?.className === "song-row-meta" && String(node.props.children).includes("未分類")), null, "and the row names no folder");
  const filterRow = findElement(tree, (node) => String(node.props?.className ?? "").startsWith("filter-row"));
  const manage = findElement(filterRow, (node) => node.type === "button" && node.props.children === "管理資料夾");
  assert.ok(manage, "管理資料夾 stays reachable, in the filter row");
  assert.equal(manage.props.className, "manage-folders-quiet");
  assert.notEqual(manage.props.disabled, true);
  manage.props.onClick();
  assert.ok(findElement(library.rerender(), (node) => node.props?.className === "manage-folders-modal"), "and opens the folder dialog");
});

test("folders: with no folders a read-only device has neither a folder row nor 管理資料夾", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs: [{ ...reviewedSong, id: "s1", title: "曲一" }], canWrite: false })
      : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  assert.equal(findElement(tree, (node) => node.props?.className === "folder-bar"), null);
  assert.equal(findElement(tree, (node) => node.type === "button" && node.props.children === "管理資料夾"), null);
  assert.deepEqual(cardTitlesIn(tree), ["曲一"]);
});

test("folders: a card's folder menu moves the song through the API and the card stays put", async () => {
  let assignments = { s1: FOLDER_A, s2: FOLDER_A };
  const posted = [];
  const library = await renderLibrary({
    storage: memoryStorage({ "library-folder": FOLDER_A }),
    handleRequest: async (url, options) => {
      const target = String(url);
      if (target === "/api/songs") {
        return jsonResponse({
          songs: [{ ...reviewedSong, id: "s1", title: "曲一" }, { ...reviewedSong, id: "s2", title: "曲二" }],
          canWrite: true,
          folders: syntheticFolders(assignments),
        });
      }
      if (target === "/api/songs/s1/folder") {
        posted.push(JSON.parse(options.body));
        assignments = { s2: FOLDER_A, s1: FOLDER_B };
        return jsonResponse(syntheticFolders(assignments));
      }
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  let tree = library.rerender();
  const row = (title) => findElement(library.rerender(), (node) => node.type === "article" && rowTitle(node) === title);
  assert.equal(findElement(row("曲一"), (node) => node.props?.className === "song-row-meta").props.children, "合奏 A · 1 頁", "the row names its folder and pages");
  const select = findElement(openSheetByTitle(library, "曲一"), (node) => node.type === "select" && node.props["aria-label"] === "曲一 的資料夾");
  assert.equal(select.props.value, FOLDER_A);
  select.props.onChange({ target: { value: FOLDER_B } });
  await settled();
  tree = library.rerender();
  assert.deepEqual(posted, [{ folderId: FOLDER_B }]);
  assert.equal(sheetNodeIn(tree), null, "choosing a folder closes the sheet");
  assert.deepEqual(cardTitlesIn(tree), ["曲一", "曲二"], "the moved card stays in view until the folder changes");
  assert.equal(findElement(row("曲一"), (node) => node.props?.className === "song-row-meta").props.children, "獨奏 · 1 頁");
  assert.equal(findElement(openSheetByTitle(library, "曲一"), (node) => node.type === "select" && node.props["aria-label"] === "曲一 的資料夾").props.value, FOLDER_B);
  tree = library.rerender();
  assert.ok(findByText(toastNode(tree), "已把「曲一」放進「獨奏」"));
  assert.ok(findByText(folderChip(tree, "合奏 A"), 1));

  folderChip(tree, "全部").props.onClick();
  folderChip(library.rerender(), "合奏 A").props.onClick();
  assert.deepEqual(cardTitlesIn(library.rerender()), ["曲二"]);
});

test("folders: a read-only device can switch folders and search but sees no folder controls", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs: [{ ...reviewedSong, id: "s1", title: "曲一" }], canWrite: false, folders: syntheticFolders({ s1: FOLDER_B }) })
      : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  assert.ok(folderChip(tree, "獨奏"));
  assert.ok(findElement(tree, (node) => node.type === "input" && node.props.type === "search"));
  assert.equal(findElement(tree, (node) => node.type === "button" && node.props.children === "管理資料夾"), null);
  assert.equal(findElement(tree, (node) => node.type === "select"), null);
  const meta = findElement(tree, (node) => node.props?.className === "song-row-meta");
  assert.ok(meta && String(meta.props.children).includes("獨奏"), "the row names its folder as text");
  assert.equal(findElement(tree, (node) => node.props?.className === "song-row-more"), null, "a device that may not write has no ⋯ button when nothing is left to offer");
});

test("folders: a broken folders.json shows the server's line and the songs as unfiled", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs: [{ ...reviewedSong, id: "s1", title: "曲一" }], canWrite: true, folders: { folders: [], assignments: {} }, foldersError: "資料夾設定檔損壞" })
      : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  const alert = findElement(tree, (node) => node.props?.className === "notice error" && node.props.role === "alert");
  assert.ok(alert && findByText(alert, "資料夾設定檔損壞"));
  assert.deepEqual(cardTitlesIn(tree), ["曲一"]);
});

const alertWith = (tree, text) => findElement(tree, (node) => (
  /^notice error\b/.test(node.props?.className) && node.props.role === "alert" && findByText(node, text)
));

/** Open the first listed song and come back: the library asks for the songs again. */
async function visitPlayer(library) {
  await openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  findElement(library.rerender(), (node) => node.type === library.practicePlayerType).props.onBack();
  await settled();
  return library.rerender();
}

test("unreadable files: a damaged song is named, and the songs that can be read are listed", async () => {
  const songs = [{ ...reviewedSong, id: "s1", title: "曲一" }, { ...reviewedSong, id: "s2", title: "曲二" }];
  let answer = { songs: songs.slice(0, 1), canWrite: true, songsError: "有 1 首曲目的資料檔損壞" };
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse(answer) : textResponse("<score/>")),
  });
  await settled();
  let tree = library.rerender();
  assert.ok(alertWith(tree, "有 1 首曲目的資料檔損壞"));
  assert.deepEqual(cardTitlesIn(tree), ["曲一"]);

  answer = { songs, canWrite: true };  // repaired
  tree = await visitPlayer(library);
  assert.equal(alertWith(tree, "有 1 首曲目的資料檔損壞"), null);
  assert.deepEqual(cardTitlesIn(tree), ["曲一", "曲二"]);
});

test("unreadable files: the folders known so far, and the one being viewed, stay while they cannot be read", async () => {
  const songs = [{ ...reviewedSong, id: "s1", title: "曲一" }, { ...reviewedSong, id: "s2", title: "曲二" }];
  const readable = { songs, canWrite: true, folders: syntheticFolders({ s1: FOLDER_A }) };
  const unreadable = { songs, canWrite: true, folders: null, foldersError: "資料夾設定檔暫時讀不到" };
  let answer = unreadable;
  const library = await renderLibrary({
    storage: memoryStorage({ "library-folder": FOLDER_A }),
    handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse(answer) : textResponse("<score/>")),
  });
  await settled();
  assert.ok(alertWith(library.rerender(), "資料夾設定檔暫時讀不到"));

  answer = readable;
  let tree = await visitPlayer(library);
  assert.equal(alertWith(tree, "資料夾設定檔暫時讀不到"), null);
  assert.equal(folderChip(tree, "合奏 A").props["aria-pressed"], true, "the remembered folder is opened once it is known");
  assert.deepEqual(cardTitlesIn(tree), ["曲一"]);

  answer = unreadable;
  tree = await visitPlayer(library);
  assert.ok(alertWith(tree, "資料夾設定檔暫時讀不到"));
  assert.equal(folderChip(tree, "合奏 A").props["aria-pressed"], true);
  assert.deepEqual(cardTitlesIn(tree), ["曲一"]);
});

test("unreadable files: when the PC cannot read what it needs to answer, the page says that, not that the service is down", async () => {
  const library = await renderLibrary({
    handleRequest: async () => jsonResponse({ error: "裝置配對設定檔暫時讀不到" }, { ok: false, status: 503 }),
  });
  await settled();
  const tree = library.rerender();
  assert.ok(alertWith(tree, "裝置配對設定檔暫時讀不到"));
  assert.equal(findElement(tree, (node) => String(node.props?.children).startsWith("連不上曲庫")), null);
  assert.equal(findByText(tree, "私人曲庫目前是空的"), null);
});

/** Holds the page's timers of half a second and more; call the result to run them and get their delays. */
function holdLongTimers(library) {
  const timers = [];
  library.fakeWindow.setTimeout = (callback, delay) => {
    if (!(delay >= 500)) return setTimeout(callback, delay);
    const timer = { callback, delay };
    timers.push(timer);
    return timer;
  };
  library.fakeWindow.clearTimeout = (timer) => {
    if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
    else clearTimeout(timer);
  };
  return async () => {
    const due = timers.splice(0);
    for (const { callback } of due) callback();
    await settled();
    return due.map(({ delay }) => delay);
  };
}

for (const [problem, fail, says] of [
  ["the PC cannot be reached", () => { throw new TypeError("Load failed"); }, "連不上曲庫"],
  ["the PC cannot read its settings yet", () => jsonResponse({ error: "設定檔暫時讀不到" }, { ok: false, status: 503 }), "設定檔暫時讀不到"],
]) {
  test(`when the first request fails because ${problem}, the library is asked for again until it answers`, async () => {
    let answering = false;
    const library = await renderLibrary({
      hash: "#song=song-1",
      handleRequest: async (url) => {
        if (String(url) !== "/api/songs") return textResponse("<score-partwise/>");
        return answering ? jsonResponse({ songs: [reviewedSong], canWrite: true }) : fail();
      },
    });
    const runTimers = holdLongTimers(library);
    await settled();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const tree = library.rerender();
      assert.ok(findElement(tree, (node) => node.props?.role === "alert" && String(node.props.children).startsWith(says)), `says so (${attempt})`);
      assert.equal(findByText(tree, "私人曲庫目前是空的"), null, "a library that did not answer is not called empty");
      assert.equal(findByText(tree, "正在載入曲庫…"), null);
      assert.equal(library.requests.filter(({ url }) => url === "/api/songs").length, attempt);
      const [delay] = await runTimers();
      assert.ok(delay <= 5000, `asks again after a moment (${delay})`);
    }
    answering = true;
    library.rerender();
    await runTimers();
    const tree = library.rerender();
    assert.equal(findElement(tree, (node) => node.props?.role === "alert"), null);
    assert.deepEqual(cardTitlesIn(tree), [reviewedSong.title]);
    await settledAfterPaint();
    assert.equal(library.parsedSongs.length, 1, "the link the page was opened with still opens its song");
    assert.deepEqual(await runTimers(), [], "once it has answered, it is not asked again");
  });
}

test("a library that stops answering keeps its songs on screen and is asked again", async () => {
  let failing = false;
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) !== "/api/songs") return textResponse("<score/>");
      if (failing) throw new TypeError("Load failed");
      return jsonResponse({ songs: [reviewedSong], canWrite: true });
    },
  });
  await settled();
  assert.deepEqual(cardTitlesIn(library.rerender()), [reviewedSong.title]);
  failing = true;
  const runTimers = holdLongTimers(library);
  let tree = await visitPlayer(library);
  assert.ok(findElement(tree, (node) => node.props?.role === "alert" && String(node.props.children).startsWith("連不上曲庫")));
  assert.deepEqual(cardTitlesIn(tree), [reviewedSong.title]);
  failing = false;
  await runTimers();
  tree = library.rerender();
  assert.equal(findElement(tree, (node) => node.props?.role === "alert"), null, "the message leaves by itself");
});

test("unreadable files: a library whose songs cannot be read is not called empty", async () => {
  let answer = { songs: [], canWrite: true };
  const show = async () => {
    const library = await renderLibrary({ handleRequest: async () => jsonResponse(answer) });
    await settled();
    return library.rerender();
  };
  assert.ok(findByText(await show(), "私人曲庫目前是空的"), "a library with no songs is empty");
  answer = { ...answer, songsError: "有 2 首曲目暫時讀不到" };
  const tree = await show();
  assert.ok(alertWith(tree, "有 2 首曲目暫時讀不到"));
  assert.equal(findByText(tree, "私人曲庫目前是空的"), null);
});

test("unreadable files: the YouTube videos known so far stay while the settings cannot be read", async () => {
  const video = { videoId: "synthVideo1", songId: "s1", title: "合成影片", segments: [] };
  const songs = [{ ...reviewedSong, id: "s1", title: "曲一" }];
  let answer = { songs, canWrite: true, youtubeLibrary: { standaloneVideoIds: ["synthVideo1"], videos: { synthVideo1: video } } };
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse(answer);
      if (String(url).startsWith("/library/")) return textResponse("<score/>");
      return jsonResponse({ youtubeLibrary: { videos: {} } });
    },
  });
  await settled();
  const player = async () => {
    await openSongButton(library.rerender()).props.onClick();
    await settledAfterPaint();
    return findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  };
  let shown = await player();
  assert.equal(shown.props.youtubeLibraryError, "");

  answer = { songs, canWrite: true, youtubeLibrary: null, youtubeLibraryError: "YouTube 設定檔暫時讀不到" };
  shown.props.onBack();
  await settled();
  assert.ok(alertWith(library.rerender(), "YouTube 設定檔暫時讀不到"));
  shown = await player();
  assert.deepEqual(Object.keys(shown.props.youtubeLibrary.videos), ["synthVideo1"], "unknown is not the same as none");
  assert.equal(shown.props.youtubeLibraryError, "YouTube 設定檔暫時讀不到");

  // A change that the server accepted has read and written the settings: the message is out of date.
  await shown.props.onYouTubeAction("source", { url: "https://youtu.be/synthVideo2" });
  shown = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.equal(shown.props.youtubeLibraryError, "");
});

test("an action that works takes an older failure off the screen", async () => {
  const library = await renderLibrary({
    handleRequest: async (url) => {
      if (String(url) === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      return String(url) === "/api/import" ? jsonResponse({ ok: true }) : textResponse("", { ok: false, status: 404 });
    },
  });
  await settled();
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  assert.ok(alertWith(library.rerender(), "無法讀取辨識結果"));
  findElement(library.rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
  const form = findElement(library.rerender(), (node) => node.type === "form" && node.props.className === "import-modal");
  form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await settled();
  const tree = library.rerender();
  assert.ok(findByText(toastNode(tree), "已加入曲庫，PC 正在辨識 Clarinet 3"));
  assert.equal(alertWith(tree, "無法讀取辨識結果"), null);
});

test("unreadable files: an import says that its YouTube link was not stored", async () => {
  const answer = { ok: true, youtubeLibrary: null, youtubeLibraryError: "YouTube 設定檔暫時讀不到" };
  const submit = async (fields) => {
    const library = await renderLibrary({
      handleRequest: async (url) => jsonResponse(String(url) === "/api/import" ? answer : { songs: [], canWrite: true }),
    });
    await settled();
    findElement(library.rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
    const form = findElement(library.rerender(), (node) => node.type === "form" && node.props.className === "import-modal");
    await form.props.onSubmit({ preventDefault() {}, currentTarget: { syntheticFields: fields } });
    await settled();
    const tree = library.rerender();
    assert.ok(findByText(toastNode(tree), "已加入曲庫，PC 正在辨識 Clarinet 3"), "the song itself was added");
    return alertWith(tree, "YouTube 連結沒有存到：YouTube 設定檔暫時讀不到");
  };
  assert.ok(await submit([["youtubeUrl", "https://youtu.be/synthVideo1"]]));
  assert.equal(await submit([["youtubeUrl", " "]]), null, "no link, nothing lost");
});

test("import: the folder being viewed is the default and goes to the server as folderId", async () => {
  const imported = [];
  const library = await renderLibrary({
    storage: memoryStorage({ "library-folder": FOLDER_B }),
    handleRequest: async (url, options) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [{ ...reviewedSong, id: "s1", title: "曲一" }], canWrite: true, folders: syntheticFolders({}) });
      if (target === "/api/import") { imported.push(options.body.get("folderId")); return jsonResponse({ ok: true }); }
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  findElement(library.rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
  let tree = library.rerender();
  const folderSelect = findElement(tree, (node) => node.type === "select" && node.props.id === "cuescore-import-folder");
  assert.equal(folderSelect.props.value, FOLDER_B);
  assert.equal(folderSelect.props.name, undefined, "no form field of its own");
  const form = findElement(tree, (node) => node.type === "form" && node.props.className === "import-modal");
  await form.props.onSubmit({ preventDefault() {}, currentTarget: form });
  await settled();
  assert.deepEqual(imported, [FOLDER_B]);
  tree = library.rerender();
  assert.ok(findByText(toastNode(tree), "已加入「獨奏」，PC 正在辨識 Clarinet 3"));
});

test("instruments: the switch shows one instrument's songs and folders, and new songs and folders are that instrument's", async () => {
  const storage = memoryStorage({ "library-folder": FOLDER_A });
  const posted = [];
  const songs = [
    { ...reviewedSong, id: "c1", title: "單簧管曲" },  // no instrument: Clarinet 3, as before instruments
    { ...reviewedSong, id: "v1", title: "大提琴曲", instrument: "cello" },
  ];
  const folders = {
    folders: [
      { id: FOLDER_A, name: "合奏 A", createdAt: "2026-12-03T00:00:00+00:00" },
      { id: FOLDER_B, name: "弦樂", createdAt: "2026-12-03T00:00:01+00:00", instrument: "cello" },
    ],
    assignments: { c1: FOLDER_A, v1: FOLDER_B },
  };
  const library = await renderLibrary({
    storage,
    handleRequest: async (url, options) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs, canWrite: true, folders });
      if (target === "/api/import") {
        posted.push({ target, instrument: options.body.get("instrument"), folderId: options.body.get("folderId") });
        return jsonResponse({ ok: true });
      }
      posted.push({ target, body: JSON.parse(options.body) });
      return jsonResponse(folders);
    },
  });
  await settled();
  const switchButton = (tree, label) => findElement(
    findElement(tree, (node) => node.props?.role === "group" && node.props["aria-label"] === "聲部"),
    (node) => node.type === "button" && node.props.children === label,
  );
  let tree = library.rerender();
  assert.equal(switchButton(tree, "Clarinet 3").props["aria-pressed"], true, "Clarinet 3 is the default");
  assert.equal(folderChip(tree, "合奏 A").props["aria-pressed"], true, "the remembered folder is a Clarinet 3 folder");
  assert.deepEqual(cardTitlesIn(tree), ["單簧管曲"]);
  assert.equal(folderChip(tree, "弦樂"), null, "the cello's folder is not offered");

  switchButton(tree, "大提琴").props.onClick();
  tree = library.rerender();
  assert.equal(switchButton(tree, "大提琴").props["aria-pressed"], true);
  assert.equal(storage.values["library-instrument"], "cello", "the device remembers the instrument");
  assert.equal(folderChip(tree, "全部").props["aria-pressed"], true, "another instrument starts at 全部");
  assert.deepEqual(cardTitlesIn(tree), ["大提琴曲"]);
  assert.ok(folderChip(tree, "弦樂"));
  assert.equal(folderChip(tree, "合奏 A"), null);
  assert.ok(findByText(folderChip(tree, "全部"), 1), "the counts are the cello's");

  // Importing adds a cello song, and the dialog says so.
  findElement(tree, (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
  tree = library.rerender();
  const dialog = findElement(tree, (node) => node.type === "form" && node.props.className === "import-modal");
  assert.ok(findByText(dialog, "匯入大提琴樂譜"));
  assert.ok(findElement(dialog, (node) => node.props?.["aria-label"] === "大提琴分部譜 PDF"));
  const importFolders = findElement(dialog, (node) => node.type === "select" && node.props.id === "cuescore-import-folder");
  assert.deepEqual(findElements(importFolders, (node) => node.type === "option").map((node) => node.props.children), ["未分類", "弦樂"]);
  await dialog.props.onSubmit({ preventDefault() {}, currentTarget: dialog });
  await settled();
  assert.deepEqual(posted.shift(), { target: "/api/import", instrument: "cello", folderId: null });
  assert.ok(findByText(toastNode(library.rerender()), "已加入曲庫，PC 正在辨識大提琴"));

  // A new folder is the cello's too.
  findElement(library.rerender(), (node) => node.type === "button" && node.props.className === "manage-folders-button").props.onClick();
  const createForm = findElement(library.rerender(), (node) => node.type === "form" && node.props.className === "manage-folder-new");
  await createForm.props.onSubmit({ preventDefault() {}, currentTarget: { syntheticFields: [["name", "弦樂 2"]], reset() {} } });
  await settled();
  assert.deepEqual(posted.shift(), { target: "/api/folders/create", body: { name: "弦樂 2", instrument: "cello" } });
  findElement(library.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "關閉").props.onClick();

  // Back to Clarinet 3 from the ⋯ menu's copy of the switch (the phone's): only its songs again, and the menu closes.
  const more = () => findElement(library.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "更多");
  more().props.onClick();
  const menu = findElement(library.rerender(), (node) => node.props?.role === "group" && node.props["aria-label"] === "更多選項");
  assert.ok(menu, "the ⋯ menu opens");
  switchButton(menu, "Clarinet 3").props.onClick();
  tree = library.rerender();
  assert.equal(more().props["aria-expanded"], false, "choosing an instrument closes the menu");
  assert.deepEqual(cardTitlesIn(tree), ["單簧管曲"]);
  assert.equal(storage.values["library-instrument"], "clarinet3");
});

test("instruments: a link to another instrument's song opens it and shows that instrument's library", async () => {
  const songs = [
    { ...reviewedSong, id: "c1", title: "單簧管曲" },
    { ...reviewedSong, id: "v1", title: "大提琴曲", instrument: "cello" },
  ];
  const library = await renderLibrary({
    hash: "#song=v1",
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs, canWrite: true });
      if (target.endsWith("/clarinet3.musicxml")) return textResponse("<score-partwise/>");
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  library.rerender();
  await settledAfterPaint();
  const player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "the linked song opens");
  assert.equal(player.props.data.song.songId, "v1");
  assert.deepEqual([...player.props.otherInstrumentSongIds], ["c1"], "the player knows which songs are another instrument's");
  assert.equal(library.parsedCalls[0].manifest.instrument, "cello");
  player.props.onBack();
  await settled();
  assert.deepEqual(cardTitlesIn(library.rerender()), ["大提琴曲"], "going back shows the cello's library");
});

test("a row says something about its song only while it is processing, failed or waiting for a choice", async () => {
  const songs = [
    { ...reviewedSong, id: "ready", title: "完成曲" },
    { ...reviewedSong, id: "busy", title: "辨識中的曲", status: "recognizing", statusText: "正在辨識第 2 頁", musicXml: null },
    { ...reviewedSong, id: "broken", title: "失敗的曲", status: "error", statusText: "辨識失敗", error: "找不到五線譜", musicXml: null },
    {
      ...reviewedSong, id: "parts", title: "待選聲部的曲", totalMusicXml: "total.musicxml",
      detectedParts: [{ id: "P1", name: "Flute" }, { id: "P2", name: "Clarinet 3" }],
    },
  ];
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse({ songs, canWrite: true }) : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  const row = (title) => findElement(tree, (node) => node.type === "article" && rowTitle(node) === title);
  const notes = (title) => findElements(row(title), (node) => String(node.props?.className ?? "").startsWith("song-row-note"));
  const chipText = (title) => rowChip(row(title)).props.children;

  assert.equal(notes("完成曲").length, 0, "a ready song says nothing besides its title and small line");
  assert.equal(rowChip(row("完成曲")), null, "and has no chip: its status is its group's");
  assert.equal(findElement(row("完成曲"), (node) => node.props?.className === "processing-line"), null);

  assert.equal(chipText("辨識中的曲"), "處理中");
  assert.ok(findByText(row("辨識中的曲"), "正在辨識第 2 頁"), "the progress text");
  assert.ok(findElement(row("辨識中的曲"), (node) => node.props?.className === "processing-line"), "and the progress line");
  assert.equal(openSongButton(row("辨識中的曲")).props.disabled, true, "a song that is not ready cannot be opened");

  assert.equal(chipText("失敗的曲"), "需要處理");
  assert.ok(findByText(row("失敗的曲"), "找不到五線譜"), "the error text");
  assert.ok(findElement(row("失敗的曲"), (node) => String(node.props?.className ?? "").includes("is-error")));
  assert.ok(sheetButton(openSheetByTitle(library, "失敗的曲"), "重新辨識"), "and its sheet offers a retry");
  assert.equal(sheetButton(sheetNodeIn(library.rerender()), "取消辨識"), null);

  const busySheet = openSheetByTitle(library, "辨識中的曲");
  assert.ok(sheetButton(busySheet, "取消辨識"), "a song in progress can be cancelled");
  assert.equal(sheetButton(busySheet, "刪除曲目"), null, "and not deleted meanwhile");
  assert.equal(findElement(busySheet, (node) => node.props?.role === "group"), null, "nor given a practice status");

  assert.equal(notes("待選聲部的曲").length, 1, "a score waits for the choice of its Clarinet 3 part");
  assert.ok(findByText(notes("待選聲部的曲")[0], "請在「⋯」選單選出總譜裡的 Clarinet 3 聲部"));
  const partsSheet = openSheetByTitle(library, "待選聲部的曲");
  assert.ok(findElement(partsSheet, (node) => node.type === "select" && node.props.name === "part-parts"), "the part picker is in the sheet");
});

test("a device that may not write is offered only what can be looked at: the total score PDF", async () => {
  const songs = [
    { ...reviewedSong, id: "plain", title: "無總譜的曲" },
    { ...reviewedSong, id: "scored", title: "有總譜的曲", totalPdf: "total-score.pdf", totalMusicXml: "total.musicxml", detectedParts: [{ id: "P1", name: "Flute" }] },
  ];
  const library = await renderLibrary({
    handleRequest: async (url) => (String(url) === "/api/songs"
      ? jsonResponse({ songs, canWrite: false, folders: syntheticFolders({ plain: FOLDER_A }) })
      : jsonResponse({ ok: true })),
  });
  await settled();
  const tree = library.rerender();
  const row = (title) => findElement(tree, (node) => node.type === "article" && rowTitle(node) === title);
  assert.equal(findElement(row("無總譜的曲"), (node) => node.props?.className === "song-row-more"), null, "nothing to look at: no ⋯ button");
  assert.ok(findElement(row("有總譜的曲"), (node) => node.props?.className === "song-row-more"), "a total score PDF can be looked at");
  assert.ok(findByText(findElement(row("無總譜的曲"), (node) => node.props?.className === "song-row-meta"), "合奏 A · 1 頁"), "the folder is told as text");

  const sheet = openSheetByTitle(library, "有總譜的曲");
  const buttons = findElements(sheet, (node) => node.type === "button").map((node) => node.props.children);
  assert.deepEqual(buttons.filter((label) => label !== "✕"), ["查看總譜 PDF"], "the only item");
  for (const forbidden of ["select", "input"]) assert.equal(findElement(sheet, (node) => node.type === forbidden), null, forbidden);
  assert.equal(findElement(sheet, (node) => node.props?.role === "group"), null, "no practice status");
  sheetButton(sheet, "查看總譜 PDF").props.onClick();
  const viewing = library.rerender();
  assert.equal(sheetNodeIn(viewing), null, "the sheet gives way to the viewer");
  assert.ok(findElement(viewing, (node) => node.type !== undefined && node.props?.pdfUrl === "/library/scored/total-score.pdf"), "which shows that PDF");
});

test("the library opens as cards; 清單 shows the rows, and the device remembers the choice", async () => {
  const storage = memoryStorage({});
  const songs = [
    { ...reviewedSong, id: "s2", title: "Suite - II. Song", createdAt: "2026-02-02T00:00:00+00:00", openingUrl: "/api/songs/s2/opening?v=abc" },
    { ...reviewedSong, id: "s1", title: "Waltz", createdAt: "2026-01-01T00:00:00+00:00", openingUrl: null },
  ];
  const options = { storage, handleRequest: async (url) => (String(url) === "/api/songs" ? jsonResponse({ songs, canWrite: true }) : jsonResponse({ ok: true })) };
  const library = await renderLibrary(options);
  await settled();
  const choice = (tree, label) => findElement(
    findElement(tree, (node) => node.props?.role === "group" && node.props["aria-label"] === "顯示方式"),
    (node) => node.type === "button" && node.props.children === label,
  );
  const article = (tree, id) => findElement(tree, (node) => node.type === "article" && openSongButton(node) && (
    [openSongButton(node).props["aria-label"], rowTitle(node)].includes(id === "s2" ? "Suite - II. Song" : "Waltz")));
  const pictures = (node) => findElements(node, (child) => child.type === "img");

  let tree = library.rerender();
  assert.equal(choice(tree, "卡片").props["aria-pressed"], true, "cards when nothing is remembered");
  assert.equal(choice(tree, "清單").props["aria-pressed"], false);
  const card = article(tree, "s2");
  assert.match(card.props.className, /\bsong-tile\b/);
  assert.equal(rowTitle(card), "Suite", "the piece is the large line");
  assert.equal(openSongButton(card).props["aria-label"], "Suite - II. Song", "but the button has the whole title");
  assert.equal(findElement(card, (node) => node.props?.className === "song-row-meta").props.children, "II. Song · 1 頁");
  assert.deepEqual(pictures(card).map((node) => node.props.src), ["/api/songs/s2/opening?v=abc"]);
  assert.equal(openSongButton(article(tree, "s1")).props["aria-label"], undefined, "a title in one piece names itself");
  assert.equal(pictures(article(tree, "s1")).length, 0, "no page yet: the scene without notes, no broken picture");
  assert.ok(findElement(article(tree, "s1"), (node) => node.props?.className === "song-scene"));
  const colour = card.props.style["--sky"];
  assert.notEqual(colour, article(tree, "s1").props.style["--sky"]);

  // The colours are the song's own: a search that leaves one card does not change them.
  const search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "搜尋曲名");
  search.props.onChange({ currentTarget: { value: "suite" }, nativeEvent: { isComposing: false } });
  assert.equal(article(library.rerender(), "s2").props.style["--sky"], colour);

  choice(library.rerender(), "清單").props.onClick();
  tree = library.rerender();
  assert.equal(storage.values["library-view"], "list");
  const row = article(tree, "s2");
  assert.match(row.props.className, /\bsong-row\b/);
  assert.equal(rowTitle(row), "Suite", "a row splits the title like a card");
  assert.equal(openSongButton(row).props["aria-label"], "Suite - II. Song", "and keeps the whole title as its accessible name");
  assert.equal(findElement(row, (node) => node.props?.className === "song-row-meta").props.children, "II. Song · 1 頁");
  assert.equal(row.props.style, undefined);
  assert.equal(pictures(row).length, 0, "and no picture");

  const again = await renderLibrary(options);
  await settled();
  assert.equal(choice(again.rerender(), "清單").props["aria-pressed"], true, "the next visit starts with the list");
});

test("document.title follows the active song and restores CueScore on back", async () => {
  const xmlText = "<score-partwise version=\"3.1\"/>";
  const titledSong = { ...reviewedSong, id: "titled-1", title: "Sample_March_Bb_Clarinet" };
  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [titledSong], canWrite: true });
      if (target.endsWith(".musicxml")) return textResponse(xmlText);
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  assert.equal(library.document.title, "CueScore", "library view shows CueScore");

  const tree = library.rerender();
  const openTitled = findElements(tree, (node) => node.type === "button" && String(node.props?.className ?? "").includes("song-row-open"))
    .find((node) => node.props.children.props.children === "Sample March");
  assert.ok(openTitled, "found button for titled song");
  openTitled.props.onClick();
  await settledAfterPaint();
  const player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "player opened for titled song");
  assert.equal(library.document.title, "Sample March · Bb Clarinet · CueScore", "player view includes the formatted song title");

  player.props.onBack();
  await settled();
  library.rerender();
  assert.equal(library.document.title, "CueScore", "returning to the library restores CueScore");
});

test("library scroll position is saved when opening a song and restored on return", async () => {
  const xmlText = "<score-partwise version=\"3.1\"/>";
  const library = await renderLibrary({
    handleRequest: async (url) => {
      const target = String(url);
      if (target === "/api/songs") return jsonResponse({ songs: [reviewedSong], canWrite: true });
      if (target.endsWith(".musicxml")) return textResponse(xmlText);
      return jsonResponse({ ok: true });
    },
  });
  await settled();
  library.fakeWindow.scrollY = 480;
  openSongButton(library.rerender()).props.onClick();
  await settledAfterPaint();
  const player = findElement(library.rerender(), (node) => node.type === library.practicePlayerType);
  assert.ok(player, "player opened");

  player.props.onBack();
  await settled();
  library.rerender();
  assert.deepEqual(
    JSON.parse(JSON.stringify(library.scrollCalls)),
    [{ top: 480, behavior: "instant" }],
    "returning to library restores saved scrollY instantaneously",
  );
});

test("invalid and unready #song= hashes show Traditional Chinese feedback and clear the hash", async () => {
  const songs = [
    reviewedSong,
    { ...reviewedSong, id: "queued-1", title: "排隊中的曲子", status: "queued", musicXml: null },
    { ...reviewedSong, id: "error-1", title: "辨識失敗的曲子", status: "error", musicXml: null },
    { ...reviewedSong, id: "cancelled-1", title: "已取消的曲子", status: "cancelled", musicXml: null },
  ];
  const handleRequest = async (url) => (String(url) === "/api/songs" ? jsonResponse({ songs, canWrite: true }) : jsonResponse({ ok: true }));

  const missing = await renderLibrary({ handleRequest, hash: "#song=does-not-exist" });
  await settled();
  let tree = missing.rerender();
  assert.ok(findByText(tree, "找不到這首曲子，可能已被刪除"), "initial missing hash shows Chinese error notice");
  assert.equal(missing.fakeWindow.location.hash, "", "initial missing hash is cleared");

  const queued = await renderLibrary({ handleRequest, hash: "#song=queued-1" });
  await settled();
  tree = queued.rerender();
  assert.ok(findByText(tree, "「排隊中的曲子」尚未完成辨識，暫時無法開啟"), "initial queued hash shows status message");
  assert.equal(queued.fakeWindow.location.hash, "", "initial queued hash is cleared");

  const live = await renderLibrary({ handleRequest });
  await settled();
  live.rerender();
  live.dispatchHashChange("#song=error-1");
  tree = live.rerender();
  assert.ok(findByText(tree, "「辨識失敗的曲子」辨識失敗，暫時無法開啟"), "hashchange to error song shows status message");
  assert.equal(live.fakeWindow.location.hash, "", "hashchange clears invalid hash");

  live.dispatchHashChange("#song=cancelled-1");
  tree = live.rerender();
  assert.ok(findByText(tree, "「已取消的曲子」已取消辨識，暫時無法開啟"), "hashchange to cancelled song shows status message");
  assert.equal(live.fakeWindow.location.hash, "", "hashchange clears cancelled hash");

  live.dispatchHashChange("#song=still-missing");
  tree = live.rerender();
  assert.ok(findByText(tree, "找不到這首曲子，可能已被刪除"), "hashchange to missing song shows Chinese message");
  assert.equal(live.fakeWindow.location.hash, "", "hashchange clears missing hash");
});
