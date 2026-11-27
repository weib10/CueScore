import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-measure-widths-"));
const output = join(buildDirectory, "homr-layout.mjs");
execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
  fileURLToPath(new URL("../../portable-src/homrLayout.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
]);
const {
  MULTIREST_SLOT_SQRT, homrMeasureContents, homrMusicRects, homrWeightedRects,
} = await import(pathToFileURL(output).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

function bandMap(rectSpecs, source = "homr-staff-boxes") {
  return {
    schemaVersion: 1,
    source,
    pages: [{ pageIndex: 0, width: 1000, height: 1400 }],
    measures: rectSpecs.map((spec, index) => ({
      pageIndex: spec.pageIndex ?? 0,
      sequenceIndex: index,
      rect: { x: spec.x, y: spec.y ?? .176, width: spec.width, height: spec.height ?? .078 },
    })),
  };
}

const content = (sequenceIndex, slotQuarters, multiRest = false) => ({ sequenceIndex, slotQuarters, multiRest });
const EIGHTHS = [.5, .5, .5, .5, .5, .5, .5, .5];

test("splits a system by 0.5 x even share + 0.5 x sqrt-of-quarters share", () => {
  // s = [sqrt(4), 8*sqrt(.5), MULTIREST_SLOT_SQRT] = [2, 5.656854..., 3].
  const map = bandMap([{ x: .1, width: .2 }, { x: .3, width: .3 }, { x: .6, width: .3 }]);
  const before = structuredClone(map);
  const rects = homrWeightedRects(map, map.measures, [
    content(0, [4]),
    content(1, EIGHTHS),
    content(2, [], true),
  ]);
  assert.ok(Math.abs(rects[0].rect.width - .2084023904181768) < 1e-12);
  assert.ok(Math.abs(rects[1].rect.width - .34566069062122473) < 1e-12);
  assert.ok(Math.abs(rects[2].rect.width - .24593691896059855) < 1e-12);
  assert.ok(Math.abs(rects[0].rect.x - .1) < 1e-12, "left bound kept");
  assert.ok(Math.abs(rects[2].rect.x + rects[2].rect.width - .9) < 1e-9, "right bound kept");
  assert.deepEqual(map, before, "inputs are never mutated");
});

test("caps a slot at 4 quarters and gives empty or zero-duration measures weight 1", () => {
  const map = bandMap([{ x: .1, width: .4 }, { x: .5, width: .4 }]);
  const capped = homrWeightedRects(map, map.measures, [content(0, [16]), content(1, [1])]);
  const whole = homrWeightedRects(map, map.measures, [content(0, [4]), content(1, [1])]);
  assert.ok(Math.abs(capped[0].rect.width - whole[0].rect.width) < 1e-12);
  for (const empty of [content(0, []), content(0, [0])]) {
    const rects = homrWeightedRects(map, map.measures, [empty, content(1, [1])]);
    assert.ok(Math.abs(rects[0].rect.width - rects[1].rect.width) < 1e-12);
  }
});

test("groups identical consecutive rectangles into one printed slot weighing MULTIREST_SLOT_SQRT", () => {
  // An expanded multi-measure rest repeats its marker's rectangle per bar.
  const map = bandMap([
    { x: .1, width: .4 },
    { x: .5, width: .4 },
    { x: .5, width: .4 },
    { x: .5, width: .4 },
  ], "homr-staff-boxes+multirest-expanded");
  const rects = homrWeightedRects(map, map.measures, [
    content(0, [4]), content(1, [4], true), content(2, [4]), content(3, [4]),
  ]);
  assert.equal(rects.length, 4, "every sounding bar keeps its own entry");
  assert.deepEqual(rects[2].rect, rects[1].rect, "the group shares one recomputed rect");
  assert.deepEqual(rects[3].rect, rects[1].rect);
  // Two printed slots: whole note (2) vs multirest constant (3).
  assert.ok(Math.abs(rects[0].rect.width - .8 * (.25 + .5 * 2 / (2 + MULTIREST_SLOT_SQRT))) < 1e-12);
  assert.ok(Math.abs(rects[1].rect.width - .8 * (.25 + .5 * MULTIREST_SLOT_SQRT / (2 + MULTIREST_SLOT_SQRT))) < 1e-12);
});

test("applies after the clef reservation and keeps each system's reserved bounds", () => {
  // Same staff geometry as homr-layout.test.mjs: the clef inset is .0525.
  const map = bandMap([{ x: .1, width: .02 }, { x: .12, width: .78 }]);
  const headers = [
    { sequenceIndex: 0, keyFifths: 0, hasTimeSignature: false },
    { sequenceIndex: 1, keyFifths: 0, hasTimeSignature: false },
  ];
  const rects = homrWeightedRects(map, homrMusicRects(map, headers), [
    content(0, [4]),
    content(1, EIGHTHS),
  ]);
  assert.ok(Math.abs(rects[0].rect.x - .1525) < 1e-9, "still starts after the clef");
  assert.ok(Math.abs(rects[1].rect.x + rects[1].rect.width - .9) < 1e-9, "still ends at the staff's right edge");
  const span = .9 - .1525;
  assert.ok(Math.abs(rects[0].rect.width - span * .3806019374818707) < 1e-9);
  assert.ok(Math.abs(rects[1].rect.width - span * .6193980625181292) < 1e-9);
});

test("degrades to per-measure weights on an old map and leaves unknown sources or content gaps alone", () => {
  const map = bandMap([{ x: .1, width: .2 }, { x: .3, width: .3 }, { x: .6, width: .3 }]);
  const even = homrWeightedRects(map, map.measures, [
    content(0, [1, 1, 1, 1]), content(1, [1, 1, 1, 1]), content(2, [1, 1, 1, 1]),
  ]);
  for (const item of even) assert.ok(Math.abs(item.rect.width - .8 / 3) < 1e-12, "equal content, equal thirds");

  const foreign = { ...map, source: "audiveris-original-pixels" };
  assert.deepEqual(
    homrWeightedRects(foreign, foreign.measures, [content(0, [4]), content(1, [4]), content(2, [4])]),
    foreign.measures,
  );
  assert.deepEqual(
    homrWeightedRects(map, map.measures, [content(0, [4]), content(1, [4])]),
    map.measures,
    "a system missing content for any rectangle keeps its saved split",
  );
});

test("pairs measures with rectangles like attachMeasureIdentities and folds hidden bars into a multirest", () => {
  const measure = (layoutVisible, slotQuarters, multiRest = false) => ({ layoutVisible, slotQuarters, multiRest });
  // One rect per measure: 1:1 even with no width hints anywhere.
  const oneToOne = homrMeasureContents([
    measure(true, [4]), measure(false, EIGHTHS), measure(false, [1], true),
  ], 3);
  assert.deepEqual(oneToOne.map((item) => item.sequenceIndex), [0, 1, 2]);
  assert.deepEqual(oneToOne[1].slotQuarters, EIGHTHS);
  assert.equal(oneToOne[2].multiRest, true);
  // Fewer rects: bars 2 and 3 are hidden, so they fold into rectangle 1.
  const folded = homrMeasureContents([
    measure(true, [4]), measure(true, [4]), measure(false, [4]),
    measure(false, [4]), measure(true, EIGHTHS), measure(true, [1]),
  ], 4);
  assert.equal(folded.length, 4);
  assert.equal(folded[1].multiRest, true, "a rect printing several sounding bars is a multirest");
  assert.equal(folded[2].multiRest, false);
  assert.deepEqual(folded[2].slotQuarters, EIGHTHS);
});
