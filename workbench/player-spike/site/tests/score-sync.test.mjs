import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const siteDirectory = dirname(testDirectory);
const buildDirectory = mkdtempSync(join(tmpdir(), "clarinet-score-sync-"));
const output = join(buildDirectory, "score-sync.mjs");

execFileSync(process.execPath, [join(siteDirectory, "node_modules/esbuild/bin/esbuild"),
  join(siteDirectory, "app/scoreSync.ts"),
  "--bundle",
  "--format=esm",
  "--platform=node",
  `--outfile=${output}`,
]);

const sync = await import(pathToFileURL(output).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

const timeline = [
  { occurrenceId: "pass-1-a", printedMeasureId: "measure-a", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 },
  { occurrenceId: "pass-1-b", printedMeasureId: "measure-b", printedNumber: 2, startBeat: 4, endBeat: 8, pass: 1 },
  { occurrenceId: "pass-2-a", printedMeasureId: "measure-a", printedNumber: 1, startBeat: 8, endBeat: 12, pass: 2 },
];
const tempoMap = [{ beat: 0, bpm: 60 }, { beat: 4, bpm: 120 }];

test("keeps the score tempo curve while fitting the confirmed video endpoints", () => {
  const segment = {
    id: "whole",
    name: "whole",
    startSeconds: 10,
    endSeconds: 18,
    scoreStartOccurrenceId: "pass-1-a",
    scoreEndOccurrenceId: "pass-1-b",
    confirmed: true,
  };

  assert.equal(sync.scoreSecondsAtBeat(8, tempoMap, 76), 6);
  assert.equal(sync.videoTimeToBeat({
    videoSeconds: 14,
    segment,
    timeline,
    tempoMap,
    fallbackBpm: 76,
  }), 3);
  assert.ok(Math.abs(sync.beatToVideoTime({
    beat: 6,
    segment,
    timeline,
    tempoMap,
    fallbackBpm: 76,
  }) - (10 + 8 * 5 / 6)) < .0001);
});

test("uses the selected repeat occurrence instead of only the printed measure number", () => {
  const segment = {
    id: "repeat-two",
    name: "second pass",
    startSeconds: 30,
    endSeconds: 34,
    scoreStartOccurrenceId: "pass-2-a",
    scoreEndOccurrenceId: "pass-2-a",
    confirmed: true,
  };

  assert.deepEqual(sync.occurrenceBounds(timeline, segment), { startBeat: 8, endBeat: 12 });
  assert.equal(sync.videoTimeToBeat({
    videoSeconds: 30,
    segment,
    timeline,
    tempoMap,
    fallbackBpm: 76,
  }), 8);
  assert.equal(sync.videoTimeToBeat({
    videoSeconds: 34,
    segment,
    timeline,
    tempoMap,
    fallbackBpm: 76,
  }), 12);
});
