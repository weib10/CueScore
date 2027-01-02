import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const apiClientSourceUrl = new URL("../app/apiClient.ts", import.meta.url);

// Load the real apiClient into a vm context whose `fetch` records each call and
// answers with whatever the test queues.
async function loadApiClient(globals = {}) {
  const calls = [];
  const replies = [];
  const context = vm.createContext({
    fetch: (url, init) => {
      calls.push({ url, init });
      const reply = replies.shift();
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve(reply);
    },
    ...globals,
  });
  const source = await readFile(apiClientSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "apiClient.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: apiClientSourceUrl.href });
  await mod.link(() => { throw new Error("apiClient.ts must not import anything"); });
  await mod.evaluate();
  return { api: mod.namespace, calls, replies };
}

const jsonReply = (body, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  text: async () => JSON.stringify(body),
});

// Compare through JSON so objects created inside the vm context match plain literals.
const plain = (value) => JSON.parse(JSON.stringify(value));
const JSON_HEADERS = { "Content-Type": "application/json" };

test("exports one function per endpoint and nothing else", async () => {
  const { api } = await loadApiClient();
  assert.deepEqual(Object.keys(api).sort(), [
    "apiErrorMessage",
    "createFolder",
    "deleteFolder",
    "fetchHealth",
    "fetchSongAsset",
    "fetchSongs",
    "postImport",
    "postImportBackground",
    "postPair",
    "postPracticeStatus",
    "postReport",
    "postRetrySong",
    "postSelectPart",
    "postSongAction",
    "postYouTube",
    "renameFolder",
    "reorderFolders",
    "setSongFolder",
  ]);
});

test("fetchSongs: GET /api/songs with cache no-store", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ songs: [], canWrite: true }));
  const result = await api.fetchSongs();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/songs");
  assert.deepEqual(plain(calls[0].init), { cache: "no-store" });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(plain(result.data), { songs: [], canWrite: true });
});

test("the library listing gives up when no answer comes, long before the browser would; what changes something waits", async () => {
  const limits = [];
  const { api, calls, replies } = await loadApiClient({
    AbortSignal: { timeout: (ms) => { limits.push(ms); return { ms }; } },
  });
  replies.push(jsonReply({ songs: [] }), jsonReply({ ok: true }), jsonReply({}));
  await api.fetchSongs();
  assert.deepEqual(limits, [15_000]);
  assert.deepEqual(calls[0].init.signal, { ms: 15_000 });
  await api.postPracticeStatus("song-1", "todo");
  await api.postImport(new FormData(), "clarinet3");
  assert.deepEqual(limits, [15_000], "an import can take minutes, and giving up on a change leaves it unknown");
  assert.equal(calls[1].init.signal, undefined);

  const old = await loadApiClient({ AbortSignal: {} });
  old.replies.push(jsonReply({ songs: [] }));
  assert.equal((await old.api.fetchSongs()).ok, true, "a browser without AbortSignal.timeout still gets its library");
});

test("fetchHealth: GET /api/health with cache no-store", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ ok: true, appVersion: "v1", appCommit: "abc1234" }));
  const result = await api.fetchHealth();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/health");
  assert.deepEqual(plain(calls[0].init), { cache: "no-store" });
  assert.deepEqual(plain(result.data), { ok: true, appVersion: "v1", appCommit: "abc1234" });
});

test("fetchSongs: hands the folders object and foldersError through untouched", async () => {
  const { api, replies } = await loadApiClient();
  const folders = {
    folders: [{ id: "0123456789abcdef", name: "合奏 A", createdAt: "2026-12-03T00:00:00+00:00" }],
    assignments: { aaaaaaaaaaaaaaa1: "0123456789abcdef" },
  };
  replies.push(jsonReply({ songs: [], canWrite: true, folders }));
  const result = await api.fetchSongs();
  assert.deepEqual(plain(result.data.folders), folders);
  assert.equal("foldersError" in result.data, false);

  replies.push(jsonReply({ songs: [], canWrite: true, folders: { folders: [], assignments: {} }, foldersError: "資料夾設定檔損壞" }));
  const broken = await api.fetchSongs();
  assert.deepEqual(plain(broken.data.folders), { folders: [], assignments: {} });
  assert.equal(broken.data.foldersError, "資料夾設定檔損壞");
});

test("postPair: POST /api/pair with a JSON code", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ ok: true }));
  await api.postPair("123456");
  assert.equal(calls[0].url, "/api/pair");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ code: "123456" }),
  });
});

const makeForm = () => {
  const fields = new Map([["title", "Synthetic"]]);
  return { fields, set: (name, value) => fields.set(name, value) };
};

test("postImport: POST /api/import sends the import form as its body, with no headers", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ existing: false }));
  const form = makeForm();
  await api.postImport(form, "clarinet3");
  assert.equal(calls[0].url, "/api/import");
  assert.deepEqual(Object.keys(calls[0].init).sort(), ["body", "method"]);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, form);
});

test("postImport: the instrument is always added to the form, a folderId only when given", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}), jsonReply({}), jsonReply({}));
  const withFolder = makeForm();
  await api.postImport(withFolder, "cello", "0123456789abcdef");
  assert.equal(calls[0].url, "/api/import");
  assert.equal(calls[0].init.body, withFolder);
  assert.deepEqual([...withFolder.fields], [["title", "Synthetic"], ["instrument", "cello"], ["folderId", "0123456789abcdef"]]);
  for (const folderId of [null, undefined]) {
    const form = makeForm();
    await api.postImport(form, "clarinet3", folderId);
    assert.deepEqual([...form.fields], [["title", "Synthetic"], ["instrument", "clarinet3"]]);
  }
});

const SAMPLE_FOLDERS = {
  schemaVersion: 1,
  folders: [{ id: "0123456789abcdef", name: "合奏 A", createdAt: "2026-12-03T00:00:00+00:00", instrument: "clarinet3" }],
  assignments: { "song-1": "0123456789abcdef" },
};

test("createFolder: POST /api/folders/create with a JSON name and instrument, resolving to the folders object", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply(SAMPLE_FOLDERS));
  const result = await api.createFolder("合奏 A", "cello");
  assert.equal(calls[0].url, "/api/folders/create");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: "合奏 A", instrument: "cello" }),
  });
  assert.deepEqual(plain(result.data), SAMPLE_FOLDERS);
});

test("renameFolder: POST /api/folders/<id>/rename with a JSON name", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply(SAMPLE_FOLDERS));
  await api.renameFolder("0123456789abcdef", "獨奏");
  assert.equal(calls[0].url, "/api/folders/0123456789abcdef/rename");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: "獨奏" }),
  });
});

test("deleteFolder: POST /api/folders/<id>/delete with an empty JSON body", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ schemaVersion: 1, folders: [], assignments: {} }));
  await api.deleteFolder("0123456789abcdef");
  assert.equal(calls[0].url, "/api/folders/0123456789abcdef/delete");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
});

test("reorderFolders: POST /api/folders/reorder with one instrument's id list in order", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply(SAMPLE_FOLDERS));
  await api.reorderFolders(["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"], "cello");
  assert.equal(calls[0].url, "/api/folders/reorder");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ids: ["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"], instrument: "cello" }),
  });
});

test("setSongFolder: POST /api/songs/<id>/folder with a folder id, or null for unfiled", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply(SAMPLE_FOLDERS), jsonReply(SAMPLE_FOLDERS));
  await api.setSongFolder("song-1", "0123456789abcdef");
  await api.setSongFolder("song-1", null);
  assert.equal(calls[0].url, "/api/songs/song-1/folder");
  assert.equal(calls[1].url, "/api/songs/song-1/folder");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ folderId: "0123456789abcdef" }),
  });
  assert.equal(calls[1].init.body, JSON.stringify({ folderId: null }));
});

test("folder calls report a failure like the others: ok false, status, and the server's message", async () => {
  const { api, replies } = await loadApiClient();
  replies.push(jsonReply({ error: "資料夾名稱重複" }, { ok: false, status: 400 }));
  const result = await api.createFolder("合奏 A", "clarinet3");
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(api.apiErrorMessage(result, "fallback"), "資料夾名稱重複");
});

test("postPracticeStatus: POST /api/songs/<id>/practice with a JSON status", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}));
  await api.postPracticeStatus("song-1", "practicing");
  assert.equal(calls[0].url, "/api/songs/song-1/practice");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ practiceStatus: "practicing" }),
  });
});

test("postReport: POST /api/songs/<id>/report; without an answer the press counts as not kept, soon enough to press again", async () => {
  const { api, calls, replies } = await loadApiClient({ AbortSignal: { timeout: (ms) => ({ ms }) } });
  replies.push(jsonReply({}));
  const report = { measures: [5, 6], measureIds: ["measure-4", "measure-5"], pass: 1, playing: true, led: "score", bpm: 80, partVolume: 1, backgroundVolume: .7 };
  await api.postReport("song-1", report);
  assert.equal(calls[0].url, "/api/songs/song-1/report");
  assert.deepEqual(plain(calls[0].init), { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(report), signal: { ms: 15_000 } });
});

test("postRetrySong: bare POST /api/songs/<id>/retry-song", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}));
  await api.postRetrySong("song-2");
  assert.equal(calls[0].url, "/api/songs/song-2/retry-song");
  assert.deepEqual(plain(calls[0].init), { method: "POST" });
});

test("postSongAction: bare POST for cancel and delete", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}), jsonReply({}));
  await api.postSongAction("song-3", "cancel");
  await api.postSongAction("song-3", "delete");
  assert.deepEqual(calls.map((call) => call.url), ["/api/songs/song-3/cancel", "/api/songs/song-3/delete"]);
  for (const call of calls) assert.deepEqual(plain(call.init), { method: "POST" });
});

test("postImportBackground: POST /api/songs/<id>/import-background sends the FormData as-is", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}));
  const form = { synthetic: "background-form" };
  await api.postImportBackground("song-4", form);
  assert.equal(calls[0].url, "/api/songs/song-4/import-background");
  assert.deepEqual(Object.keys(calls[0].init).sort(), ["body", "method"]);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, form);
});

test("postSelectPart: POST /api/songs/<id>/select-part with a JSON partId", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({}));
  await api.postSelectPart("song-5", "P3");
  assert.equal(calls[0].url, "/api/songs/song-5/select-part");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ partId: "P3" }),
  });
});

test("postYouTube: POST /api/youtube/<action> sends the payload as JSON", async () => {
  const { api, calls, replies } = await loadApiClient();
  replies.push(jsonReply({ youtubeLibrary: {} }));
  await api.postYouTube("source", { url: "https://example.test/watch?v=abc" });
  assert.equal(calls[0].url, "/api/youtube/source");
  assert.deepEqual(plain(calls[0].init), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ url: "https://example.test/watch?v=abc" }),
  });
});

test("fetchSongAsset: GET with cache no-cache; signal only when given; returns the raw response", async () => {
  const { api, calls, replies } = await loadApiClient();
  const first = jsonReply({});
  const second = jsonReply({});
  replies.push(first, second);
  const signal = { aborted: false };

  assert.equal(await api.fetchSongAsset("/library/song-1/clarinet3.musicxml"), first);
  assert.equal(await api.fetchSongAsset("/library/song-1/measure-map.json", signal), second);

  assert.equal(calls[0].url, "/library/song-1/clarinet3.musicxml");
  assert.deepEqual(Object.keys(calls[0].init), ["cache"]);
  assert.equal(calls[0].init.cache, "no-cache");
  assert.equal(calls[1].url, "/library/song-1/measure-map.json");
  assert.deepEqual(Object.keys(calls[1].init).sort(), ["cache", "signal"]);
  assert.equal(calls[1].init.cache, "no-cache");
  assert.equal(calls[1].init.signal, signal);
});

test("a network failure rejects instead of returning a result", async () => {
  const { api, replies } = await loadApiClient();
  replies.push(new Error("offline"));
  await assert.rejects(api.fetchSongs(), /offline/);
  replies.push(new Error("offline"));
  await assert.rejects(api.postPracticeStatus("song-1", "todo"), /offline/);
});

test("an import whose answer breaks off rejects, whatever the status was; a change that was saved stays saved", async () => {
  for (const status of [200, 500]) {
    const { api, replies } = await loadApiClient({ TypeError });
    replies.push({ ok: status === 200, status, text: async () => { throw new TypeError("network error"); } });
    await assert.rejects(api.postImport(makeForm(), "clarinet3"), /network error/);
  }
  const { api, replies } = await loadApiClient({ TypeError });
  replies.push({ ok: true, status: 200, text: async () => { throw new TypeError("network error"); } });
  assert.equal((await api.postPracticeStatus("song-1", "todo")).ok, true);
});

test("non-2xx: ok/status come from the response and the server's message wins over the fallback", async () => {
  const { api, replies } = await loadApiClient();
  replies.push(jsonReply({ error: "起始頁超過總頁數" }, { ok: false, status: 400 }));
  const result = await api.postImport(makeForm(), "clarinet3");
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(api.apiErrorMessage(result, "新增失敗"), "起始頁超過總頁數");
});

test("non-2xx without a usable body falls back to the caller's message", async () => {
  const { api, replies } = await loadApiClient();
  const cases = [
    { ok: false, status: 502, text: async () => "" },
    { ok: false, status: 502, text: async () => "   " },
    { ok: false, status: 502, text: async () => "<html>Bad Gateway</html>" },
    { ok: false, status: 500, text: async () => { throw new Error("stream broke"); } },
    { ok: false, status: 500, json: async () => { throw new Error("no json"); } },
    { ok: false, status: 500 },
    jsonReply({}, { ok: false, status: 500 }),
    jsonReply({ error: "" }, { ok: false, status: 500 }),
  ];
  for (const reply of cases) {
    replies.push(reply);
    const result = await api.postPair("000000");
    assert.equal(result.ok, false);
    assert.equal(api.apiErrorMessage(result, "無法配對"), "無法配對");
  }
});

test("bodies are read with text() when available, otherwise json()", async () => {
  const { api, replies } = await loadApiClient();
  replies.push({ ok: true, status: 200, json: async () => ({ songs: [] }) });
  assert.deepEqual(plain((await api.fetchSongs()).data), { songs: [] });
  replies.push({ ok: true, status: 200, text: async () => "", json: async () => ({ unused: true }) });
  assert.equal((await api.fetchSongs()).data, null);
});
