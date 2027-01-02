import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

// Compile practiceStatus.ts, instruments.ts and libraryFilter.ts for real (type-only imports vanish,
// "./practiceStatus" and "./instruments" resolve to the compiled modules).
async function loadLibraryFilter() {
  const context = vm.createContext({});
  const compile = async (file) => {
    const url = new URL(`../app/${file}`, import.meta.url);
    const javascript = ts.transpileModule(await readFile(url, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: file,
    }).outputText;
    return { url, javascript };
  };
  const practice = await compile("practiceStatus.ts");
  const practiceModule = new vm.SourceTextModule(practice.javascript, { context, identifier: practice.url.href });
  await practiceModule.link(() => { throw new Error("practiceStatus.ts must not import anything"); });
  await practiceModule.evaluate();
  const instruments = await compile("instruments.ts");
  const instrumentsModule = new vm.SourceTextModule(instruments.javascript, { context, identifier: instruments.url.href });
  await instrumentsModule.link(() => { throw new Error("instruments.ts must not import anything at run time"); });
  await instrumentsModule.evaluate();
  const filter = await compile("libraryFilter.ts");
  const filterModule = new vm.SourceTextModule(filter.javascript, { context, identifier: filter.url.href });
  await filterModule.link((specifier) => {
    if (specifier === "./practiceStatus") return practiceModule;
    if (specifier === "./instruments") return instrumentsModule;
    throw new Error(`Unexpected import in libraryFilter.ts: ${specifier}`);
  });
  await filterModule.evaluate();
  return filterModule.namespace;
}

const lib = await loadLibraryFilter();
// Compare through JSON so objects created inside the vm context match plain literals.
const plain = (value) => JSON.parse(JSON.stringify(value));
const ids = (songs) => Array.from(songs, (song) => song.id);

const FOLDER_A = "aaaaaaaaaaaaaaaa";
const FOLDER_B = "bbbbbbbbbbbbbbbb";
const FOLDERS = [
  { id: FOLDER_A, name: "合奏 A", createdAt: "2026-12-03T00:00:00+00:00" },
  { id: FOLDER_B, name: "獨奏", createdAt: "2026-12-03T00:00:01+00:00" },
];

const song = (id, title, practiceStatus, status = "confirmed") => ({ id, title, practiceStatus, status });
const SONGS = [
  song("s1", "Symphonic Dance No.1", "practicing"),
  song("s2", "ＡＢＣ　序曲", "todo"),
  song("s3", "Étude ６", "archived"),
  song("s4", "Waltz in A", "todo"),
  song("s5", "abc march", "practicing"),
];
const ASSIGNMENTS = { s1: FOLDER_A, s2: FOLDER_A, s3: FOLDER_B };
const filter = (overrides = {}) => ({ folder: "all", practice: "all", query: "", ...overrides });

test("normalizeSearch: NFKC, lower case and no whitespace at all", () => {
  assert.equal(lib.normalizeSearch("ＡＢＣ　序 曲\t1"), "abc序曲1");
  assert.equal(lib.normalizeSearch(" Symphonic Dance "), "symphonicdance");
  assert.equal(lib.normalizeSearch("ﬁnale"), "finale");
  assert.equal(lib.normalizeSearch("  \n"), "");
  assert.equal(lib.normalizeSearch(undefined), "");
  assert.equal(lib.normalizeSearch(null), "");
});

test("search matches the title only, ignoring case, full-width forms and spaces", () => {
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "abc" }), ASSIGNMENTS)), ["s2", "s5"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "ＡＢＣ" }), ASSIGNMENTS)), ["s2", "s5"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "symphonic dance no.1" }), ASSIGNMENTS)), ["s1"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "S Y M P" }), ASSIGNMENTS)), ["s1"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "６" }), ASSIGNMENTS)), ["s3"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "6" }), ASSIGNMENTS)), ["s3"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "序曲" }), ASSIGNMENTS)), ["s2"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "nothing" }), ASSIGNMENTS)), []);
});

test("search does not look at the song id, the status or the folder name", () => {
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "s1" }), ASSIGNMENTS)), []);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "confirmed" }), ASSIGNMENTS)), []);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ query: "合奏" }), ASSIGNMENTS)), []);
});

test("an empty or whitespace-only query matches every song", () => {
  assert.equal(lib.filterSongs(SONGS, filter({ query: "" }), ASSIGNMENTS).length, 5);
  assert.equal(lib.filterSongs(SONGS, filter({ query: " 　 " }), ASSIGNMENTS).length, 5);
});

test("a song without a title is matched by nothing but the empty query", () => {
  const untitled = [{ id: "x", status: "confirmed" }];
  assert.deepEqual(ids(lib.filterSongs(untitled, filter(), {})), ["x"]);
  assert.deepEqual(ids(lib.filterSongs(untitled, filter({ query: "a" }), {})), []);
});

test("folder filter: all, unfiled and one folder", () => {
  assert.equal(lib.filterSongs(SONGS, filter({ folder: "all" }), ASSIGNMENTS).length, 5);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "unfiled" }), ASSIGNMENTS)), ["s4", "s5"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_A }), ASSIGNMENTS)), ["s1", "s2"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_B }), ASSIGNMENTS)), ["s3"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "cccccccccccccccc" }), ASSIGNMENTS)), []);
});

test("folder, practice status and search all apply together", () => {
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_A, practice: "todo" }), ASSIGNMENTS)), ["s2"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_A, practice: "practicing", query: "abc" }), ASSIGNMENTS)), []);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "unfiled", practice: "practicing", query: "abc" }), ASSIGNMENTS)), ["s5"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "all", practice: "todo", query: "ABC" }), ASSIGNMENTS)), ["s2"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ practice: "archived" }), ASSIGNMENTS)), ["s3"]);
});

test("a song with no or an unknown practice status counts as to-practice", () => {
  const songs = [song("a", "One", undefined), song("b", "Two", "bogus")];
  assert.deepEqual(ids(lib.filterSongs(songs, filter({ practice: "todo" }), {})), ["a", "b"]);
});

test("stale assignments are harmless: unknown songs are ignored, a missing folder leaves the song unfiled when folders are given", () => {
  const stale = { ...ASSIGNMENTS, "gone-song": FOLDER_A, s4: "dddddddddddddddd" };
  // Without the folder list the stale id is taken at face value: s4 is "in" a folder that is not listed.
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_A }), stale)), ["s1", "s2"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "unfiled" }), stale)), ["s5"]);
  // With it, s4 is unfiled again, so it cannot vanish from every view.
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: "unfiled" }), stale, FOLDERS)), ["s4", "s5"]);
  assert.deepEqual(ids(lib.filterSongs(SONGS, filter({ folder: FOLDER_A }), stale, FOLDERS)), ["s1", "s2"]);
});

test("assignments inherited from Object.prototype are not read as folders", () => {
  const songs = [song("constructor", "Odd id", "todo"), song("toString", "Another", "todo")];
  assert.deepEqual(ids(lib.filterSongs(songs, filter({ folder: "unfiled" }), {})), ["constructor", "toString"]);
});

test("filterSongs does not modify or reorder its input", () => {
  const copy = plain(SONGS);
  lib.filterSongs(SONGS, filter({ folder: FOLDER_A }), ASSIGNMENTS);
  assert.deepEqual(plain(SONGS), copy);
});

test("practiceCounts: split by status within the current folder and search, whatever pill is selected", () => {
  assert.deepEqual(plain(lib.practiceCounts(SONGS, { folder: "all", query: "" }, ASSIGNMENTS)),
    { all: 5, practicing: 2, todo: 2, archived: 1 });
  assert.deepEqual(plain(lib.practiceCounts(SONGS, { folder: FOLDER_A, query: "" }, ASSIGNMENTS)),
    { all: 2, practicing: 1, todo: 1, archived: 0 });
  assert.deepEqual(plain(lib.practiceCounts(SONGS, { folder: "unfiled", query: "" }, ASSIGNMENTS)),
    { all: 2, practicing: 1, todo: 1, archived: 0 });
  assert.deepEqual(plain(lib.practiceCounts(SONGS, { folder: "all", query: "ａｂｃ" }, ASSIGNMENTS)),
    { all: 2, practicing: 1, todo: 1, archived: 0 });
  assert.deepEqual(plain(lib.practiceCounts(SONGS, { folder: FOLDER_B, query: "abc" }, ASSIGNMENTS)),
    { all: 0, practicing: 0, todo: 0, archived: 0 });
});

test("practiceCounts: the pill counts add up to the number of cards each pill shows", () => {
  const scope = { folder: FOLDER_A, query: "" };
  const counts = lib.practiceCounts(SONGS, scope, ASSIGNMENTS);
  for (const practice of ["all", "practicing", "todo", "archived"]) {
    assert.equal(lib.filterSongs(SONGS, { ...scope, practice }, ASSIGNMENTS).length, counts[practice]);
  }
});

test("folderCounts: all, unfiled and each folder (empty folders count 0)", () => {
  assert.deepEqual(plain(lib.folderCounts(SONGS, ASSIGNMENTS, FOLDERS)),
    { all: 5, unfiled: 2, byFolder: { [FOLDER_A]: 2, [FOLDER_B]: 1 } });
  assert.deepEqual(plain(lib.folderCounts([], {}, FOLDERS)),
    { all: 0, unfiled: 0, byFolder: { [FOLDER_A]: 0, [FOLDER_B]: 0 } });
  assert.deepEqual(plain(lib.folderCounts(SONGS, {}, [])), { all: 5, unfiled: 5, byFolder: {} });
});

test("folderCounts: stale assignments (missing song or missing folder) never inflate a count", () => {
  const stale = { ...ASSIGNMENTS, "gone-song": FOLDER_A, s4: "dddddddddddddddd" };
  assert.deepEqual(plain(lib.folderCounts(SONGS, stale, FOLDERS)),
    { all: 5, unfiled: 2, byFolder: { [FOLDER_A]: 2, [FOLDER_B]: 1 } });
});

test("folderCounts: an optional search narrows every count", () => {
  assert.deepEqual(plain(lib.folderCounts(SONGS, ASSIGNMENTS, FOLDERS, "ABC")),
    { all: 2, unfiled: 1, byFolder: { [FOLDER_A]: 1, [FOLDER_B]: 0 } });
});

test("sortSongs: busy songs first, then practicing, to-practice, archived, then the original order", () => {
  const songs = [
    song("a", "A", "archived"),
    song("b", "B", "todo"),
    song("c", "C", "practicing"),
    song("d", "D", "todo", "recognizing"),
    song("e", "E", "archived", "queued"),
    song("f", "F", "practicing"),
    song("g", "G", "todo", "rendering"),
    song("h", "H", "todo"),
  ];
  assert.deepEqual(ids(lib.sortSongs(songs)), ["d", "g", "e", "c", "f", "b", "h", "a"]);
  assert.deepEqual(ids(songs), ["a", "b", "c", "d", "e", "f", "g", "h"], "the input is not reordered");
});

test("sortSongs with a frozen order: a status change moves no card", () => {
  const before = [
    song("a", "A", "practicing"),
    song("b", "B", "todo"),
    song("c", "C", "archived"),
  ];
  const frozen = lib.songOrderIds(lib.sortSongs(before));
  assert.deepEqual(Array.from(frozen), ["a", "b", "c"]);
  const after = [
    song("a", "A", "archived"),
    song("b", "B", "practicing"),
    song("c", "C", "todo"),
  ];
  assert.deepEqual(ids(lib.sortSongs(after, frozen)), ["a", "b", "c"]);
  assert.deepEqual(ids(lib.sortSongs(after)), ["b", "c", "a"], "sorting without the frozen order moves them");
});

test("sortSongs with a frozen order: songs the order lacks are appended, vanished ids are skipped", () => {
  const songs = [
    song("new-todo", "N1", "todo"),
    song("b", "B", "archived"),
    song("new-busy", "N2", "todo", "queued"),
    song("a", "A", "practicing"),
  ];
  // "gone" is in the frozen order but no longer in the list; "a" and "b" swapped places there.
  const result = lib.sortSongs(songs, ["b", "gone", "a"]);
  assert.deepEqual(ids(result), ["b", "a", "new-busy", "new-todo"]);
});

test("sortSongs with an empty frozen order is the full sort of new songs; null is no freeze", () => {
  const songs = [song("a", "A", "archived"), song("b", "B", "practicing")];
  assert.deepEqual(ids(lib.sortSongs(songs, [])), ["b", "a"]);
  assert.deepEqual(ids(lib.sortSongs(songs, null)), ["b", "a"]);
});

test("visibleSongs: filter then sort, and a frozen order holds across a filter change", () => {
  const filtered = lib.visibleSongs(SONGS, filter({ folder: FOLDER_A }), ASSIGNMENTS);
  assert.deepEqual(ids(filtered), ["s1", "s2"]);
  const frozen = lib.songOrderIds(lib.visibleSongs(SONGS, filter(), ASSIGNMENTS));
  assert.deepEqual(Array.from(frozen), ["s1", "s5", "s2", "s4", "s3"]);
  const changed = SONGS.map((s) => (s.id === "s4" ? { ...s, practiceStatus: "practicing" } : s));
  assert.deepEqual(ids(lib.visibleSongs(changed, filter(), ASSIGNMENTS, { frozenOrder: frozen })), frozen);
  assert.deepEqual(ids(lib.visibleSongs(changed, filter(), ASSIGNMENTS)), ["s1", "s4", "s5", "s2", "s3"]);
  assert.deepEqual(
    ids(lib.visibleSongs(changed, filter({ folder: "unfiled" }), ASSIGNMENTS, { frozenOrder: frozen })),
    ["s5", "s4"],
  );
});

test("heldVisibleSongs: a held list keeps a card whose status or folder no longer matches, in place", () => {
  const live = lib.visibleSongs(SONGS, filter({ practice: "practicing" }), ASSIGNMENTS);
  assert.deepEqual(ids(live), ["s1", "s5"]);
  const shownIds = lib.songOrderIds(live);
  // s1 is changed to archived: it no longer matches the 練習中 pill, but stays where it was.
  const changed = SONGS.map((s) => (s.id === "s1" ? { ...s, practiceStatus: "archived" } : s));
  assert.deepEqual(ids(lib.heldVisibleSongs(changed, filter({ practice: "practicing" }), ASSIGNMENTS, { shownIds })), ["s1", "s5"]);
  assert.deepEqual(ids(lib.heldVisibleSongs(changed, filter({ practice: "practicing" }), ASSIGNMENTS)), ["s5"], "null re-filters");
  // Moved out of the viewed folder: still shown until the list is sorted again.
  const inA = lib.songOrderIds(lib.visibleSongs(SONGS, filter({ folder: FOLDER_A }), ASSIGNMENTS));
  const moved = { ...ASSIGNMENTS, s1: FOLDER_B };
  assert.deepEqual(ids(lib.heldVisibleSongs(SONGS, filter({ folder: FOLDER_A }), moved, { shownIds: inA })), ["s1", "s2"]);
});

test("heldVisibleSongs: deleted songs drop out, new matching songs come after the held ones", () => {
  const shownIds = ["s5", "s1", "s4"];
  const songs = [...SONGS.filter((s) => s.id !== "s1"), song("n1", "New", "practicing"), song("n2", "Other", "todo")];
  // n1 and n2 are unfiled and new; s1 was deleted; s2 and s3 never were in the held list and are filed.
  assert.deepEqual(ids(lib.heldVisibleSongs(songs, filter({ folder: "unfiled" }), ASSIGNMENTS, { shownIds })), ["s5", "s4", "n1", "n2"]);
});

test("validFolderSelection: a folder that is gone falls back to all", () => {
  assert.equal(lib.validFolderSelection("all", []), "all");
  assert.equal(lib.validFolderSelection("unfiled", []), "unfiled");
  assert.equal(lib.validFolderSelection(FOLDER_A, FOLDERS), FOLDER_A);
  assert.equal(lib.validFolderSelection(FOLDER_A, [FOLDERS[1]]), "all");
});

test("songFolderId: the song's folder, or null when unfiled or the folder is gone", () => {
  assert.equal(lib.songFolderId("s1", ASSIGNMENTS, FOLDERS), FOLDER_A);
  assert.equal(lib.songFolderId("s4", ASSIGNMENTS, FOLDERS), null);
  assert.equal(lib.songFolderId("s3", ASSIGNMENTS, [FOLDERS[0]]), null);
  assert.equal(lib.songFolderId("toString", ASSIGNMENTS, FOLDERS), null);
});

const fakeStorage = (initial = {}) => {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => (key in values ? values[key] : null),
    setItem: (key, value) => { values[key] = String(value); },
  };
};
const throwingStorage = () => ({
  getItem: () => { throw new Error("blocked"); },
  setItem: () => { throw new Error("blocked"); },
});

test("remembered folder: stored under library-folder and read back", () => {
  assert.equal(lib.FOLDER_STORAGE_KEY, "library-folder");
  const storage = fakeStorage();
  lib.writeRememberedFolder(storage, FOLDER_B);
  assert.deepEqual(storage.values, { "library-folder": FOLDER_B });
  assert.equal(lib.readRememberedFolder(storage, FOLDERS), FOLDER_B);
  lib.writeRememberedFolder(storage, "unfiled");
  assert.equal(lib.readRememberedFolder(storage, FOLDERS), "unfiled");
  lib.writeRememberedFolder(storage, "all");
  assert.equal(lib.readRememberedFolder(storage, FOLDERS), "all");
});

test("remembered folder: nothing stored, or a folder that no longer exists, gives all", () => {
  assert.equal(lib.readRememberedFolder(fakeStorage(), FOLDERS), "all");
  const storage = fakeStorage({ "library-folder": "cccccccccccccccc" });
  assert.equal(lib.readRememberedFolder(storage, FOLDERS), "all");
  assert.equal(lib.readRememberedFolder(fakeStorage({ "library-folder": FOLDER_A }), []), "all");
  assert.equal(lib.readRememberedFolder(fakeStorage({ "library-folder": "" }), FOLDERS), "all");
  // Unfiled needs no folder to exist.
  assert.equal(lib.readRememberedFolder(fakeStorage({ "library-folder": "unfiled" }), []), "unfiled");
});

test("remembered folder: storage that throws or is missing gives all, and writing never throws", () => {
  assert.equal(lib.readRememberedFolder(throwingStorage(), FOLDERS), "all");
  assert.equal(lib.readRememberedFolder(null, FOLDERS), "all");
  assert.equal(lib.readRememberedFolder(undefined, FOLDERS), "all");
  assert.doesNotThrow(() => lib.writeRememberedFolder(throwingStorage(), FOLDER_A));
  assert.doesNotThrow(() => lib.writeRememberedFolder(null, FOLDER_A));
});

test("defaultImportFolderId: the folder being viewed, null for all and unfiled", () => {
  assert.equal(lib.defaultImportFolderId("all"), null);
  assert.equal(lib.defaultImportFolderId("unfiled"), null);
  assert.equal(lib.defaultImportFolderId(FOLDER_A), FOLDER_A);
  assert.equal(lib.defaultImportFolderId(FOLDER_A, FOLDERS), FOLDER_A);
  assert.equal(lib.defaultImportFolderId("cccccccccccccccc", FOLDERS), null);
});

test("normalizeFoldersState: keeps well-formed folders and assignments, drops the rest", () => {
  assert.deepEqual(plain(lib.normalizeFoldersState(undefined)), { folders: [], assignments: {} });
  assert.deepEqual(plain(lib.normalizeFoldersState("nope")), { folders: [], assignments: {} });
  assert.deepEqual(plain(lib.normalizeFoldersState({ folders: "x", assignments: [] })), { folders: [], assignments: {} });
  const state = lib.normalizeFoldersState({
    schemaVersion: 1,
    folders: [
      FOLDERS[0], null, { id: 5, name: "bad" }, { id: FOLDER_B, name: "獨奏" },
      { id: "cccccccccccccccc", name: "弦樂", instrument: "cello" },
      { id: "dddddddddddddddd", name: "怪", instrument: "kazoo" },
    ],
    assignments: { s1: FOLDER_A, s2: 7, s3: "" },
  });
  // A folder without a known instrument is a Clarinet 3 folder, as on the server.
  assert.deepEqual(plain(state), {
    schemaVersion: 1,
    folders: [
      { ...FOLDERS[0], instrument: "clarinet3" },
      { id: FOLDER_B, name: "獨奏", createdAt: "", instrument: "clarinet3" },
      { id: "cccccccccccccccc", name: "弦樂", createdAt: "", instrument: "cello" },
      { id: "dddddddddddddddd", name: "怪", createdAt: "", instrument: "clarinet3" },
    ],
    assignments: { s1: FOLDER_A },
  });
});

test("instrumentSongs and instrumentFolders: one instrument's library, a song without an instrument being Clarinet 3", () => {
  const songs = [
    { id: "c1", title: "單簧管曲" },
    { id: "v1", title: "大提琴曲", instrument: "cello" },
    { id: "c2", title: "另一首", instrument: "clarinet3" },
  ];
  assert.deepEqual(ids(lib.instrumentSongs(songs, "clarinet3")), ["c1", "c2"]);
  assert.deepEqual(ids(lib.instrumentSongs(songs, "cello")), ["v1"]);
  const state = lib.normalizeFoldersState({
    folders: [
      { id: FOLDER_A, name: "合奏", instrument: "clarinet3" },
      { id: "cccccccccccccccc", name: "弦樂", instrument: "cello" },
      { id: FOLDER_B, name: "獨奏" },
    ],
    assignments: { c1: FOLDER_A, v1: "cccccccccccccccc" },
  });
  const cello = lib.instrumentFolders(state, "cello");
  assert.deepEqual(plain(cello.folders.map((folder) => folder.id)), ["cccccccccccccccc"]);
  assert.deepEqual(plain(cello.assignments), plain(state.assignments));
  assert.deepEqual(plain(lib.instrumentFolders(state, "clarinet3").folders.map((folder) => folder.id)), [FOLDER_A, FOLDER_B]);
});

test("songSectionKey: songs being processed form their own group, the rest follow their practice status", () => {
  assert.equal(lib.songSectionKey(song("a", "A", "archived", "recognizing")), "busy");
  assert.equal(lib.songSectionKey(song("a", "A", "practicing", "queued")), "busy");
  assert.equal(lib.songSectionKey(song("a", "A", "practicing", "rendering")), "busy");
  assert.equal(lib.songSectionKey(song("a", "A", "practicing")), "practicing");
  assert.equal(lib.songSectionKey(song("a", "A", undefined)), "todo", "no status counts as 待練");
  assert.equal(lib.songSectionKey(song("a", "A", "archived", "error")), "archived", "a failed song stays with its practice status");
  assert.deepEqual(plain(lib.SONG_SECTION_ORDER), ["busy", "practicing", "todo", "archived"]);
});

const sectionsOf = (sections) => plain(Array.from(sections, (section) => [section.key, ids(section.songs)]));

test("sectionSongs: groups the list in the fixed order, keeps list order inside a group and leaves empty groups out", () => {
  const songs = [
    song("a", "A", "archived"),
    song("b", "B", "todo"),
    song("c", "C", "practicing"),
    song("d", "D", "todo", "recognizing"),
    song("e", "E", "practicing"),
  ];
  assert.deepEqual(sectionsOf(lib.sectionSongs(songs)), [
    ["busy", ["d"]], ["practicing", ["c", "e"]], ["todo", ["b"]], ["archived", ["a"]],
  ]);
  assert.deepEqual(sectionsOf(lib.sectionSongs(songs.filter((entry) => entry.id !== "a" && entry.id !== "d"), null)), [
    ["practicing", ["c", "e"]], ["todo", ["b"]],
  ]);
  assert.deepEqual(sectionsOf(lib.sectionSongs([])), []);
});

test("sectionSongs: a held row stays in the group it was sorted into, whatever its status is now", () => {
  const before = [song("a", "A", "practicing"), song("b", "B", "practicing"), song("c", "C", "todo"), song("d", "D", "todo", "recognizing")];
  const held = lib.songSectionKeys(before);
  assert.deepEqual(plain(held), { a: "practicing", b: "practicing", c: "todo", d: "busy" });
  // a is archived now, d finished processing, c was moved to 練習中: nothing changes group.
  const now = [song("d", "D", "todo"), song("a", "A", "archived"), song("b", "B", "practicing"), song("c", "C", "practicing")];
  const order = lib.sortSongs(now, lib.songOrderIds(before));
  assert.deepEqual(sectionsOf(lib.sectionSongs(order, held)), [
    ["busy", ["d"]], ["practicing", ["a", "b"]], ["todo", ["c"]],
  ]);
  // Without the held groups the same list regroups by what each song is now.
  assert.deepEqual(sectionsOf(lib.sectionSongs(order)), [
    ["practicing", ["b", "c"]], ["todo", ["d"]], ["archived", ["a"]],
  ]);
});

test("sectionSongs: a song that arrived after the order was held goes to the end of the group its own state gives", () => {
  const before = [song("a", "A", "practicing"), song("b", "B", "todo")];
  const held = lib.songSectionKeys(before);
  const now = [song("a", "A", "practicing"), song("b", "B", "todo"), song("n1", "N1", "todo"), song("n2", "N2", "practicing"), song("n3", "N3", "todo", "queued")];
  const shown = lib.heldVisibleSongs(now, filter(), {}, { shownIds: lib.songOrderIds(before) });
  assert.deepEqual(ids(shown).slice(0, 2), ["a", "b"], "the held rows keep their order, the new ones follow");
  assert.deepEqual(sectionsOf(lib.sectionSongs(shown, held)), [
    ["busy", ["n3"]], ["practicing", ["a", "n2"]], ["todo", ["b", "n1"]],
  ]);
});

test("the view is remembered on the device: cards unless 清單 was chosen, and also when storage is refused", () => {
  const values = {};
  const storage = { getItem: (key) => values[key] ?? null, setItem: (key, value) => { values[key] = value; } };
  assert.equal(lib.readRememberedView(storage), "cards");
  lib.writeRememberedView(storage, "list");
  assert.equal(lib.readRememberedView(storage), "list");
  values[lib.VIEW_STORAGE_KEY] = "tiles";
  assert.equal(lib.readRememberedView(storage), "cards", "a value from another version");
  const refused = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  assert.equal(lib.readRememberedView(refused), "cards");
  assert.doesNotThrow(() => lib.writeRememberedView(refused, "list"));
  assert.equal(lib.readRememberedView(null), "cards");
});

test("addedPlaces: a song's place is the order it was added in, whatever order the list has", () => {
  const added = (id, createdAt) => ({ id, createdAt });
  const songs = [added("b", "2026-02-01"), added("c", "2026-03-01"), added("a", "2026-01-01"), added("b2", "2026-02-01")];
  const places = (list) => Object.fromEntries(lib.addedPlaces(list));
  assert.deepEqual(places(songs), { a: 0, b: 1, b2: 2, c: 3 });
  assert.deepEqual(places([...songs].reverse()), places(songs));
  assert.deepEqual(places([...songs, added("d", "2026-04-01")]), { ...places(songs), d: 4 }, "a new song changes nobody's place");
});


test("a displayed title with spaces finds the original underscore-separated song", () => {
  const songs = [song("target", "Foo_Bar_Bb_Clarinet", "practicing"), song("other", "Other Piece", "todo")];
  assert.deepEqual(ids(lib.filterSongs(songs, filter({ query: "Foo Bar" }), {})), ["target"]);
});


test("the original underscore title and a partial title still find the song", () => {
  const songs = [song("target", "Foo_Bar_Bb_Clarinet", "practicing")];
  for (const query of ["Foo_Bar_Bb_Clarinet", "Bar"]) {
    assert.deepEqual(ids(lib.filterSongs(songs, filter({ query }), {})), ["target"], query);
  }
});


test("the full title shown by the player finds the song", () => {
  const songs = [song("target", "Foo_Bar_Bb_Clarinet", "practicing")];
  assert.deepEqual(ids(lib.filterSongs(songs, filter({ query: "Foo Bar · Bb Clarinet" }), {})), ["target"]);
});

test("recentFirst puts the songs practised here in front, the latest first, and leaves the rest as they were", () => {
  const songs = ["a", "b", "c", "d"].map((id) => ({ id, status: "review", practiceStatus: id === "d" ? "todo" : "practicing" }));
  const playedAt = new Map([["b", 10], ["c", 20], ["d", 30]]);
  assert.deepEqual(ids(lib.recentFirst(songs, playedAt)), ["d", "c", "b", "a"]);
  assert.deepEqual(ids(lib.sortSongs(lib.recentFirst(songs, playedAt))), ["c", "b", "a", "d"], "the groups keep their order");
  assert.deepEqual(ids(lib.recentFirst(songs, new Map())), ["a", "b", "c", "d"]);
});
