import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { createStrictMinimalDomParser } from "./minimalDom.mjs";

const buildDir = mkdtempSync(join(tmpdir(), "cuescore-score-beats-"));
after(() => rmSync(buildDir, { recursive: true, force: true }));

async function load(source, name) {
  const output = join(buildDir, name);
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
    fileURLToPath(new URL(source, import.meta.url)),
    "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
  ]);
  return import(pathToFileURL(output).href);
}

const { songDataFromMusicXml } = await load("../../portable-src/songParser.ts", "song-parser.mjs");
const metronome = await load("../app/metronome.ts", "metronome.mjs");

const note = (step, duration, extra = "") => (
  `<note>${extra}<pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration><voice>1</voice></note>`
);
const time = (beats, beatType) => (
  `<attributes><divisions>4</divisions><time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time></attributes>`
);

/** A one-part song from its bars; a bar is its contents, or [attributes of <measure>, contents]. */
function play(...bars) {
  const measures = bars.map((bar, index) => {
    const [attributes, contents] = Array.isArray(bar) ? bar : [`number="${index + 1}"`, bar];
    return `<measure ${attributes}>${contents}</measure>`;
  });
  const previous = globalThis.DOMParser;
  globalThis.DOMParser = createStrictMinimalDomParser({
    totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0,
  });
  try {
    return songDataFromMusicXml(
      `<score-partwise><part-list><score-part id="P1"><part-name>Clarinet</part-name></score-part></part-list>`
      + `<part id="P1">${measures.join("")}</part></score-partwise>`,
      { id: "synthetic", title: "Synthetic", status: "confirmed", musicXml: "clarinet3.musicxml", pageUrls: [] },
    );
  } finally {
    globalThis.DOMParser = previous;
  }
}

const near = (value) => Math.round(value * 1000) / 1000;
/** The clicks as beats, the accented ones marked. */
const clicks = (data) => data.metronomeEvents.map((event) => `${near(event.startBeat)}${event.midi === 88 ? "!" : ""}`);

test("the score metronome clicks the beats of the time signature", () => {
  for (const [beats, beatType, length, expected] of [
    [4, 4, 16, ["0!", "1", "2", "3"]],
    [3, 4, 12, ["0!", "1", "2"]],
    [2, 2, 16, ["0!", "2"]],
    [3, 2, 24, ["0!", "2", "4"]],
    [6, 8, 12, ["0!", "1.5"]],
    [9, 8, 18, ["0!", "1.5", "3"]],
    [12, 8, 24, ["0!", "1.5", "3", "4.5"]],
    [3, 8, 6, ["0!", "0.5", "1"]],
    [7, 8, 14, ["0!", "0.5", "1", "1.5", "2", "2.5", "3"]],
  ]) {
    assert.deepEqual(clicks(play(time(beats, beatType) + note("C", length))), expected, `${beats}/${beatType}`);
  }
});

test("a pickup bar takes the last beats of its bar, so the accent falls on the first full bar", () => {
  const full = note("C", 16);
  // One and a half beats: the click is on beat 4, half a beat in.
  assert.deepEqual(
    clicks(play(['number="0" implicit="yes"', time(4, 4) + note("G", 2) + note("G", 4)], full)),
    ["0.5", "1.5!", "2.5", "3.5", "4.5"],
  );
  // Shorter than a beat: nothing to click before the first full bar.
  assert.deepEqual(
    clicks(play(['number="0" implicit="yes"', time(3, 4) + note("G", 2)], note("C", 12))),
    ["0.5!", "1.5", "2.5"],
  );
  // An eighth and a dotted quarter's worth in 12/8: the pickup's click is the fourth big beat.
  assert.deepEqual(
    clicks(play(['number="0" implicit="yes"', time(12, 8) + note("G", 2) + note("G", 6)], note("C", 24))),
    ["0.5", "2!", "3.5", "5", "6.5"],
  );
});

test("a short last bar starts on its first beat: it is what the pickup left over", () => {
  assert.deepEqual(
    clicks(play(time(3, 4) + note("C", 12), ['number="2" implicit="yes"', note("C", 2)])),
    ["0!", "1", "2", "3!"],
  );
});

test("the independent metronome opens in 9/8 and 12/8 and counts their big beats or every eighth", () => {
  const settingsFor = (beats) => ({
    ...metronome.scoreMetronomePattern(0, { beats, beatType: 8 }, [{ beat: 0, bpm: 180 }], 180, 1),
    volume: .5, accent: true,
  });
  for (const [beats, big] of [[6, 2], [9, 3], [12, 4]]) {
    const settings = settingsFor(beats);
    assert.equal(settings.meter, `${beats}/8`);
    assert.equal(settings.bpm, 120, "the dotted quarter's tempo");
    assert.equal(metronome.metronomeBeatCount(settings), big);
    const eighths = { ...settings, everyEighth: true };
    assert.equal(metronome.metronomeBeatCount(eighths), beats);
    assert.deepEqual(
      Array.from({ length: beats }, (_, beat) => metronome.metronomeAccent(eighths, beat)),
      Array.from({ length: beats }, (_, beat) => (beat === 0 ? 2 : beat % 3 === 0 ? 1 : 0)),
    );
  }
});
