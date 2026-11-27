import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-homr-layout-"));
const output = join(buildDirectory, "homr-layout.mjs");
execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
  fileURLToPath(new URL("../../portable-src/homrLayout.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
]);
const { homrMusicRects } = await import(pathToFileURL(output).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

function staffMap() {
  // Same normalized geometry as server.build_homr_measure_map: the staff is
  // x=100..900, y=280..322 on a 1000x1400 page, with 0.8 staff-height padding.
  // The engraved treble-clef occupies x=110..145, BEFORE the first note.
  return {
    schemaVersion: 1,
    source: "homr-staff-boxes",
    pages: [{ pageIndex: 0, width: 1000, height: 1400 }],
    measures: [
      { pageIndex: 0, sequenceIndex: 0, rect: { x: .1, y: .176, width: .02, height: .078 } },
      { pageIndex: 0, sequenceIndex: 1, rect: { x: .12, y: .176, width: .78, height: .078 } },
    ],
  };
}

const header = (sequenceIndex = 0, overrides = {}) => ({
  sequenceIndex, keyFifths: 0, hasTimeSignature: false, ...overrides,
});

test("the first measure's guide never sweeps through the treble clef, even when its old box is narrower than the clef", () => {
  const map = staffMap();
  const before = structuredClone(map);
  const rects = homrMusicRects(map, [header(), header(1)]);
  for (const progress of [0, .01, .5, 1]) {
    const guideX = (rects[0].rect.x + rects[0].rect.width * progress) * 1000;
    assert.ok(guideX > 145, `guide x=${guideX} crosses the treble-clef prefix`);
  }
  assert.equal(rects.length, 2);
  assert.deepEqual(rects.map((item) => item.sequenceIndex), [0, 1]);
  assert.ok(Math.abs(rects[0].rect.x + rects[0].rect.width - rects[1].rect.x) < 1e-9);
  assert.ok(Math.abs(rects[1].rect.x + rects[1].rect.width - .9) < 1e-9);
  assert.deepEqual(map, before, "loading must not rewrite the saved map");
});

test("reserves inherited key signatures and only an explicitly printed time signature", () => {
  const map = staffMap();
  const plain = homrMusicRects(map, [header(), header(1)])[0].rect.x;
  const key = homrMusicRects(map, [header(0, { keyFifths: -3 }), header(1)])[0].rect.x;
  const time = homrMusicRects(map, [header(0, { keyFifths: -3, hasTimeSignature: true }), header(1)])[0].rect.x;
  assert.ok(plain < key && key < time);
  assert.equal(homrMusicRects(map, [header(0, { keyFifths: 3 }), header(1)])[0].rect.x, key);
});

test("applies the prefix independently at every system and page, including a rest-only first measure", () => {
  const map = staffMap();
  map.pages.push({ pageIndex: 1, width: 500, height: 700 });
  map.measures.push(
    { pageIndex: 0, sequenceIndex: 2, rect: { x: .05, y: .5, width: .9, height: .078 } },
    { pageIndex: 1, sequenceIndex: 3, rect: { x: .2, y: .176, width: .6, height: .078 } },
  );
  const rects = homrMusicRects(map, [header(), header(1), header(2), header(3)]);
  const inset = rects[0].rect.x - .1;
  assert.ok(inset > 0);
  assert.ok(Math.abs(rects[2].rect.x - .05 - inset) < 1e-9);
  assert.ok(Math.abs(rects[3].rect.x - .2 - inset) < 1e-9);
  assert.equal(rects[2].rect.y, .5);
});

test("does not trim other map sources, newer geometry versions, or maps without valid page dimensions", () => {
  for (const overrides of [
    { source: "audiveris-original-pixels" },
    { source: undefined },
    { schemaVersion: 2 },
    { pages: [] },
    { pages: [{ pageIndex: 0, width: 0, height: 1400 }] },
  ]) {
    const map = { ...staffMap(), ...overrides };
    assert.deepEqual(homrMusicRects(map, [header(), header(1)]), map.measures);
  }
});

test("treats a rebuilt homr map as homr, and keeps a multi-measure rest's repeated rectangles identical", () => {
  const map = staffMap();
  map.source = "homr-staff-boxes+multirest-expanded";
  // The rebuild repeats one printed rectangle once per silent measure.
  map.measures.push(
    { pageIndex: 0, sequenceIndex: 2, rect: { x: .12, y: .176, width: .78, height: .078 } },
    { pageIndex: 0, sequenceIndex: 3, rect: { x: .12, y: .176, width: .78, height: .078 } },
  );
  const rects = homrMusicRects(map, [header(), header(1), header(2), header(3)]);
  assert.ok(rects[0].rect.x > .1, "the clef prefix is still reserved");
  assert.deepEqual(rects[2].rect, rects[1].rect);
  assert.deepEqual(rects[3].rect, rects[1].rect);
});

test("groups by the saved bands, so a part that lost its new-page and new-system markers still lines up", () => {
  const map = staffMap();
  map.source = "homr-staff-boxes+multirest-expanded";
  map.pages.push({ pageIndex: 1, width: 1000, height: 1400 });
  map.measures.push(
    { pageIndex: 0, sequenceIndex: 2, rect: { x: .1, y: .5, width: .8, height: .078 } },
    { pageIndex: 1, sequenceIndex: 3, rect: { x: .1, y: .176, width: .8, height: .078 } },
  );
  // Every header claims the first page and the first system, as a rebuilt part
  // that emitted no new-page/new-system markers does.
  const rects = homrMusicRects(map, [header(), header(1), header(2), header(3)]);
  const inset = rects[0].rect.x - .1;
  assert.ok(inset > 0);
  assert.ok(Math.abs(rects[2].rect.x - .1 - inset) < 1e-9, "the second band on page one is inset once");
  assert.ok(Math.abs(rects[3].rect.x - .1 - inset) < 1e-9, "the band on page two is inset too");
  assert.ok(Math.abs(rects[2].rect.x + rects[2].rect.width - .9) < 1e-9, "the band still ends where it did");
});

test("leaves a band alone when no parsed measure matches its first rectangle", () => {
  const map = staffMap();
  assert.deepEqual(homrMusicRects(map, [header(7), header(8)]), map.measures);
});
