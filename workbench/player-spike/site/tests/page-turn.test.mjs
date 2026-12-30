import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { compilePageTurn } from "./playerParts.mjs";

async function loadPageTurn() {
  const context = vm.createContext({});
  return (await compilePageTurn(context)).namespace;
}

const bar = (id, pageIndex, x, y, width, height, extra = {}) => ({
  printedMeasureId: id,
  printedNumber: Number(id.replace(/\D/g, "")) || 1,
  pageIndex,
  rect: { x, y, width, height },
  ...extra,
});

test("canSwipePage enables touch swipe only in unzoomed multi-page whole-page mode", async () => {
  const { canSwipePage } = await loadPageTurn();
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3 }), true);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3, zoom: 100 }), true);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 2, zoom: undefined }), true);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 1, zoom: 100 }), false);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3, zoom: 125 }), false);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3, zoom: 150 }), false);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3, zoom: 75 }), false);
  assert.equal(canSwipePage({ displayMode: "continuous", pageCount: 3, zoom: 100 }), false);
  assert.equal(canSwipePage({ displayMode: "page", pageCount: 3, pageNumber: 1 }), false);
});

test("shouldTrackSwipePointer accepts only primary finger touch, never pen or mouse", async () => {
  const { shouldTrackSwipePointer } = await loadPageTurn();
  assert.equal(shouldTrackSwipePointer({ pointerType: "touch", isPrimary: true }), true);
  assert.equal(shouldTrackSwipePointer({ pointerType: "touch" }), true);
  assert.equal(shouldTrackSwipePointer({ pointerType: "touch", isPrimary: false }), false);
  assert.equal(shouldTrackSwipePointer({ pointerType: "pen", isPrimary: true }), false);
  assert.equal(shouldTrackSwipePointer({ pointerType: "mouse", isPrimary: true }), false);
  assert.equal(shouldTrackSwipePointer({}), false);
});

test("detectPageSwipe classifies horizontal swipes and rejects taps, vertical scrolls, and slow short drags", async () => {
  const { detectPageSwipe } = await loadPageTurn();
  const start = { pointerId: 1, x: 200, y: 300, time: 1000 };

  assert.equal(detectPageSwipe(start, { x: 140, y: 305, time: 1250 }), "next", "left swipe >= 48px turns next");
  assert.equal(detectPageSwipe(start, { x: 260, y: 295, time: 1300 }), "prev", "right swipe >= 48px turns prev");
  assert.equal(detectPageSwipe(start, { x: 152, y: 300, time: 1700 }), "next", "exact boundary 48px / 700ms");

  // Short tap / tiny drift
  assert.equal(detectPageSwipe(start, { x: 196, y: 302, time: 1120 }), null);
  assert.equal(detectPageSwipe(start, { x: 153, y: 300, time: 1200 }), null, "47px is below threshold");

  // Vertical or diagonal scroll (|dx| <= |dy| * 1.4)
  assert.equal(detectPageSwipe(start, { x: 140, y: 360, time: 1200 }), null, "60/60 diagonal rejected");
  assert.equal(detectPageSwipe(start, { x: 100, y: 375, time: 1200 }), null, "100/75 = 1.33 <= 1.4 rejected");
  assert.equal(detectPageSwipe(start, { x: 100, y: 360, time: 1200 }), "next", "100/60 = 1.67 > 1.4 accepted");

  // Duration boundary: slow short drag rejected, long drag > 80px still accepted
  assert.equal(detectPageSwipe(start, { x: 140, y: 300, time: 1800 }), null, "60px over 800ms rejected");
  assert.equal(detectPageSwipe(start, { x: 110, y: 300, time: 1900 }), "next", "90px over 900ms accepted");
  assert.equal(detectPageSwipe(start, { x: 140, y: 300, time: 900 }), null, "negative duration rejected");
});

test("groupMeasuresIntoSystems groups bars on the same staff line and separates systems", async () => {
  const { groupMeasuresIntoSystems, findSystemForMeasure } = await loadPageTurn();
  const measures = [
    bar("m1", 0, 0.08, 0.10, 0.25, 0.08),
    bar("m2", 0, 0.34, 0.11, 0.25, 0.07),
    bar("m3", 0, 0.60, 0.095, 0.28, 0.085),
    bar("m4", 0, 0.08, 0.28, 0.40, 0.08, { printedMeasureIds: ["m4", "m5", "m6"] }),
    bar("m7", 0, 0.50, 0.28, 0.38, 0.08),
    bar("m8", 1, 0.08, 0.12, 0.40, 0.08),
  ];

  const systems = groupMeasuresIntoSystems(measures, 0);
  assert.equal(systems.length, 2);
  assert.equal(systems[0].key, "0:0");
  assert.deepEqual([...systems[0].measureIds], ["m1", "m2", "m3"]);
  assert.ok(systems[0].top <= 0.096 && systems[0].bottom >= 0.179);
  assert.equal(systems[1].key, "0:1");
  assert.deepEqual([...systems[1].measureIds], ["m4", "m5", "m6", "m7"]);

  const hit = findSystemForMeasure(measures, "m5");
  assert.equal(hit?.key, "0:1");
  assert.equal(findSystemForMeasure(measures, "m8")?.key, "1:0");
  assert.equal(findSystemForMeasure(measures, "missing"), null);
});

test("computeVerticalFollowTarget keeps systems in the upper safe zone still and aligns others near 28%", async () => {
  const { computeVerticalFollowTarget } = await loadPageTurn();
  const base = { currentScrollTop: 200, viewTop: 100, viewHeight: 1000, maxScrollTop: 2000 };

  // Safe zone: [0.08, 0.55] => [180, 650] in viewport coords
  assert.equal(computeVerticalFollowTarget({ ...base, systemTop: 200, systemBottom: 320 }), null);
  assert.equal(computeVerticalFollowTarget({ ...base, systemTop: 180, systemBottom: 650 }), null);

  // Below safe zone: systemBottom = 700 (relBottom = 600 > 550), systemTop = 580 (relTop = 480)
  // Target: 200 + 480 - 280 = 400
  assert.equal(computeVerticalFollowTarget({ ...base, systemTop: 580, systemBottom: 700 }), 400);

  // Above safe zone: systemTop = 120 (relTop = 20 < 80)
  // Target: 200 + 20 - 280 = -60 -> clamped to 0
  assert.equal(computeVerticalFollowTarget({ ...base, systemTop: 120, systemBottom: 240 }), 0);

  // Clamped at bottom: maxScrollTop = 2000, already at 2000 -> null
  assert.equal(
    computeVerticalFollowTarget({ currentScrollTop: 2000, systemTop: 800, systemBottom: 920, viewTop: 100, viewHeight: 1000, maxScrollTop: 2000 }),
    null,
  );
  // Not scrollable -> null
  assert.equal(
    computeVerticalFollowTarget({ currentScrollTop: 0, systemTop: 800, systemBottom: 920, viewTop: 100, viewHeight: 1000, maxScrollTop: 0 }),
    null,
  );
});

test("computeHorizontalFollowTarget scrolls sideways only when a zoomed bar nears left/right edges", async () => {
  const { computeHorizontalFollowTarget } = await loadPageTurn();
  const base = { currentScrollLeft: 200, viewLeft: 0, viewWidth: 500, maxScrollLeft: 600 };

  // Margin is 10% = 50px -> safe horizontal span [50, 450]
  assert.equal(computeHorizontalFollowTarget({ ...base, boxLeft: 80, boxRight: 300 }), null);
  assert.equal(computeHorizontalFollowTarget({ ...base, boxLeft: 50, boxRight: 450 }), null);

  // Past right edge -> center box (left 400..520, width 120): 200 + 400 - (500 - 120)/2 = 410
  assert.equal(computeHorizontalFollowTarget({ ...base, boxLeft: 400, boxRight: 520 }), 410);

  // Near left edge -> center box (left 10..110, width 100): 200 + 10 - (500 - 100)/2 = 10
  assert.equal(computeHorizontalFollowTarget({ ...base, boxLeft: 10, boxRight: 110 }), 10);

  // Non-scrollable -> null
  assert.equal(computeHorizontalFollowTarget({ ...base, maxScrollLeft: 0, boxLeft: 400, boxRight: 520 }), null);
});
