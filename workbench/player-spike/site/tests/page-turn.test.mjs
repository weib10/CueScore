import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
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

/** pageInk.ts with the page turning it imports. */
async function loadPageInk() {
  const context = vm.createContext({ Uint8ClampedArray, Uint8Array, Uint16Array, Uint32Array });
  const pageTurn = await compilePageTurn(context);
  const url = new URL("../app/pageInk.ts", import.meta.url);
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "pageInk.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link(() => pageTurn);
  await mod.evaluate();
  return mod.namespace;
}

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

/** One bar per system, `tops` as page fractions; ids run on from `first`. */
const pageOf = (pageIndex, first, tops, height = 0.1) => tops.map((y, index) => bar(`m${first + index}`, pageIndex, 0.1, y, 0.8, height));
const playedOrder = (...numbers) => numbers.map((number, index) => ({
  occurrenceId: `o${index}`, printedMeasureId: `m${number}`, printedNumber: number, startBeat: index * 4, endBeat: index * 4 + 4, pass: 1,
}));
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const fourAndFour = [...pageOf(0, 1, [0.1, 0.3, 0.5, 0.7]), ...pageOf(1, 5, [0.1, 0.3, 0.5, 0.7])];

test("planHalfPageTurn shows the next page from the second-to-last system on, split in the white space", async () => {
  const { planHalfPageTurn } = await loadPageTurn();
  const timeline = playedOrder(1, 2, 3, 4, 5, 6, 7, 8);
  const plan = (currentIndex) => planHalfPageTurn({ timeline, measures: fourAndFour, currentIndex });
  assert.equal(plan(0), null);
  assert.equal(plan(1), null);
  for (const index of [2, 3]) {
    assert.equal(plan(index).pageIndex, 1);
    assert.equal(plan(index).key, plan(2).key);
    const [above] = plan(index).currentGaps;
    near(above.from, 0.38);
    near(above.to, 0.52);
    assert.equal(plan(index).upcomingGaps.length, 4);
  }
  assert.equal(plan(4), null, "at the top of the next page");
  assert.equal(plan(6), null, "nothing follows the last page");
});

test("planHalfPageTurn turns whole when a page has three systems, no boxes, or the way leads to a page's lower half", async () => {
  const { planHalfPageTurn } = await loadPageTurn();
  const three = [...pageOf(0, 1, [0.1, 0.4, 0.7]), ...pageOf(1, 4, [0.1, 0.3])];
  assert.equal(planHalfPageTurn({ timeline: playedOrder(1, 2, 3, 4, 5), measures: three, currentIndex: 2 }), null);
  assert.equal(planHalfPageTurn({ timeline: playedOrder(1, 2, 3, 4, 5), measures: [], currentIndex: 2 }), null);
  assert.equal(planHalfPageTurn({ timeline: [], measures: fourAndFour, currentIndex: 0 }), null);
  assert.equal(planHalfPageTurn({ timeline: playedOrder(5, 6, 7, 8, 4), measures: fourAndFour, currentIndex: 3 }), null);
});

test("planHalfPageTurn follows the played order: a repeat to an earlier page, and one back to the top of this page", async () => {
  const { planHalfPageTurn } = await loadPageTurn();
  const back = playedOrder(1, 2, 3, 4, 5, 6, 7, 8, 1, 2);
  assert.equal(planHalfPageTurn({ timeline: back, measures: fourAndFour, currentIndex: 7 }).pageIndex, 0);
  const samePage = playedOrder(1, 2, 3, 4, 1, 2, 3, 4, 5);
  assert.equal(planHalfPageTurn({ timeline: samePage, measures: fourAndFour, currentIndex: 3 }), null, "the top of this page comes next");
  assert.equal(planHalfPageTurn({ timeline: samePage, measures: fourAndFour, currentIndex: 7 }).pageIndex, 1, "the second time through");
  const lastLines = playedOrder(1, 2, 3, 4, 3, 4, 5);
  assert.equal(planHalfPageTurn({ timeline: lastLines, measures: fourAndFour, currentIndex: 3 }).pageIndex, 1, "a repeat inside the last two systems");
});

test("nextHalfPageTurn finds the plan this page will have, and none from the next page", async () => {
  const { nextHalfPageTurn, planHalfPageTurn } = await loadPageTurn();
  const timeline = playedOrder(1, 2, 3, 4, 5, 6, 7, 8);
  const options = { timeline, measures: fourAndFour };
  const plan = planHalfPageTurn({ ...options, currentIndex: 2 });
  for (const currentIndex of [0, 1, 2, 3]) assert.equal(nextHalfPageTurn({ ...options, currentIndex }).key, plan.key);
  assert.equal(nextHalfPageTurn({ ...options, currentIndex: 4 }), null);
  assert.equal(nextHalfPageTurn({ ...options, currentIndex: -1 }), null);
  const loop = (startBeat, endBeat) => ({ startBeat, endBeat });
  assert.equal(nextHalfPageTurn({ ...options, currentIndex: 0, loop: loop(0, 8) }), null, "the loop ends before those systems");
  assert.equal(nextHalfPageTurn({ ...options, currentIndex: 2, loop: loop(8, 16) }), null, "the loop stays in them");
  assert.equal(nextHalfPageTurn({ ...options, currentIndex: 1, loop: loop(4, 24) }).pageIndex, 1);
});

test("planHalfPageTurn follows an A-B loop", async () => {
  const { planHalfPageTurn } = await loadPageTurn();
  const timeline = playedOrder(1, 2, 3, 4, 5, 6, 7, 8);
  const plan = (currentIndex, startBeat, endBeat) => planHalfPageTurn({ timeline, measures: fourAndFour, currentIndex, loop: { startBeat, endBeat } });
  assert.equal(plan(3, 0, 16), null, "the loop goes back to the top of this page");
  assert.equal(plan(3, 8, 16), null, "the loop never leaves the last two systems");
  assert.equal(plan(3, 8, 24).pageIndex, 1);
  assert.equal(plan(7, 4, 32).pageIndex, 0, "the loop starts on the page before");
});

test("whiteSpans gives the stretches without ink, leaving out chinks", async () => {
  const { whiteSpans } = await loadPageTurn();
  const ink = [9, 0, 0, 0, 0, 9, 0, 0, 9, 0, 0, 0];
  assert.deepEqual([...whiteSpans(ink, 100, 1000)].map(({ from, to }) => [from, to]), [[0.101, 0.105], [0.109, 0.112]]);
  assert.equal(whiteSpans([5, 5, 5], 0, 1000).length, 0);
});

test("placeHalfPageTurn splits in white space of both pages, never through a mark", async () => {
  const { placeHalfPageTurn } = await loadPageTurn();
  const gap = (from, to) => ({ from, to });
  const plan = { key: "k", fromPage: 0, pageIndex: 1, currentGaps: [gap(0.4, 0.5), gap(0.2, 0.3)], upcomingGaps: [gap(0.15, 0.25), gap(0.38, 0.48), gap(0.6, 1)] };
  const place = (white) => placeHalfPageTurn(plan, (page, part) => white[page].map(([from, to]) => gap(from, to)).filter((span) => span.from >= part.from && span.to <= part.to));
  const at = (white, split, revealTo) => {
    const turn = place(white);
    near(turn.split, split);
    near(turn.revealTo, revealTo);
  };
  at([[[0.42, 0.46]], [[0.2, 0.22], [0.42, 0.46]]], 0.44, 0.44);
  // A sign over the systems being played keeps its place with them: above it, not in the wider white below.
  at([[[0.41, 0.43], [0.45, 0.48]], [[0.4, 0.44]]], 0.42, 0.42);
  // Dynamics close under the hidden system over them go with it.
  at([[[0.4, 0.41], [0.43, 0.48]], [[0.4, 0.48]]], 0.455, 0.455);
  // Thin white with marks close under it does not tell whose they are: above the last three instead.
  at([[[0.431, 0.436], [0.24, 0.28]].sort((a, b) => a[0] - b[0]), [[0.2, 0.22]]], 0.26, 0.21);
  // The two white stretches do not meet: blank between them.
  at([[[0.44, 0.48]], [[0.39, 0.42]]], 0.46, 0.405);
  // They only just meet, where one line would touch a mark of either page.
  at([[[0.44, 0.48]], [[0.4, 0.4425]]], 0.46, 0.42125);
  // The upcoming page has no white there: one system less.
  at([[[0.44, 0.48]], [[0.2, 0.22]]], 0.46, 0.21);
  // This page has none above its last two systems: above the last three.
  at([[[0.24, 0.28]], [[0.2, 0.22]]], 0.26, 0.21);
  assert.equal(place([[], [[0.2, 0.22]]]), null);
  assert.equal(place([[[0.44, 0.48]], []]), null);
});

test("inkOfRows sees a hairline and the two sides of a box as strokes, and leaves out dust", async () => {
  const { inkOfRows } = await loadPageInk();
  const width = 40;
  const height = 60;
  const page = (marks) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const [x, y] of marks) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
    return [...inkOfRows(data, width, height)].map((ink) => ink > 0);
  };
  const rows = (from, count) => Array.from({ length: height }, (_, row) => row >= from && row < from + count);
  const span = (count, at) => Array.from({ length: count }, (_, index) => at(index));
  assert.deepEqual(page([[5, 10], [30, 10], [5, 11], [20, 40]]), rows(0, 0), "dust");
  assert.deepEqual(page([...span(20, (n) => [5, 10 + n]), ...span(20, (n) => [25, 10 + n])]), rows(10, 20), "the sides of a box, from their first row on");
  assert.deepEqual(page(span(12, (n) => [5 + n, 20 + n])), rows(20, 12), "a slanting hairline");
  assert.deepEqual(page(span(3, (n) => [5 + n, 30])), rows(30, 1), "a staccato dot is wider than dust");
});

test("stepsThrough passes under a dynamic and over the boxed number beside it, touching neither", async () => {
  const { stepsThrough } = await loadPageInk();
  const width = 600;
  const height = 60;
  const page = (...boxes) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const [x, y, w, h] of boxes) for (let row = y; row < y + h; row += 1) data.fill(0, (row * width + x) * 4, (row * width + x + w) * 4);
    return data;
  };
  const dynamic = [400, 8, 40, 24];
  const number = [100, 26, 30, 30];
  const steps = stepsThrough(page(dynamic, number), width, height);
  assert.equal(steps[0].from, 0);
  assert.equal(steps.at(-1).to, width);
  steps.slice(1).forEach((step, index) => assert.equal(step.from, steps[index].to));
  const rowAt = (x) => steps.find((step) => x >= step.from && x < step.to).row;
  for (let x = 400; x < 440; x += 1) assert.ok(rowAt(x) > 32, `under the dynamic at ${x}`);
  for (let x = 100; x < 130; x += 1) assert.ok(rowAt(x) < 26, `over the number at ${x}`);
  // An edge has to turn between the marks, not along the side of one.
  for (const step of steps.slice(1)) assert.ok(step.from >= 133 && step.from <= 397, `turns at ${step.from}`);
  assert.equal(stepsThrough(page([90, 0, 30, 32], [118, 28, 30, 32]), width, height), null, "marks that meet leave no way");
});

test("stepsThrough keeps every mark whole and with its own system, or gives up", async () => {
  const { stepsThrough } = await loadPageInk();
  const width = 600;
  const height = 60;
  const page = (...boxes) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const [x, y, w, h] of boxes) for (let row = y; row < y + h; row += 1) data.fill(0, (row * width + x) * 4, (row * width + x + w) * 4);
    return data;
  };
  const rowAt = (steps, x) => steps.find((step) => x >= step.from && x < step.to).row;
  // A note coming down from the system above, its accent, and the dynamic under that; a boxed number elsewhere.
  const chained = stepsThrough(page([300, 0, 12, 10], [300, 13, 12, 4], [296, 20, 20, 16], [100, 28, 30, 30]), width, height);
  assert.ok(rowAt(chained, 300) > 36);
  assert.ok(rowAt(chained, 110) < 28);
  // The same dynamic past the middle: nearer to its note, but standing on the other side. Nobody can tell.
  assert.equal(stepsThrough(page([300, 0, 12, 28], [296, 30, 20, 20], [100, 24, 30, 34]), width, height), null);
  // Half way between the two.
  assert.equal(stepsThrough(page([296, 20, 20, 20]), width, height), null);
  // The letters of one word go together, the short ones too.
  const word = stepsThrough(page([300, 8, 6, 20], [309, 16, 8, 12], [320, 16, 8, 12]), width, height);
  assert.equal(word.length, 1);
  assert.ok(word[0].row > 28);
  // A flat hairline two columns to a row is a mark, not dust.
  const hairline = page(...Array.from({ length: 20 }, (_, index) => [200 + index * 2, 4 + index, 2, 1]));
  assert.ok(stepsThrough(hairline, width, height).every((step) => step.to <= 200 || step.from >= 240 || step.row > 4 + (Math.min(step.to, 240) - 200) / 2));
});

test("placeHalfPageTurn takes a stepped edge where no straight line passes, if it stays above the systems being played", async () => {
  const { placeHalfPageTurn } = await loadPageTurn();
  const plan = { key: "k", fromPage: 0, pageIndex: 1, currentGaps: [{ from: 0.6, to: 0.7 }], upcomingGaps: [{ from: 0.2, to: 0.3 }, { from: 0.4, to: 0.5 }, { from: 0.62, to: 0.72 }, { from: 0.9, to: 1 }] };
  const white = (page, part) => (page === 0 ? [{ from: 0.64, to: 0.68 }] : part.from === 0.2 ? [{ from: 0.24, to: 0.26 }] : []);
  const edges = { 0.4: [{ x: 0, y: 0.44 }, { x: 0.5, y: 0.44 }, { x: 0.5, y: 0.46 }, { x: 1, y: 0.46 }], 0.62: [{ x: 0, y: 0.69 }, { x: 1, y: 0.69 }] };
  const turn = placeHalfPageTurn(plan, white, (_page, part) => edges[part.from] ?? null);
  near(turn.split, 0.66);
  near(turn.revealTo, 0.46);
  assert.equal(turn.edge, edges[0.4]);
  near(placeHalfPageTurn(plan, white).revealTo, 0.25);
});

test("placeHalfPageTurn draws a short last page down to its foot", async () => {
  const { placeHalfPageTurn } = await loadPageTurn();
  const plan = { key: "k", fromPage: 0, pageIndex: 1, currentGaps: [{ from: 0.4, to: 0.5 }], upcomingGaps: [{ from: 0.2, to: 1 }] };
  const turn = placeHalfPageTurn(plan, (page) => (page === 0 ? [{ from: 0.42, to: 0.46 }] : [{ from: 0.21, to: 0.23 }, { from: 0.3, to: 0.9 }]));
  near(turn.split, 0.44);
  near(turn.revealTo, 0.44);
});

test("nextOccurrenceOf finds the time a bar is played next, not the last time through", async () => {
  const { nextOccurrenceOf } = await loadPageTurn();
  const timeline = playedOrder(1, 2, 3, 4, 5, 6, 1, 2, 7);
  const first = fourAndFour[0];
  assert.equal(nextOccurrenceOf(timeline, 5, first).startBeat, timeline[6].startBeat);
  assert.equal(nextOccurrenceOf(timeline, 7, first), undefined);
  assert.equal(nextOccurrenceOf(timeline, 4, first, { startBeat: 0, endBeat: timeline[4].endBeat }).startBeat, 0, "the loop starts over");
  assert.equal(nextOccurrenceOf(timeline, 2, undefined), undefined);
});

test("planHalfPageTurn finds a bar inside a printed multi-bar rest", async () => {
  const { planHalfPageTurn } = await loadPageTurn();
  const measures = fourAndFour.map((measure) => (measure.printedMeasureId === "m4" ? { ...measure, printedMeasureIds: ["m4", "m41", "m42"] } : measure));
  assert.equal(planHalfPageTurn({ timeline: playedOrder(3, 4, 41, 42, 5), measures, currentIndex: 2 }).pageIndex, 1);
});
