import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../app/practicePlace.ts", import.meta.url), "utf8");
const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { forgetPracticePlace, openingBeat, readOpenAtLast, readPracticePlace, scoreShape, writeOpenAtLast, writePracticePlace } = await import(`data:text/javascript,${encodeURIComponent(javascript)}`);

const bars = (lengths, numbers = lengths.map((_, index) => index + 1)) => {
  let beat = 0;
  return lengths.map((length, index) => ({
    occurrenceId: `play-${index + 1}`, printedMeasureId: `measure-${numbers[index]}`, printedNumber: numbers[index],
    startBeat: beat, endBeat: beat += length, pass: 1,
  }));
};
const memory = () => {
  const values = new Map();
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
};
const score = bars([4, 4, 4, 4]);
const place = { version: 1, playedAt: 5, shape: scoreShape(score), occurrenceId: "play-3" };
const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("blocked"); } };

test("a place is kept per song, comes back as it was, and can be forgotten", () => {
  const storage = memory();
  writePracticePlace(storage, "one", place);
  writePracticePlace(storage, "two", { ...place, occurrenceId: "play-2" });
  assert.deepEqual(readPracticePlace(storage, "one"), place);
  forgetPracticePlace(storage, "one");
  assert.equal(readPracticePlace(storage, "one"), null);
  assert.equal(readPracticePlace(storage, "two").occurrenceId, "play-2");
});

test("what cannot be read is no place, and blocked storage never throws", () => {
  const storage = memory();
  for (const text of ["", "{", "null", "[]", "{}", JSON.stringify({ ...place, version: 2 }), JSON.stringify({ ...place, playedAt: "5" }), JSON.stringify({ ...place, shape: 1 })]) {
    storage.values.set("practice-place:one", text);
    assert.equal(readPracticePlace(storage, "one"), null, text);
  }
  writePracticePlace(blocked, "one", place);
  forgetPracticePlace(blocked, "one");
  writeOpenAtLast(blocked, false);
  for (const none of [blocked, null]) assert.deepEqual([readPracticePlace(none, "one"), readOpenAtLast(none)], [null, true]);
});

test("the switch is on until it is turned off", () => {
  const storage = memory();
  assert.equal(readOpenAtLast(storage), true);
  writeOpenAtLast(storage, false);
  assert.equal(readOpenAtLast(storage), false);
  writeOpenAtLast(storage, true);
  assert.equal(readOpenAtLast(storage), true);
});

test("a song opens at its measure, also the second time through a repeat", () => {
  assert.equal(openingBeat(place, score), 8);
  const repeated = bars([4, 4, 4, 4], [1, 2, 1, 2]);
  assert.equal(openingBeat({ ...place, shape: scoreShape(repeated) }, repeated), 8);
});

test("it opens at the start without a place, after the last measure, and when the measures have changed", () => {
  assert.equal(openingBeat(null, score), 0);
  assert.equal(openingBeat({ ...place, occurrenceId: "play-4" }, score), 0, "left in the last measure");
  assert.equal(openingBeat({ ...place, occurrenceId: "gone" }, score), 0);
  assert.equal(openingBeat(place, []), 0);
  for (const other of [bars([4, 4, 4, 4, 4]), bars([4, 3, 4, 4]), bars([4, 4, 4, 4], [0, 1, 2, 3])]) assert.equal(openingBeat(place, other), 0);
});
