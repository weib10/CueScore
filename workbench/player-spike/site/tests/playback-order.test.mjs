import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

async function loadPlaybackOrder() {
  const output = join(tmpdir(), `playback-order-${process.pid}-${Date.now()}.mjs`);
  const esbuild = fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url));
  await execFileAsync(process.execPath, [esbuild,
    fileURLToPath(new URL("../../portable-src/playbackOrder.ts", import.meta.url)),
    "--bundle", "--platform=node", "--format=esm", `--outfile=${output}`,
  ]);
  return import(`${pathToFileURL(output).href}?test=${Date.now()}`);
}

function measure(number, navigation = {}) {
  return {
    printedNumber: number,
    repeatForward: false,
    repeatBackward: false,
    repeatTimes: 2,
    endingNumbers: [],
    ...navigation,
  };
}

test("follows D.S. al Coda before the final repeat", async () => {
  const { performanceOrder } = await loadPlaybackOrder();
  const measures = Array.from({ length: 182 }, (_, index) => measure(index));
  measures[7].segno = "segno";
  measures[78].toCoda = "coda";
  measures[137].dalSegno = "segno";
  measures[138].coda = "coda";
  measures[154].repeatForward = true;
  for (let index = 171; index <= 174; index += 1) measures[index].endingNumbers = [1];
  measures[174].repeatBackward = true;
  for (let index = 175; index <= 181; index += 1) measures[index].endingNumbers = [2];

  const expected = [
    ...Array.from({ length: 138 }, (_, index) => index),
    ...Array.from({ length: 72 }, (_, index) => index + 7),
    ...Array.from({ length: 37 }, (_, index) => index + 138),
    ...Array.from({ length: 17 }, (_, index) => index + 154),
    ...Array.from({ length: 7 }, (_, index) => index + 175),
  ];
  assert.deepEqual(performanceOrder(measures), expected);
});

test("keeps ordinary first and second endings intact", async () => {
  const { performanceOrder } = await loadPlaybackOrder();
  const measures = Array.from({ length: 8 }, (_, index) => measure(index + 1));
  measures[1].repeatForward = true;
  measures[4].endingNumbers = [1];
  measures[4].repeatBackward = true;
  measures[5].endingNumbers = [2];
  assert.deepEqual(performanceOrder(measures), [0, 1, 2, 3, 4, 1, 2, 3, 5, 6, 7]);
});

test("starts a fresh repeat after first and second endings", async () => {
  const { performanceOrder } = await loadPlaybackOrder();
  const measures = [
    measure(1, { repeatForward: true }),
    measure(2, { endingNumbers: [1], repeatBackward: true }),
    measure(3, { endingNumbers: [2] }),
    measure(4, { repeatForward: true }),
    measure(5, { repeatBackward: true }),
  ];
  assert.deepEqual(performanceOrder(measures), [0, 1, 0, 2, 3, 4, 3, 4]);
});

test("each successive repeat takes its own first and second endings", async () => {
  const { performanceOrder } = await loadPlaybackOrder();
  const measures = [
    measure(1, { repeatForward: true }),
    measure(2, { endingNumbers: [1], repeatBackward: true }),
    measure(3, { endingNumbers: [2] }),
    measure(4, { repeatForward: true }),
    measure(5, { endingNumbers: [1], repeatBackward: true }),
    measure(6, { endingNumbers: [2] }),
  ];
  assert.deepEqual(performanceOrder(measures), [0, 1, 0, 2, 3, 4, 3, 5]);
});

test("ignores unresolved jump labels without looping", async () => {
  const { performanceOrder } = await loadPlaybackOrder();
  const measures = [measure(1), measure(2, { dalSegno: "missing" }), measure(3)];
  assert.deepEqual(performanceOrder(measures), [0, 1, 2]);
});

function repeatTimeline(barNumbers, beatsPerBar = 4) {
  const seen = new Map();
  return barNumbers.map((num, index) => {
    const id = `m${num}`;
    const pass = (seen.get(id) ?? 0) + 1;
    seen.set(id, pass);
    return {
      printedMeasureId: id,
      startBeat: index * beatsPerBar,
      endBeat: (index + 1) * beatsPerBar,
      pass,
    };
  });
}

test("in pass 2 of a repeat, clicking an earlier bar stays in pass 2", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4]);
  // Beat 24 is m3 pass 2; m2 pass 2 starts at beat 20 (pass 1 was at beat 4).
  const target = occurrenceForMeasureClick(timeline, 24, "m2");
  assert.deepEqual(target, { printedMeasureId: "m2", startBeat: 20, endBeat: 24, pass: 2 });
});

test("in pass 2, clicking the currently playing bar mid-measure stays at pass 2 start", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4]);
  // Beat 20.5 is mid-way through m2 pass 2 (20..24); clicking m2 restarts m2 pass 2.
  const target = occurrenceForMeasureClick(timeline, 20.5, "m2");
  assert.deepEqual(target, { printedMeasureId: "m2", startBeat: 20, endBeat: 24, pass: 2 });
});

test("in pass 2, clicking a later bar in the repeat stays in pass 2", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4]);
  // Beat 16 is m1 pass 2; m4 pass 1 (12..16) is closer in beats than m4 pass 2 (28..32),
  // yet clicking m4 must stay in pass 2.
  const target = occurrenceForMeasureClick(timeline, 16, "m4");
  assert.deepEqual(target, { printedMeasureId: "m4", startBeat: 28, endBeat: 32, pass: 2 });
});

test("in a 2nd ending (volta 2), clicking back into the repeated section lands on pass 2", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  // m2-m3 repeat with 1st ending m4 and 2nd ending m5 (m5 itself only plays once, so pass is 1).
  const timeline = repeatTimeline([1, 2, 3, 4, 2, 3, 5, 6]);
  // Beat 25 is inside m5 (volta 2); clicking m2 should land on m2 pass 2 (16..20), not pass 1 (4..8).
  const target = occurrenceForMeasureClick(timeline, 25, "m2");
  assert.deepEqual(target, { printedMeasureId: "m2", startBeat: 16, endBeat: 20, pass: 2 });
});

test("in pass 1, clicking an earlier or later bar in the repeat stays in pass 1", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4]);
  // Beat 14 is mid-way through m4 pass 1 (12..16); m1 pass 2 starts right after at beat 16,
  // yet clicking m1 must stay in pass 1 (0..4).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 14, "m1"),
    { printedMeasureId: "m1", startBeat: 0, endBeat: 4, pass: 1 },
  );
  // Beat 2 is inside m1 pass 1; clicking later bar m4 stays in pass 1 (12..16).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 2, "m4"),
    { printedMeasureId: "m4", startBeat: 12, endBeat: 16, pass: 1 },
  );
});

test("two separate repeated sections keep each section's pass independent", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  // Section 1: m1-m4 pass 1 (0..16), pass 2 (16..32).
  // Section 2: m5-m8 pass 1 (32..48), pass 2 (48..64).
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8]);
  // In section 2 pass 2 (beat 56 = m7 pass 2), clicking m6 stays in section 2 pass 2 (52..56).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 56, "m6"),
    { printedMeasureId: "m6", startBeat: 52, endBeat: 56, pass: 2 },
  );
  // In section 1 pass 1 (beat 4 = m2 pass 1), clicking into section 2 goes to section 2 pass 1 (36..40).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 4, "m6"),
    { printedMeasureId: "m6", startBeat: 36, endBeat: 40, pass: 1 },
  );
  // In section 1 pass 2 (beat 20 = m2 pass 2), clicking into section 2 still starts section 2 at pass 1 (36..40).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 20, "m6"),
    { printedMeasureId: "m6", startBeat: 36, endBeat: 40, pass: 1 },
  );
  // In section 2 pass 2 (beat 56 = m7 pass 2), clicking back to section 1 lands on the nearest prior pass (m2 pass 2, 20..24).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 56, "m2"),
    { printedMeasureId: "m2", startBeat: 20, endBeat: 24, pass: 2 },
  );
});

test("single-occurrence bars and D.S. al Coda land on the right occurrence", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  // m1 (intro), m2 (Segno), m3 (To Coda), m4 (D.S.), then m2-m3 (pass 2), then m5 (Coda).
  const timeline = repeatTimeline([1, 2, 3, 4, 2, 3, 5]);
  // In D.S. pass at m3 pass 2 (beat 20), clicking intro m1 or Coda m5 lands on their sole occurrence.
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 20, "m1"),
    { printedMeasureId: "m1", startBeat: 0, endBeat: 4, pass: 1 },
  );
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 20, "m5"),
    { printedMeasureId: "m5", startBeat: 24, endBeat: 28, pass: 1 },
  );
  // In Coda (beat 25), clicking back to m2 lands on the D.S. pass (pass 2, beat 16).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 25, "m2"),
    { printedMeasureId: "m2", startBeat: 16, endBeat: 20, pass: 2 },
  );
  // Before D.S. at m4 (beat 12), clicking m2 stays in pass 1 (beat 4).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 12, "m2"),
    { printedMeasureId: "m2", startBeat: 4, endBeat: 8, pass: 1 },
  );
});

test("after D.S. when an inner repeat precedes it, clicking ahead stays after D.S.", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  // m1 (Segno), m2-m3 (repeated), m4 (To Coda), m5 (D.S. to m1), m6 (Coda).
  const timeline = repeatTimeline([1, 2, 3, 2, 3, 4, 5, 1, 2, 3, 2, 3, 4, 6]);
  // Beat 29 is inside m1 pass 2 (28..32, right after D.S.).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 29, "m2"),
    { printedMeasureId: "m2", startBeat: 32, endBeat: 36, pass: 3 },
  );
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 29, "m4"),
    { printedMeasureId: "m4", startBeat: 48, endBeat: 52, pass: 2 },
  );
});

test("handles empty timeline, unknown measure ids, and boundary beats safely", async () => {
  const { occurrenceForMeasureClick } = await loadPlaybackOrder();
  assert.equal(occurrenceForMeasureClick([], 0, "m1"), undefined);
  const timeline = repeatTimeline([1, 2, 3, 4, 1, 2, 3, 4]);
  assert.equal(occurrenceForMeasureClick(timeline, 4, "m99"), undefined);
  // At the exact end of the piece (beat 32), clicking m2 stays in pass 2 (20..24).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, 32, "m2"),
    { printedMeasureId: "m2", startBeat: 20, endBeat: 24, pass: 2 },
  );
  // Before beat 0, clicking m2 lands on pass 1 (4..8).
  assert.deepEqual(
    occurrenceForMeasureClick(timeline, -1, "m2"),
    { printedMeasureId: "m2", startBeat: 4, endBeat: 8, pass: 1 },
  );
});
