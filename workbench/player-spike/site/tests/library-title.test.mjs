import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const filterUrl = new URL("../app/libraryFilter.ts", import.meta.url);

async function loadTitleHelpers() {
  const source = await readFile(filterUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "libraryFilter.ts",
  }).outputText;
  const context = vm.createContext({});
  const emptyMod = (exports) => new vm.SyntheticModule(Object.keys(exports), function init() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
  const deps = new Map([
    ["./instruments", emptyMod({ parseInstrumentId: (s) => s ?? "clarinet3" })],
    ["./practiceStatus", emptyMod({ normalizePracticeStatus: (s) => s, practiceStatusRank: () => 0 })],
  ]);
  const mod = new vm.SourceTextModule(javascript, { context, identifier: filterUrl.href });
  await mod.link((specifier) => {
    const dep = deps.get(specifier);
    if (!dep) throw new Error(`Unexpected import: ${specifier}`);
    return dep;
  });
  await mod.evaluate();
  return {
    splitTitle: (title) => Array.from(mod.namespace.splitTitle(title)),
    formatDisplayTitle: (title) => mod.namespace.formatDisplayTitle(title),
    filterSongs: (...args) => mod.namespace.filterSongs(...args),
  };
}

test("splitTitle replaces underscores and splits common part suffixes", async () => {
  const { splitTitle } = await loadTitleHelpers();

  assert.deepEqual(splitTitle("Sample_March_Bb_Clarinet"), ["Sample March", "Bb Clarinet"]);
  assert.deepEqual(splitTitle("Sample_March-Bb-Clarinet-3"), ["Sample March", "Bb Clarinet 3"]);
  assert.deepEqual(splitTitle("Sample_March_B♭_Clarinet_2"), ["Sample March", "B♭ Clarinet 2"]);
  assert.deepEqual(splitTitle("Sample_March_Clarinet_1"), ["Sample March", "Clarinet 1"]);
  assert.deepEqual(splitTitle("Sample_March_Clarinet"), ["Sample March", "Clarinet"]);
  assert.deepEqual(splitTitle("Example_Piece_CL3"), ["Example Piece", "CL3"]);
  assert.deepEqual(splitTitle("Example_Piece_CL_3"), ["Example Piece", "CL 3"]);
  assert.deepEqual(splitTitle("Example_Piece_cl2"), ["Example Piece", "cl2"]);
  assert.deepEqual(splitTitle("Test_Polka_STRQ_vc"), ["Test Polka", "STRQ vc"]);
  assert.deepEqual(splitTitle("Test_Sonata_Cello"), ["Test Sonata", "Cello"]);
  assert.deepEqual(splitTitle("Test_Sonata_vc"), ["Test Sonata", "vc"]);
  assert.deepEqual(splitTitle("Sample_Waltz_Ce"), ["Sample Waltz", "Ce"]);
  assert.deepEqual(splitTitle("Sample_Waltz-Ce"), ["Sample Waltz", "Ce"]);
  assert.deepEqual(splitTitle("Sample Waltz Ce"), ["Sample Waltz", "Ce"]);
  assert.deepEqual(splitTitle("Test_Polka_STRQ_Ce"), ["Test Polka", "STRQ Ce"]);
  assert.deepEqual(splitTitle("Grace"), ["Grace", null]);
  assert.deepEqual(splitTitle("Piece_in_Pace"), ["Piece in Pace", null]);
  assert.deepEqual(splitTitle("Simple_Underscore_Title"), ["Simple Underscore Title", null]);
});

test("splitTitle handles dash and parenthetical subtitles and preserves clean titles", async () => {
  const { splitTitle } = await loadTitleHelpers();

  assert.deepEqual(splitTitle("Suite - II. Song"), ["Suite", "II. Song"]);
  assert.deepEqual(splitTitle("My_Suite - II. Song_1"), ["My Suite", "II. Song 1"]);
  assert.deepEqual(splitTitle("Suite (2nd Part)"), ["Suite", "(2nd Part)"]);
  assert.deepEqual(splitTitle("My_Suite (2nd Part)"), ["My Suite", "(2nd Part)"]);
  assert.deepEqual(splitTitle("月光奏鳴曲"), ["月光奏鳴曲", null]);
  assert.deepEqual(splitTitle("Classic Waltz"), ["Classic Waltz", null]);
  assert.deepEqual(splitTitle("Clarinet Concerto"), ["Clarinet Concerto", null]);
  assert.deepEqual(splitTitle("Classic_Waltz"), ["Classic Waltz", null]);
});

test("formatDisplayTitle joins split title parts with middle dot", async () => {
  const { formatDisplayTitle } = await loadTitleHelpers();

  assert.equal(formatDisplayTitle("Sample_March_Bb_Clarinet"), "Sample March · Bb Clarinet");
  assert.equal(formatDisplayTitle("Suite - II. Song"), "Suite · II. Song");
  assert.equal(formatDisplayTitle("Simple_Underscore_Title"), "Simple Underscore Title");
  assert.equal(formatDisplayTitle("月光奏鳴曲"), "月光奏鳴曲");
});

test("filterSongs matches formatted display title as well as raw underscore title", async () => {
  const { filterSongs } = await loadTitleHelpers();
  const songs = [
    { id: "a", title: "Sample_Canon_in_D_Bb_Clarinet", practiceStatus: "practicing" },
    { id: "b", title: "Other_Piece", practiceStatus: "practicing" },
  ];
  const baseFilter = { folder: "all", practice: "all", query: "" };

  assert.deepEqual(filterSongs(songs, { ...baseFilter, query: "Sample Canon in D" }, {}).map((s) => s.id), ["a"]);
  assert.deepEqual(filterSongs(songs, { ...baseFilter, query: "Sample_Canon_in_D" }, {}).map((s) => s.id), ["a"]);
  assert.deepEqual(filterSongs(songs, { ...baseFilter, query: "Sample Canon in D · Bb Clarinet" }, {}).map((s) => s.id), ["a"]);
});
