import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

// Developer mode draws every measure's rectangle on the original page (measureBoxes.ts): one box per
// rectangle the player uses, labelled with its measure number, or the range when measures share it.

async function loadBoxes() {
  const url = new URL("../app/measureBoxes.ts", import.meta.url);
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "measureBoxes.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context: vm.createContext({}), identifier: url.href });
  await mod.link(() => { throw new Error("measureBoxes.ts must not import anything at run time"); });
  await mod.evaluate();
  return mod.namespace;
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const rect = (x, y = .1, width = .2, height = .05) => ({ x, y, width, height });

test("one box per rectangle, labelled with its measure number", async () => {
  const { measureBoxes } = await loadBoxes();
  const boxes = measureBoxes([
    { printedMeasureId: "measure-0", printedNumber: 1, pageIndex: 0, rect: rect(.1) },
    { printedMeasureId: "measure-1", printedMeasureIds: ["measure-1"], printedNumber: 2, pageIndex: 0, rect: rect(.3) },
  ]);
  assert.deepEqual(plain(boxes), [
    { key: "1", ids: ["measure-0"], numbers: [1], keys: ["1"], label: "1", pageIndex: 0, rect: rect(.1) },
    { key: "2", ids: ["measure-1"], numbers: [2], keys: ["2"], label: "2", pageIndex: 0, rect: rect(.3) },
  ]);
});

test("measures sharing one rectangle (a multi-measure rest) are one box labelled with the range", async () => {
  const { measureBoxes } = await loadBoxes();
  const ids = ["measure-11", "measure-12", "measure-13", "measure-14"];
  const numbers = { "measure-11": 12, "measure-12": 13, "measure-13": 14, "measure-14": 15 };
  const [box] = measureBoxes([{ printedMeasureId: ids[0], printedMeasureIds: ids, printedNumber: 12, pageIndex: 1, rect: rect(.5) }], numbers);
  assert.equal(box.label, "12–15");
  assert.deepEqual(plain(box.numbers), [12, 13, 14, 15]);
  assert.deepEqual(plain(box.keys), ["12", "13", "14", "15"]);
  assert.equal(box.pageIndex, 1);
});

test("a measure missing from the number table counts on from the box's first number", async () => {
  const { measureBoxes } = await loadBoxes();
  const [box] = measureBoxes([{ printedMeasureId: "a", printedMeasureIds: ["a", "b", "c"], printedNumber: 7, pageIndex: 0, rect: rect(.1) }]);
  assert.equal(box.label, "7–9");
});

test("a measure number printed twice keeps both measures apart", async () => {
  const { measureBoxes } = await loadBoxes();
  const boxes = measureBoxes([
    { printedMeasureId: "measure-0", printedNumber: 1, pageIndex: 0, rect: rect(.1) },
    { printedMeasureId: "measure-1", printedNumber: 1, pageIndex: 0, rect: rect(.3) },
  ]);
  assert.deepEqual(boxes.map((box) => box.key), ["1", "1#2"]);
  assert.deepEqual(boxes.map((box) => box.label), ["1", "1"]);
});

test("loop marks follow a repeat jump and exclude the unplayed first ending", async () => {
  const { scoreLoopMarks, loopMeasureAttributes } = await loadBoxes();
  const timeline = ["m1", "m2", "m3", "first-ending", "m2", "m3", "second-ending", "m6"].map(
    (printedMeasureId, index) => ({ printedMeasureId, startBeat: index * 4, endBeat: (index + 1) * 4 }),
  );

  const repeatJump = scoreLoopMarks(timeline, 12, 20);
  assert.equal(repeatJump.startId, "first-ending");
  assert.equal(repeatJump.endId, "m2");
  assert.deepEqual([...repeatJump.rangeIds], ["first-ending", "m2"]);
  assert.equal(loopMeasureAttributes(repeatJump, ["m1"])["data-loop-range"], undefined);

  const secondPass = scoreLoopMarks(timeline, 16, 28);
  assert.deepEqual([...secondPass.rangeIds], ["m2", "m3", "second-ending"]);
  assert.deepEqual(plain(loopMeasureAttributes(secondPass, ["first-ending"])), {});
  assert.deepEqual(plain(loopMeasureAttributes(secondPass, ["first", "m2", "m3"])), {
    "data-loop-start": "A", "data-loop-range": "true",
  });
  assert.deepEqual(plain(loopMeasureAttributes(secondPass, ["second-ending"])), {
    "data-loop-end": "B", "data-loop-range": "true",
  });
});

test("a range of measure numbers reads first–last", async () => {
  const { rangeLabel } = await loadBoxes();
  assert.equal(rangeLabel(12, 12), "12");
  assert.equal(rangeLabel(12, 15), "12–15");
});

test("measureLabel formats pickup measure 0 as 弱起小節 and positive numbers as 第 N 小節", async () => {
  const { measureLabel } = await loadBoxes();
  assert.equal(measureLabel(0), "弱起小節");
  assert.equal(measureLabel(1), "第 1 小節");
  assert.equal(measureLabel(12), "第 12 小節");
});

test("a measure's place tells its letters how much of the page is on either side, in its own widths", async () => {
  const { measureBoxStyle } = await loadBoxes();
  const style = measureBoxStyle({ x: .25, y: .5, width: .125, height: .1 });
  assert.equal(style.left, "25%");
  assert.equal(style.width, "12.5%");
  assert.equal(style["--page-before"], "200%");
  assert.equal(style["--page-after"], "500%");
  // At the very edge, over it by a rounding error, or with no width: nothing is left on that side.
  assert.equal(measureBoxStyle({ x: 0, y: 0, width: .5, height: .1 })["--page-before"], "0%");
  assert.equal(measureBoxStyle({ x: .9, y: 0, width: .1001, height: .1 })["--page-after"], "0%");
  assert.equal(measureBoxStyle({ x: .5, y: 0, width: 0, height: .1 })["--page-before"], "0%");
});
