import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-measure-rects-"));
const output = join(buildDirectory, "song-parser.mjs");
const zoomOutput = join(buildDirectory, "score-zoom.mjs");
const esbuildBin = fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url));
execFileSync(process.execPath, [esbuildBin,
  fileURLToPath(new URL("../../portable-src/songParser.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
]);
execFileSync(process.execPath, [esbuildBin,
  fileURLToPath(new URL("../app/scoreZoom.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${zoomOutput}`,
]);
const { attachMeasureIdentities, buildMeasureBeatCurve, songDataFromMusicXml } = await import(pathToFileURL(output).href);
const { measureOccurrenceSpan } = await import(pathToFileURL(zoomOutput).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

function makeNode(tag, attrs = {}, children = [], text = "") {
  const normalizedChildren = children.map((child) => (typeof child === "string" ? child : child)).filter((child) => typeof child !== "string");
  const textContent = text || children.filter((child) => typeof child === "string").join("");
  const el = {
    tagName: tag,
    localName: tag,
    nodeName: tag,
    textContent,
    children: normalizedChildren,
    childNodes: normalizedChildren,
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    getElementsByTagName: (name) => {
      const matches = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (name === "*" || child.localName === name) matches.push(child);
          walk(child);
        }
      };
      walk(el);
      return matches;
    },
  };
  return el;
}

function withFakeDom(rootElement, fn) {
  const prev = globalThis.DOMParser;
  globalThis.DOMParser = class FakeDOMParser {
    parseFromString() {
      return {
        documentElement: rootElement,
        getElementsByTagName: (name) => (name === "parsererror" ? [] : rootElement.getElementsByTagName(name)),
      };
    }
  };
  try {
    return fn();
  } finally {
    globalThis.DOMParser = prev;
  }
}

const baseManifest = {
  id: "test-song",
  title: "Test",
  status: "review",
  statusText: "ok",
  createdAt: "2026-12-03T00:00:00Z",
  bpm: 96,
  partPdf: "part.pdf",
  pageUrls: ["page-1.png"],
};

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

test("engraving-law beat curve gives dense 16th-note runs proportional visual width over long notes", () => {
  // 4/4 bar: dotted half (beats 0..3) + four 16ths (beats 3, 3.25, 3.5, 3.75)
  const curve = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, hasGrace: false },
    { beat: 3, hasAccidental: false, hasGrace: false },
    { beat: 3.25, hasAccidental: false, hasGrace: false },
    { beat: 3.5, hasAccidental: false, hasGrace: false },
    { beat: 3.75, hasAccidental: false, hasGrace: false },
  ], 4);
  assert.ok(curve && curve.length === 6);
  // Beat 0 lands on note 1 past the left barline margin, and beat 3 lands well
  // before 75% so the four 16th notes share >50% of the visual measure width.
  const [, xBeat0] = curve[0];
  const [bBeat3, xBeat3] = curve[1];
  assert.equal(bBeat3, 0.75);
  assert.ok(xBeat0 > 0.04 && xBeat0 < 0.2, `unexpected beat-0 x=${xBeat0}`);
  assert.ok(xBeat3 > xBeat0 && xBeat3 < 0.5, `dotted half should take <50% width, got x=${xBeat3}`);
  assert.deepEqual(curve[curve.length - 1], [1, 1]);
  // Anchor points must stay monotonically non-decreasing inside [0, 1].
  for (let i = 1; i < curve.length; i += 1) {
    assert.ok(curve[i][0] >= curve[i - 1][0] && curve[i][1] >= curve[i - 1][1]);
  }
});

test("single-onset bars stay linear only for plain whole-bar rests and multi-rests", () => {
  assert.equal(buildMeasureBeatCurve([{ beat: 0, hasAccidental: false, hasGrace: false, isRest: true }], 4), undefined);
  assert.equal(
    buildMeasureBeatCurve(
      [{ beat: 0, hasAccidental: false, hasGrace: false }, { beat: 2, hasAccidental: false, hasGrace: false }],
      4,
      { multiRest: true },
    ),
    undefined,
  );

  // Single pitched/unpitched note (e.g. whole note) starts past the left barline margin.
  const wholeNoteCurve = buildMeasureBeatCurve([{ beat: 0, hasAccidental: false, hasGrace: false, isRest: false }], 4);
  assert.ok(wholeNoteCurve && wholeNoteCurve.length === 2);
  assert.equal(wholeNoteCurve[0][0], 0);
  assert.ok(wholeNoteCurve[0][1] > 0.08 && wholeNoteCurve[0][1] < 0.25);
  assert.deepEqual(wholeNoteCurve[1], [1, 1]);

  // Single whole-bar rest with a mid-system time/key/clef change starts past the header.
  const restWithHeader = buildMeasureBeatCurve(
    [{ beat: 0, hasAccidental: false, hasGrace: false, isRest: true }],
    4,
    { hasMidTime: true },
  );
  assert.ok(restWithHeader && restWithHeader[0][1] > 0.30);

  const curve = [[0, 0.1], [0.5, 0.55], [1, 1]];
  const shared = { x: .15, y: .1, width: .45, height: .05 };
  const attached = attachMeasureIdentities([
    { printedMeasureId: "measure-0", printedNumber: 1, layoutVisible: true, beatCurve: curve },
    { printedMeasureId: "measure-1", printedNumber: 2, layoutVisible: false, beatCurve: curve },
    { printedMeasureId: "measure-2", printedNumber: 3, layoutVisible: true, beatCurve: curve },
  ], [
    { pageIndex: 0, sequenceIndex: 0, rect: shared },
    { pageIndex: 0, sequenceIndex: 1, rect: { ...shared } },
    { pageIndex: 0, sequenceIndex: 2, rect: { x: .6, y: .1, width: .3, height: .05 } },
  ]);
  assert.equal(attached[0].beatCurve, undefined);
  assert.deepEqual(attached[1].beatCurve, curve);
});

test("mid-system time/key/clef headers and accidentals shift the first onset rightward", () => {
  const plain = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, hasGrace: false },
    { beat: 2, hasAccidental: false, hasGrace: false },
  ], 4);
  const withHeaderAndAcc = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: true, hasGrace: false },
    { beat: 2, hasAccidental: false, hasGrace: false },
  ], 4, { hasMidTime: true, midKeyAccidentals: 2 });
  assert.ok(plain && withHeaderAndAcc);
  assert.ok(withHeaderAndAcc[0][1] > plain[0][1] + 0.15);
});

test("grace runs, trailing grace notes, repeat barlines, and cautionary right headers reserve proportional space", () => {
  const oneGrace = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, graceCount: 1 },
    { beat: 2, hasAccidental: false, graceCount: 0 },
  ], 4);
  const threeGrace = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, graceCount: 3 },
    { beat: 2, hasAccidental: false, graceCount: 0 },
  ], 4);
  const sixGrace = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, graceCount: 6 },
    { beat: 2, hasAccidental: false, graceCount: 0 },
  ], 4);
  const fourGrace = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false, graceCount: 4 },
    { beat: 2, hasAccidental: false, graceCount: 0 },
  ], 4);
  assert.ok(oneGrace && threeGrace && fourGrace && sixGrace);
  assert.ok(threeGrace[0][1] > oneGrace[0][1] + 0.08, "3 grace notes should push beat 0 further right than 1");
  assert.deepEqual(sixGrace, fourGrace, "grace run padding should cap at 4");

  const plainTwo = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false },
    { beat: 2, hasAccidental: false },
  ], 4);
  const trailingGrace = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false },
    { beat: 2, hasAccidental: false },
  ], 4, { trailingGraceCount: 2 });
  const cautionary = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false },
    { beat: 2, hasAccidental: false },
  ], 4, { cautionaryRightTime: true, cautionaryRightKeyAccidentals: 3 });
  const repeatFwd = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false },
    { beat: 2, hasAccidental: false },
  ], 4, { hasRepeatForward: true });
  const repeatBwd = buildMeasureBeatCurve([
    { beat: 0, hasAccidental: false },
    { beat: 2, hasAccidental: false },
  ], 4, { hasRepeatBackward: true });
  assert.ok(plainTwo && trailingGrace && cautionary && repeatFwd && repeatBwd);
  assert.ok(trailingGrace[1][1] < plainTwo[1][1] - 0.05, "trailing grace notes pull last beat left");
  assert.ok(cautionary[1][1] < plainTwo[1][1] - 0.10, "cautionary key/time pulls last beat left");
  assert.ok(repeatFwd[0][1] > plainTwo[0][1] + 0.04, "forward repeat pushes beat 0 right");
  assert.ok(repeatBwd[1][1] < plainTwo[1][1] - 0.02, "backward repeat pulls last beat left");
});

test("parsePart handles cautionary changes, redundant clefs, print-object=no spacers, mid-bar clefs, and trailing grace", () => {
  const noteEl = (step, octave, duration, { rest = false, grace = false, chord = false, printNo = false } = {}) => {
    const ch = [];
    if (grace) ch.push(makeNode("grace"));
    if (chord) ch.push(makeNode("chord"));
    if (rest) ch.push(makeNode("rest"));
    else ch.push(makeNode("pitch", {}, [makeNode("step", {}, [], step), makeNode("octave", {}, [], String(octave))]));
    if (!grace) ch.push(makeNode("duration", {}, [], String(duration)));
    ch.push(makeNode("voice", {}, [], "1"));
    return makeNode("note", printNo ? { "print-object": "no" } : {}, ch);
  };
  const clefAttr = (sign, line, octaveChange) => {
    const ch = [makeNode("sign", {}, [], sign), makeNode("line", {}, [], String(line))];
    if (octaveChange !== undefined) ch.push(makeNode("clef-octave-change", {}, [], String(octaveChange)));
    return makeNode("attributes", {}, [makeNode("clef", {}, ch)]);
  };

  const part = makeNode("part", { id: "P1" }, [
    // m0: 4/4, G2 clef, single whole note -> non-linear curve (leftPad onto notehead)
    makeNode("measure", { number: "1", width: "100" }, [
      makeNode("attributes", {}, [
        makeNode("divisions", {}, [], "1"),
        makeNode("key", {}, [makeNode("fifths", {}, [], "0")]),
        makeNode("time", {}, [makeNode("beats", {}, [], "4"), makeNode("beat-type", {}, [], "4")]),
        makeNode("clef", {}, [makeNode("sign", {}, [], "G"), makeNode("line", {}, [], "2")]),
      ]),
      noteEl("C", 4, 4),
    ]),
    // m1: whole-bar rest (plain) -> undefined (linear)
    makeNode("measure", { number: "2", width: "100" }, [noteEl("C", 4, 4, { rest: true })]),
    // m2: mid-system redundant G2 clef + invisible print-object="no" spacer + two half notes
    makeNode("measure", { number: "3", width: "100" }, [
      clefAttr("G", 2),
      noteEl("C", 4, 2),
      noteEl("D", 4, 1, { rest: true, printNo: true }),
      noteEl("E", 4, 1),
    ]),
    // m3: plain bar with same 2-note rhythm (at beats 0 and 3) for baseline comparison
    makeNode("measure", { number: "4", width: "100" }, [
      noteEl("C", 4, 3),
      noteEl("E", 4, 1),
    ]),
    // m4: mid-system ACTUAL clef change (F4 bass clef) -> beat 0 shifts right vs m3
    makeNode("measure", { number: "5", width: "100" }, [
      clefAttr("F", 4),
      noteEl("C", 3, 3),
      noteEl("E", 3, 1),
    ]),
    // m5: mid-bar clef change back to G2 at beat 2 + 2 trailing grace notes before <backup>
    makeNode("measure", { number: "6", width: "100" }, [
      noteEl("C", 4, 2),
      clefAttr("G", 2),
      noteEl("D", 4, 2),
      noteEl("E", 4, 0, { grace: true }),
      noteEl("F", 4, 0, { grace: true }),
      makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
      noteEl("C", 4, 4, { rest: true }),
    ]),
    // m6: bar before new-system key/time change -> cautionary rightPad shifts beat 2 left vs m3
    makeNode("measure", { number: "7", width: "100" }, [
      noteEl("C", 4, 3),
      noteEl("E", 4, 1),
    ]),
    // m7: new-system with key -2 + 3/4 time
    makeNode("measure", { number: "8", width: "100" }, [
      makeNode("print", { "new-system": "yes" }),
      makeNode("attributes", {}, [
        makeNode("key", {}, [makeNode("fifths", {}, [], "-2")]),
        makeNode("time", {}, [makeNode("beats", {}, [], "3"), makeNode("beat-type", {}, [], "4")]),
      ]),
      noteEl("D", 4, 2),
      noteEl("F", 4, 1),
    ]),
  ]);

  const root = makeNode("score-partwise", {}, [
    makeNode("part-list", {}, [makeNode("score-part", { id: "P1" }, [makeNode("part-name", {}, [], "Clarinet 3")])]),
    part,
  ]);

  const data = withFakeDom(root, () => songDataFromMusicXml("<score-partwise/>", baseManifest));
  const rects = data.measureRects;
  assert.equal(rects.length, 8);
  assert.ok(rects[0].beatCurve && rects[0].beatCurve.length === 2, "single whole note gets curve");
  assert.equal(rects[1].beatCurve, undefined, "plain whole-bar rest stays linear");
  assert.deepEqual(rects[2].beatCurve, rects[3].beatCurve, "redundant G2 clef and print-object=no spacer must not alter beatCurve");
  assert.ok(rects[4].beatCurve && rects[3].beatCurve);
  assert.ok(rects[4].beatCurve[0][1] > rects[3].beatCurve[0][1] + 0.10, "actual F4 clef change shifts beat 0 right");
  // m5: mid-bar clef at beat 2 should NOT push beat 0 right like a bar-start clef; beat 2 moves right relative to a plain 2+2 bar
  assert.ok(rects[5].beatCurve && rects[5].beatCurve[0][1] < rects[4].beatCurve[0][1]);
  // m6: cautionary key/time on m7 pulls m6's second onset left relative to m3
  assert.ok(rects[6].beatCurve && rects[6].beatCurve[1][1] < rects[3].beatCurve[1][1] - 0.10);
});

test("mid-bar attributes before <backup> produce identical beatCurve regardless of voice serialization order", () => {
  const noteEl = (step, octave, duration, voice) => makeNode("note", {}, [
    makeNode("pitch", {}, [makeNode("step", {}, [], step), makeNode("octave", {}, [], String(octave))]),
    makeNode("duration", {}, [], String(duration)),
    makeNode("voice", {}, [], String(voice)),
  ]);
  const bassClef = () => makeNode("attributes", {}, [
    makeNode("clef", {}, [makeNode("sign", {}, [], "F"), makeNode("line", {}, [], "4")]),
  ]);
  const initialAttrs = () => makeNode("attributes", {}, [
    makeNode("divisions", {}, [], "1"),
    makeNode("key", {}, [makeNode("fifths", {}, [], "0")]),
    makeNode("time", {}, [makeNode("beats", {}, [], "4"), makeNode("beat-type", {}, [], "4")]),
    makeNode("clef", {}, [makeNode("sign", {}, [], "G"), makeNode("line", {}, [], "2")]),
  ]);

  const parseOrder = (measureChildren) => {
    const root = makeNode("score-partwise", {}, [
      makeNode("part-list", {}, [makeNode("score-part", { id: "P1" }, [makeNode("part-name", {}, [], "Clarinet 3")])]),
      makeNode("part", { id: "P1" }, [makeNode("measure", { number: "1", width: "100" }, measureChildren)]),
    ]);
    return withFakeDom(root, () => songDataFromMusicXml("<score-partwise/>", baseManifest)).measureRects[0].beatCurve;
  };

  // Order A: clef change at beat 2 sits immediately before beat-2 note in voice 1
  const curveA = parseOrder([
    initialAttrs(),
    noteEl("C", 4, 2, 1),
    bassClef(),
    noteEl("G", 3, 2, 1),
    makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
    noteEl("C", 4, 4, 2),
  ]);

  // Order B: voice 1 has half note then <attributes> at beat 2 then <backup>; voice 2 holds beat 2 note
  const curveB = parseOrder([
    initialAttrs(),
    noteEl("C", 4, 2, 1),
    bassClef(),
    makeNode("backup", {}, [makeNode("duration", {}, [], "2")]),
    noteEl("C", 4, 2, 2),
    noteEl("G", 3, 2, 2),
  ]);

  assert.ok(curveA && curveB);
  assert.deepEqual(curveB, curveA);
  // Beat 2 (0.5) should reserve extra mid-bar clef space (shifted right > 0.60) rather than moving to rightPad (< 0.50).
  assert.ok(curveA[1][1] > 0.60, `mid-bar clef should push beat 2 right, got x=${curveA[1][1]}`);
});

test("measureOccurrenceSpan keeps 1-bar repeats separate while sweeping shared boxes across A2 -> B1", () => {
  // 1-bar repeat: A1 -> A2
  const oneBarTimeline = [
    { printedMeasureId: "measure-0", startBeat: 0, endBeat: 4 },
    { printedMeasureId: "measure-0", startBeat: 4, endBeat: 8 },
  ];
  assert.deepEqual(measureOccurrenceSpan(oneBarTimeline, 0, ["measure-0"]), {
    startIndex: 0, endIndex: 0, startBeat: 0, endBeat: 4,
  });
  assert.deepEqual(measureOccurrenceSpan(oneBarTimeline, 1, ["measure-0"]), {
    startIndex: 1, endIndex: 1, startBeat: 4, endBeat: 8,
  });

  // Shared box ["measure-0", "measure-1"] with timeline A1 -> A2 -> B1
  const sharedBoxTimeline = [
    { printedMeasureId: "measure-0", startBeat: 0, endBeat: 4 },
    { printedMeasureId: "measure-0", startBeat: 4, endBeat: 8 },
    { printedMeasureId: "measure-1", startBeat: 8, endBeat: 12 },
  ];
  assert.deepEqual(measureOccurrenceSpan(sharedBoxTimeline, 0, ["measure-0", "measure-1"]), {
    startIndex: 0, endIndex: 0, startBeat: 0, endBeat: 4,
  });
  assert.deepEqual(measureOccurrenceSpan(sharedBoxTimeline, 1, ["measure-0", "measure-1"]), {
    startIndex: 1, endIndex: 2, startBeat: 4, endBeat: 12,
  });
  assert.deepEqual(measureOccurrenceSpan(sharedBoxTimeline, 2, ["measure-0", "measure-1"]), {
    startIndex: 1, endIndex: 2, startBeat: 4, endBeat: 12,
  });
});

test("multi-voice clef round-trip (F4 at beat 1 then G2 at beat 3) is voice-order invariant and adds no spurious pad to next bar", () => {
  const noteEl = (step, octave, duration, voice) => makeNode("note", {}, [
    makeNode("pitch", {}, [makeNode("step", {}, [], step), makeNode("octave", {}, [], String(octave))]),
    makeNode("duration", {}, [], String(duration)),
    makeNode("voice", {}, [], String(voice)),
  ]);
  const clefAttr = (sign, line) => makeNode("attributes", {}, [
    makeNode("clef", {}, [makeNode("sign", {}, [], sign), makeNode("line", {}, [], String(line))]),
  ]);
  const initialAttrs = () => makeNode("attributes", {}, [
    makeNode("divisions", {}, [], "1"),
    makeNode("key", {}, [makeNode("fifths", {}, [], "0")]),
    makeNode("time", {}, [makeNode("beats", {}, [], "4"), makeNode("beat-type", {}, [], "4")]),
    makeNode("clef", {}, [makeNode("sign", {}, [], "G"), makeNode("line", {}, [], "2")]),
  ]);

  const parsePair = (m1Children) => {
    const root = makeNode("score-partwise", {}, [
      makeNode("part-list", {}, [makeNode("score-part", { id: "P1" }, [makeNode("part-name", {}, [], "Clarinet 3")])]),
      makeNode("part", { id: "P1" }, [
        makeNode("measure", { number: "1", width: "100" }, m1Children),
        // Next bar explicitly repeats G2 clef + whole note: must see end-of-bar-1 clef === G2
        makeNode("measure", { number: "2", width: "100" }, [
          clefAttr("G", 2),
          noteEl("C", 4, 4, 1),
        ]),
      ]),
    ]);
    return withFakeDom(root, () => songDataFromMusicXml("<score-partwise/>", baseManifest)).measureRects;
  };

  // Beat-1 voice serialized before beat-3 voice
  const rectsChron = parsePair([
    initialAttrs(),
    noteEl("C", 4, 1, 1),
    clefAttr("F", 4),
    noteEl("G", 3, 3, 1),
    makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
    noteEl("E", 4, 3, 2),
    clefAttr("G", 2),
    noteEl("D", 4, 1, 2),
  ]);

  // Beat-3 voice serialized before beat-1 voice (repro case)
  const rectsReversed = parsePair([
    initialAttrs(),
    noteEl("E", 4, 3, 2),
    clefAttr("G", 2),
    noteEl("D", 4, 1, 2),
    makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
    noteEl("C", 4, 1, 1),
    clefAttr("F", 4),
    noteEl("G", 3, 3, 1),
  ]);

  assert.deepEqual(rectsReversed[0].beatCurve, rectsChron[0].beatCurve);
  assert.deepEqual(rectsReversed[1].beatCurve, rectsChron[1].beatCurve);
  // Next bar's whole note has no spurious clef pad (starts ~15%, not ~38%).
  assert.ok(rectsReversed[1].beatCurve && rectsReversed[1].beatCurve[0][1] < 0.22);
});

test("interior grace notes before <backup> attach to the matching beat onset in another voice", () => {
  const noteEl = (step, octave, duration, voice, { grace = false, rest = false } = {}) => {
    const ch = [];
    if (grace) ch.push(makeNode("grace"));
    if (rest) ch.push(makeNode("rest"));
    else ch.push(makeNode("pitch", {}, [makeNode("step", {}, [], step), makeNode("octave", {}, [], String(octave))]));
    if (!grace) ch.push(makeNode("duration", {}, [], String(duration)));
    ch.push(makeNode("voice", {}, [], String(voice)));
    return makeNode("note", {}, ch);
  };
  const initialAttrs = () => makeNode("attributes", {}, [
    makeNode("divisions", {}, [], "1"),
    makeNode("key", {}, [makeNode("fifths", {}, [], "0")]),
    makeNode("time", {}, [makeNode("beats", {}, [], "4"), makeNode("beat-type", {}, [], "4")]),
  ]);
  const parseBar = (children) => {
    const root = makeNode("score-partwise", {}, [
      makeNode("part-list", {}, [makeNode("score-part", { id: "P1" }, [makeNode("part-name", {}, [], "Clarinet 3")])]),
      makeNode("part", { id: "P1" }, [makeNode("measure", { number: "1", width: "100" }, children)]),
    ]);
    return withFakeDom(root, () => songDataFromMusicXml("<score-partwise/>", baseManifest)).measureRects[0].beatCurve;
  };

  // Direct: 2 grace notes immediately before beat-2 onset in the same voice
  const directCurve = parseBar([
    initialAttrs(),
    noteEl("C", 4, 2, 1),
    noteEl("D", 4, 0, 1, { grace: true }),
    noteEl("E", 4, 0, 1, { grace: true }),
    noteEl("F", 4, 2, 1),
  ]);

  // Rewind: voice 1 has half note (0..2) + 2 grace notes at beat 2 + <backup 4>; voice 2 has half rest (0..2) + onset at beat 2
  const rewindCurve = parseBar([
    initialAttrs(),
    noteEl("C", 4, 2, 1),
    noteEl("D", 4, 0, 1, { grace: true }),
    noteEl("E", 4, 0, 1, { grace: true }),
    makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
    noteEl("C", 4, 2, 2, { rest: true }),
    noteEl("F", 4, 2, 2),
  ]);

  // Forward then rewind: a <forward> after the grace run moves the cursor before
  // <backup>, but the grace notes still belong to beat 2.
  const forwardRewindCurve = parseBar([
    initialAttrs(),
    noteEl("C", 4, 2, 1),
    noteEl("D", 4, 0, 1, { grace: true }),
    noteEl("E", 4, 0, 1, { grace: true }),
    makeNode("forward", {}, [makeNode("duration", {}, [], "2")]),
    makeNode("backup", {}, [makeNode("duration", {}, [], "4")]),
    noteEl("C", 4, 2, 2, { rest: true }),
    noteEl("F", 4, 2, 2),
  ]);

  assert.ok(directCurve && rewindCurve && forwardRewindCurve);
  assert.deepEqual(rewindCurve, directCurve);
  assert.deepEqual(forwardRewindCurve, directCurve);
});
