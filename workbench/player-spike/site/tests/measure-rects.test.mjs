import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-measure-rects-"));
const output = join(buildDirectory, "song-parser.mjs");
execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
  fileURLToPath(new URL("../../portable-src/songParser.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
]);
const { attachMeasureIdentities } = await import(pathToFileURL(output).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

const measures = (count, isVisible) => Array.from({ length: count }, (unused, index) => ({
  printedMeasureId: `measure-${index}`,
  printedNumber: index + 1,
  layoutVisible: isVisible(index),
}));
const rects = (count, pageOf = () => 0) => Array.from({ length: count }, (unused, index) => ({
  pageIndex: pageOf(index),
  sequenceIndex: index,
  rect: { x: index % 10 * .09, y: .1, width: .09, height: .05 },
}));

test("a part rebuilt without MusicXML width hints still gets one rectangle per measure", () => {
  // Four Winds after its 2026-08-30 rebuild: 169 rectangles, 169 measures and
  // not a single width attribute. Grouping by the hint alone collapsed the
  // whole piece into the first rectangle.
  const attached = attachMeasureIdentities(
    measures(169, (index) => index === 0),
    rects(169, (index) => (index < 79 ? 0 : 1)),
  );
  assert.equal(attached.length, 169);
  assert.ok(attached.every((item) => item.printedMeasureIds.length === 1));
  assert.equal(attached[168].pageIndex, 1);
  assert.deepEqual(attached.map((item) => item.printedNumber).slice(0, 3), [1, 2, 3]);
});

test("hidden measures still share the one rectangle their multi-measure rest prints", () => {
  const attached = attachMeasureIdentities(
    measures(6, (index) => index !== 2 && index !== 3),
    rects(4),
  );
  assert.equal(attached.length, 4);
  assert.deepEqual(attached[1].printedMeasureIds, ["measure-1", "measure-2", "measure-3"]);
  assert.deepEqual(attached[0].printedMeasureIds, ["measure-0"]);
});

test("a map that runs out of rectangles drops the rest instead of stacking them", () => {
  const attached = attachMeasureIdentities(measures(4, () => true), rects(2));
  assert.equal(attached.length, 2);
});

test("the first measure always opens a group, even when nothing is marked visible", () => {
  const attached = attachMeasureIdentities(measures(4, () => false), rects(2));
  assert.equal(attached.length, 1);
  assert.equal(attached[0].printedMeasureIds.length, 4);
});

test("consecutive identical rectangles in a 1:1 map collapse into one hotspot anchored to the first bar", () => {
  // Barline-aligned maps repeat one printed rectangle across every bar of an
  // expanded multi-measure rest; stacking separate buttons would make taps jump
  // to the last bar of the rest instead of the first.
  const shared = { x: .15, y: .1, width: .45, height: .05 };
  const rawRects = [
    { pageIndex: 0, sequenceIndex: 0, rect: shared },
    { pageIndex: 0, sequenceIndex: 1, rect: { ...shared } },
    { pageIndex: 0, sequenceIndex: 2, rect: { ...shared } },
    { pageIndex: 0, sequenceIndex: 3, rect: { x: .6, y: .1, width: .3, height: .05 } },
  ];
  const attached = attachMeasureIdentities(measures(4, () => false), rawRects);
  assert.equal(attached.length, 2);
  assert.equal(attached[0].printedMeasureId, "measure-0");
  assert.equal(attached[0].printedNumber, 1);
  assert.deepEqual(attached[0].printedMeasureIds, ["measure-0", "measure-1", "measure-2"]);
  assert.deepEqual(attached[1].printedMeasureIds, ["measure-3"]);
});
