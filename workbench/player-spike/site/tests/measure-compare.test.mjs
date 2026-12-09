import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

// Developer mode compares a song's measure rectangles and MusicXML with a baseline copy saved next to them
// (measure-map.before.json, clarinet3.before.musicxml): measureCompare.ts says which measures changed.

async function compile(file, context, modules = {}) {
  const url = new URL(`../app/${file}`, import.meta.url);
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link((specifier) => {
    if (!modules[specifier]) throw new Error(`${file} must not import ${specifier} at run time`);
    return modules[specifier];
  });
  await mod.evaluate();
  return mod;
}

async function load() {
  const context = vm.createContext({});
  const boxes = await compile("measureBoxes.ts", context);
  const compare = await compile("measureCompare.ts", context, { "./measureBoxes": boxes });
  return { ...boxes.namespace, ...compare.namespace };
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const rect = (x, y = .1, width = .2, height = .05) => ({ x, y, width, height });

/** Measure rectangles as the player has them: one per measure unless `shared` lists several ids for one rectangle. */
function rects(list) {
  return list.map(({ n, page = 0, at, shared }) => ({
    printedMeasureId: `measure-${n - 1}`,
    ...(shared ? { printedMeasureIds: shared.map((number) => `measure-${number - 1}`) } : {}),
    printedNumber: n,
    pageIndex: page,
    rect: at,
  }));
}

test("an unchanged rectangle, or one moved by less than the tolerance, is not a change", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.302, .101) }]));
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), []);
});

test("a rectangle moved past the tolerance on any edge is a change", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 3, at: rect(.5) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1, .1, .23) }, { n: 2, at: rect(.3, .12) }, { n: 3, at: rect(.5) }]));
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), [
    { key: "1", number: 1, kind: "moved", id: "measure-0", afterPage: 0, beforePage: 0 },
    { key: "2", number: 2, kind: "moved", id: "measure-1", afterPage: 0, beforePage: 0 },
  ]);
});

test("a measure on another page is a change, whatever its rectangle", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, page: 1, at: rect(.1) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, page: 0, at: rect(.1) }]));
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), [
    { key: "2", number: 2, kind: "page", id: "measure-1", afterPage: 1, beforePage: 0 },
  ]);
});

test("a measure only the new map has is added, one only the baseline has is removed", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 3, at: rect(.5) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 4, page: 1, at: rect(.7) }]));
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), [
    { key: "3", number: 3, kind: "added", id: "measure-2", afterPage: 0 },
    { key: "4", number: 4, kind: "removed", beforePage: 1 },
  ]);
});

test("measures sharing a rectangle are compared one by one: only the one whose rectangle changed is marked", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  // The baseline drew 3 inside 2's rectangle (a two-bar rest); now 3 has its own.
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 3, at: rect(.5) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3), shared: [2, 3] }]));
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), [
    { key: "3", number: 3, kind: "moved", id: "measure-2", afterPage: 0, beforePage: 0 },
  ]);
  // The same rectangle shared by the same measures on both sides is no change.
  const same = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3), shared: [2, 3] }]));
  assert.deepEqual(plain(compareMeasureBoxes(same, before)), []);
});

test("a number printed twice is matched by its occurrence, not mixed up with the first", async () => {
  const { measureBoxes, compareMeasureBoxes } = await load();
  const numbers = { "measure-0": 1, "measure-1": 1 };
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }]), numbers);
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.5) }]), numbers);
  assert.deepEqual(plain(compareMeasureBoxes(after, before)), [
    { key: "1#2", number: 1, kind: "moved", id: "measure-1", afterPage: 0, beforePage: 0 },
  ]);
});

test("changed measures are listed as ranges of consecutive numbers, each jumping to its first measure", async () => {
  const { changeRanges } = await load();
  const change = (number, extra = {}) => ({ key: String(number), number, kind: "moved", afterPage: 0, beforePage: 0, ...extra });
  const ranges = changeRanges([change(15), change(12), change(13), change(14), change(47), change(3, { kind: "removed" })]);
  assert.deepEqual(plain(ranges.map(({ label, keys, first }) => ({ label, keys, first: first.key }))), [
    { label: "3", keys: ["3"], first: "3" },
    { label: "12–15", keys: ["12", "13", "14", "15"], first: "12" },
    { label: "47", keys: ["47"], first: "47" },
  ]);
  assert.deepEqual(plain(changeRanges([])), []);
});

test("the MusicXML comparison lists measures whose serialized content differs, ignoring layout whitespace", async () => {
  const { compareMusicXml } = await load();
  const measure = (number, body) => `<measure number="${number}">\n  ${body}\n</measure>`;
  const score = (...measures) => `<?xml version="1.0"?>\n<score-partwise><part-list/><part id="P1">\n${measures.join("\n")}\n</part></score-partwise>`;
  const note = (step) => `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration></note>`;
  const before = score(measure(1, note("C")), measure(2, note("D")), measure(3, note("E")), measure(4, note("F")));
  const after = score(
    `<measure number="1">${note("C")}</measure>`, // same content, other whitespace
    measure(2, note("G")),
    measure(3, note("E")),
    measure(5, note("A")),
  );
  assert.deepEqual(plain(compareMusicXml(after, before)), [
    { key: "2", number: 2, kind: "changed" },
    { key: "4", number: 4, kind: "removed" },
    { key: "5", number: 5, kind: "added" },
  ]);
  assert.deepEqual(plain(compareMusicXml(before, before)), []);
});

test("only the first part is compared, and a repeated measure number is matched by occurrence", async () => {
  const { compareMusicXml } = await load();
  // <part-list> and <measure-style> are other elements, not a part or a measure.
  const before = '<score-partwise><part-list><measure number="9"><x/></measure></part-list>'
    + '<part id="P1"><measure number="1"><a/></measure><measure number="1"><b/><measure-style/></measure></part>'
    + '<part id="P2"><measure number="1"><z/></measure></part></score-partwise>';
  const after = '<score-partwise><part id="P1"><measure number="1"><a/></measure><measure number="1"><c/><measure-style/></measure></part>'
    + '<part id="P2"><measure number="1"><y/></measure></part></score-partwise>';
  assert.deepEqual(plain(compareMusicXml(after, before)), [{ key: "1#2", number: 1, kind: "changed" }]);
});

test("the boxes drawn for each view: the baseline's dashed, the current ones solid, changed ones marked on both", async () => {
  const { measureBoxes, compareMeasureBoxes, compareBoxLayers } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 3, at: rect(.5) }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3), shared: [2, 3] }]));
  const changes = compareMeasureBoxes(after, before);
  const summary = (layers) => plain(layers).map(({ side, boxes }) => [side, boxes.map((box) => `${box.label}${box.changed ? "*" : ""}`)]);
  assert.deepEqual(summary(compareBoxLayers(after, before, changes, "after")), [["after", ["1", "2", "3*"]]]);
  assert.deepEqual(summary(compareBoxLayers(after, before, changes, "before")), [["before", ["1", "2–3*"]]]);
  assert.deepEqual(summary(compareBoxLayers(after, before, changes, "both")), [["before", ["1", "2–3*"]], ["after", ["1", "2", "3*"]]]);
  // Without a baseline there is only the current set, unmarked.
  assert.deepEqual(summary(compareBoxLayers(after, null, [], "both")), [["after", ["1", "2", "3"]]]);
});

test("a change jumps to its measure in the score shown now, or to the first measure on the page the baseline had it", async () => {
  const { measureBoxes, jumpTarget } = await load();
  const after = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, page: 1, at: rect(.1) }, { n: 3, page: 1, at: rect(.3), shared: [3, 4] }]));
  const before = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 5, page: 1, at: rect(.5) }, { n: 9, page: 4, at: rect(.5) }]));
  assert.equal(jumpTarget({ key: "4", number: 4, kind: "changed" }, after, before), "measure-3");
  assert.equal(jumpTarget({ key: "5", number: 5, kind: "removed", beforePage: 1 }, after, before), "measure-1");
  assert.equal(jumpTarget({ key: "9", number: 9, kind: "removed", beforePage: 4 }, after, before), null);
  assert.equal(jumpTarget({ key: "7", number: 7, kind: "changed" }, after, before), null);
});

test("printed numbers come from the first time the timeline plays each measure", async () => {
  const { printedNumbers } = await load();
  assert.deepEqual(plain(printedNumbers([
    { printedMeasureId: "measure-0", printedNumber: 1 },
    { printedMeasureId: "measure-1", printedNumber: 2 },
    { printedMeasureId: "measure-0", printedNumber: 1 },
  ])), { "measure-0": 1, "measure-1": 2 });
});

// How the XML list numbers a measure is how the player does: songParser.ts takes the trimmed number attribute as the
// label, or the measure's 1-based position when there is none, and Number(label) as the number when that is finite
// (the position otherwise). The box keys (measureBoxes.ts) are those numbers, with "#2"… for one that comes again.
const part = (...measures) => `<score-partwise><part-list/><part id="P1">${measures.join("")}</part></score-partwise>`;

test("a measure without a usable number attribute is numbered the way the player numbers it", async () => {
  const { compareMusicXml } = await load();
  const written = ["", ' number=""', ' number="X3"', ' number="12a"', ' number=" 7 "', ' number="0x10"', " number='9'"];
  const after = part(...written.map((attributes, index) => `<measure${attributes}><a${index}/></measure>`));
  const before = part(...written.map((attributes, index) => `<measure${attributes}><b${index}/></measure>`));
  // Positions 1–4 stand in for the missing, empty and non-numeric ones ("12a" is not a number to Number()).
  assert.deepEqual(plain(compareMusicXml(after, before)).map(({ key, number }) => [key, number]), [
    ["1", 1], ["2", 2], ["3", 3], ["4", 4], ["7", 7], ["9", 9], ["16", 16],
  ]);
});

test("a number that comes again, also by position, gets the occurrence suffix the boxes use", async () => {
  const { compareMusicXml } = await load();
  // The unnumbered second measure is number 2; the one written "2" after it is the second 2.
  const after = part('<measure number="1"><a/></measure>', "<measure><a/></measure>", '<measure number="2"><a/></measure>');
  const before = part('<measure number="1"><b/></measure>', "<measure><b/></measure>", '<measure number="2"><b/></measure>');
  assert.deepEqual(plain(compareMusicXml(after, before)).map(({ key, number }) => [key, number]), [["1", 1], ["2", 2], ["2#2", 2]]);
});

test("a changed measure with a non-numeric number attribute jumps to the box with the same printed number", async () => {
  const { measureBoxes, compareMusicXml, jumpTarget } = await load();
  const boxes = measureBoxes(rects([{ n: 1, at: rect(.1) }, { n: 2, at: rect(.3) }, { n: 3, at: rect(.5) }]));
  const after = part('<measure number="1"><a/></measure>', '<measure number="X"><a/></measure>', '<measure number="3"><a/></measure>');
  const before = part('<measure number="1"><a/></measure>', '<measure number="X"><b/></measure>', '<measure number="3"><a/></measure>');
  const [change] = plain(compareMusicXml(after, before));
  assert.deepEqual(change, { key: "2", number: 2, kind: "changed" });
  assert.equal(jumpTarget(change, boxes, null), "measure-1");
});

test("a self-closing measure is an empty measure and does not swallow the one after it", async () => {
  const { compareMusicXml } = await load();
  const after = part('<measure number="5"/>', '<measure number="6"><a/></measure>', '<measure number="7" />', '<measure number="8"><a/></measure>');
  // Same measures, written with other whitespace (and one self-closing measure written open and shut): nothing changed.
  assert.deepEqual(plain(compareMusicXml(after, part('<measure number="5"></measure>', '<measure number="6"> <a/> </measure>', '<measure number="7"/>', '<measure number="8"><a/></measure>'))), []);
  // 6 and 8 are still measures of their own: one is changed, one is only in the baseline.
  assert.deepEqual(plain(compareMusicXml(after, part('<measure number="5"/>', '<measure number="6"><b/></measure>', '<measure number="7"/>'))), [
    { key: "6", number: 6, kind: "changed" },
    { key: "8", number: 8, kind: "added" },
  ]);
  // A self-closing measure that gained notes is changed, and its neighbour is not.
  assert.deepEqual(plain(compareMusicXml(after, part('<measure number="5"><n/></measure>', '<measure number="6"><a/></measure>', '<measure number="7"/>', '<measure number="8"><a/></measure>'))), [
    { key: "5", number: 5, kind: "changed" },
  ]);
});

test("no number or label made from a MusicXML comparison is NaN, and the ranges stay in order", async () => {
  const { compareMusicXml, changeRanges } = await load();
  const after = part("<measure><a/></measure>", '<measure number="X2"><a/></measure>', '<measure number=""/>', '<measure number="4"><a/></measure>', '<measure number="a"><a/></measure>');
  const before = part("<measure><b/></measure>", '<measure number="X2"><b/></measure>', '<measure number="3"><b/></measure>');
  const changes = compareMusicXml(after, before);
  const ranges = changeRanges(changes);
  for (const change of changes) assert.ok(!Number.isNaN(change.number) && !change.key.includes("NaN"), `${change.key} / ${change.number}`);
  for (const range of ranges) assert.ok(!range.label.includes("NaN") && range.keys.every((key) => !key.includes("NaN")), range.label);
  assert.deepEqual(plain(changes).map(({ key, number }) => [key, number]), [["1", 1], ["2", 2], ["3", 3], ["4", 4], ["5", 5]]);
  assert.deepEqual(plain(ranges.map((range) => range.label)), ["1–5"]);
});
