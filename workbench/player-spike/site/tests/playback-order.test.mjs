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
