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

const repeatStart = '<barline location="left"><repeat direction="forward"/></barline>';
const repeatEnd = '<barline location="right"><repeat direction="backward"/></barline>';

test("a short bar before a repeat sign, or one that the next bar completes, starts on its first beat", () => {
  // The pickup's beat is left out of the bar that repeats back to it.
  assert.deepEqual(
    clicks(play(
      ['number="0" implicit="yes"', time(4, 4) + note("G", 4)], repeatStart + note("C", 16),
      ['number="2" implicit="yes"', note("C", 12) + repeatEnd],
    )).slice(0, 8),
    ["0", "1!", "2", "3", "4", "5!", "6", "7"],
  );
  // One printed bar cut in two by the repeat signs: the second half goes on counting.
  assert.deepEqual(
    clicks(play(
      time(4, 4) + note("C", 16), ['number="2" implicit="yes"', note("C", 6)],
      ['number="X1" implicit="yes"', repeatStart + note("C", 10)], note("C", 16) + repeatEnd,
    )).slice(0, 9),
    ["0!", "1", "2", "3", "4!", "5", "6", "7", "8!"],
  );
});

test("a pickup to a new section ends the bar before that section", () => {
  assert.deepEqual(
    clicks(play(time(4, 4) + note("C", 16), ['number="2" implicit="yes"', note("G", 8)], note("C", 16))),
    ["0!", "1", "2", "3", "4", "5", "6!", "7", "8", "9"],
  );
  // Also when a full bar of the new section's shorter meter would fit in what the pickup leaves.
  assert.deepEqual(
    clicks(play(time(4, 4) + note("C", 16), ['number="2" implicit="yes"', note("G", 4)], time(3, 4) + note("C", 12))),
    ["0!", "1", "2", "3", "4", "5!", "6", "7"],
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

const grace = (step) => `<note><grace/><pitch><step>${step}</step><octave>4</octave></pitch><voice>1</voice></note>`;
const midiOf = { C: 60, D: 62, E: 64, F: 65, G: 67, A: 69, B: 71 };
/** The part's notes as step, start and end in beats. The song's part sounds a tone lower than it is written. */
const notes = (data) => data.partEvents.map((event) => [
  Object.keys(midiOf).find((step) => midiOf[step] === event.midi + 2),
  near(event.startBeat), near(event.startBeat + event.durationBeats),
]);

test("a grace note sounds just before its note and takes its time from the note before", () => {
  const [before, small, main] = notes(play(time(4, 4) + note("C", 8) + grace("B") + note("A", 8)));
  assert.deepEqual(small.slice(0, 2), ["B", 1.84]);
  assert.ok(small[2] <= 2, "it has ended when its note starts");
  assert.ok(before[2] <= 1.84, "the note before makes room");
  assert.deepEqual(main.slice(0, 2), ["A", 2], "its note stays on the beat");
  const data = play(time(4, 4) + note("C", 8) + grace("B") + note("A", 8));
  assert.deepEqual(data.partEvents.map((event) => event.leadsTo), [undefined, 2, undefined], "it says which note it belongs to");
});

test("several grace notes follow each other", () => {
  const played = notes(play(time(4, 4) + note("C", 8) + grace("F") + grace("G") + note("F", 8)));
  assert.deepEqual(played.map(([step, start]) => [step, start]), [["C", 0], ["F", 1.68], ["G", 1.84], ["F", 2]]);
  assert.ok(played[1][2] <= 1.84);
});

test("a grace note before the first note of a bar sounds in the bar before, also when it is written there", () => {
  for (const bars of [
    [time(4, 4) + note("C", 16), grace("B") + note("A", 16)],
    [time(4, 4) + note("C", 16) + grace("B"), note("A", 16)],
  ]) {
    const data = play(...bars);
    assert.deepEqual(notes(data).map(([step, start]) => [step, start]), [["C", 0], ["B", 3.84], ["A", 4]]);
    assert.equal(data.timeline[1].startBeat, 4, "the bars keep their length");
    // Written after the last note of a bar (the end of a trill) it belongs to that bar, not to the next note.
    assert.equal(data.partEvents[1].leadsTo, bars[0].includes("<grace/>") ? undefined : 4);
  }
});

test("a grace note never takes more than half of a short note before it", () => {
  const played = notes(play(time(4, 4) + note("C", 1) + grace("F") + grace("G") + note("A", 15)));
  assert.deepEqual(played.map(([step, start]) => [step, start]), [["C", 0], ["F", .125], ["G", .188], ["A", .25]]);
});

test("with nothing before it, a grace note starts on the beat and its note follows", () => {
  const [small, main] = notes(play(time(4, 4) + grace("B") + note("A", 16)));
  assert.deepEqual(small.slice(0, 2), ["B", 0]);
  assert.deepEqual(main.slice(0, 2), ["A", .16]);
  assert.ok(main[2] <= 4);
});

/** A note with a tremolo sign: `kind` is start or stop (two notes in alternation) or single (one note repeated). */
const tremolo = (step, duration, type, kind, strokes, { inside = "", notations = "", extra = "" } = {}) => (
  `<note>${extra}<pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration>${inside}<voice>1</voice><type>${type}</type>`
  + `<notations>${notations}<ornaments><tremolo type="${kind}">${strokes}</tremolo></ornaments></notations></note>`
);
const steps = (data) => notes(data).map(([step]) => step).join("");
const starts = (data) => notes(data).map(([, start]) => start);

test("a tremolo between two half notes alternates them in sixteenths for one half note", () => {
  const pair = tremolo("A", 4, "half", "start", 2, { notations: '<slur type="start"/><articulations><accent/></articulations>' })
    + tremolo("G", 4, "half", "stop", 2, { notations: '<slur type="stop"/>' });
  const data = play(time(4, 4) + pair + pair, note("C", 16));
  assert.equal(steps(data), "AGAGAGAGAGAGAGAGC");
  assert.deepEqual(starts(data), [...Array.from({ length: 16 }, (_, index) => index / 4), 4]);
  const [first, second, third] = data.partEvents;
  assert.ok(first.velocity > second.velocity, "the accent is for the first note only");
  assert.equal(second.velocity, third.velocity);
  assert.ok(data.partEvents.slice(0, 16).every((event) => event.legato), "the notes are slurred together");
  assert.deepEqual(data.timeline.map((bar) => bar.startBeat), [0, 4], "the bars keep their length");
});

test("three strokes are thirty-seconds, and the flags of short notes count as strokes", () => {
  const half = play(time(2, 4) + tremolo("F", 4, "half", "start", 3) + tremolo("G", 4, "half", "stop", 3));
  assert.equal(steps(half), "FG".repeat(8));
  assert.equal(starts(half)[1], .125);
  const eighths = play(time(1, 4) + tremolo("F", 1, "eighth", "start", 2) + tremolo("G", 1, "eighth", "stop", 2));
  assert.deepEqual(starts(eighths), [0, .125, .25, .375]);
});

test("a tremolo on one stem repeats its note, with every note of the chord", () => {
  const data = play(time(4, 4) + tremolo("C", 4, "quarter", "single", 1) + note("E", 4, "<chord/>") + note("D", 8));
  assert.equal(steps(data), "CECED");
  assert.deepEqual(starts(data), [0, 0, .5, .5, 1]);
});

test("a tied tremolo keeps repeating in the next bar", () => {
  const data = play(
    time(1, 4) + tremolo("C", 4, "quarter", "single", 1, { inside: '<tie type="start"/>' }),
    tremolo("C", 4, "quarter", "single", 1, { inside: '<tie type="stop"/>' }),
  );
  assert.deepEqual(starts(data), [0, .5, 1, 1.5]);
});

test("a tremolo that starts or stops without its other note is played as written", () => {
  const data = play(time(4, 4) + tremolo("F", 8, "half", "start", 3) + note("G", 4) + tremolo("A", 4, "quarter", "stop", 3));
  assert.deepEqual(notes(data).map(([step, start]) => [step, start]), [["F", 0], ["G", 2], ["A", 3]]);
});

const key = (fifths) => `<attributes><key><fifths>${fifths}</fifths></key></attributes>`;
/** A note with an ornament, its marks as MusicXML. */
const ornamented = (step, duration, marks, { alter = "", inside = "" } = {}) => (
  `<note><pitch><step>${step}</step>${alter && `<alter>${alter}</alter>`}<octave>4</octave></pitch><duration>${duration}</duration>${inside}<voice>1</voice>`
  + `<notations><ornaments>${marks}</ornaments></notations></note>`
);
const midis = (data) => data.partEvents.map((event) => event.midi + 2);
/** How the notes of a trill differ from the first one. */
const upper = (data) => midis(data)[1] - midis(data)[0];
const trill = "<trill-mark/>";

test("a trill alternates with the note above, about thirteen notes a second, and ends on its own note", () => {
  const data = play(`<direction><sound tempo="60"/></direction>${time(4, 4)}` + ornamented("G", 8, trill) + note("C", 8));
  const played = notes(data).slice(0, -1);
  assert.equal(played.length, 25, "two seconds");
  assert.deepEqual([...new Set(played.filter((_, index) => index % 2 === 0).map(([step]) => step))], ["G"]);
  assert.deepEqual([...new Set(played.filter((_, index) => index % 2).map(([step]) => step))], ["A"]);
  assert.ok(played.at(-1)[2] <= 2, "it leaves the next note alone");
  assert.equal(notes(data).at(-1)[1], 2);
});

test("a trill's upper note follows the key, the accidentals of its bar and the one printed at the sign", () => {
  const alone = time(4, 4) + ornamented("E", 16, trill);
  assert.equal(upper(play(alone)), 1);
  assert.equal(upper(play(key(1) + alone)), 2, "F sharp in G major");
  assert.equal(upper(play(key(-1) + time(4, 4) + ornamented("A", 16, trill))), 1, "B flat in F major");
  assert.equal(upper(play(time(4, 4) + ornamented("B", 16, trill))), 1, "over the octave");
  assert.equal(upper(play(alone.replace(trill, `${trill}<accidental-mark>sharp</accidental-mark>`))), 2);
  const flatB = note("B", 8).replace("</step>", "</step><alter>-1</alter>");
  const data = play(time(4, 4) + flatB + ornamented("A", 8, trill), ornamented("A", 16, trill));
  assert.equal(midis(data)[2] - midis(data)[1], 1, "the flat still counts");
  assert.equal(midis(data).at(-2) - midis(data).at(-1), 2, "but not in the next bar");
});

test("a trill runs on over a tie, and a short last note is held plain", () => {
  const tie = (...types) => ({ inside: types.map((type) => `<tie type="${type}"/>`).join("") });
  const tied = (step, duration) => note(step, duration).replace("<voice>", '<tie type="stop"/><voice>');
  const long = play(time(4, 4) + ornamented("G", 16, trill, tie("start")), tied("G", 16));
  assert.ok(notes(long).filter(([, start]) => start >= 4).length > 10);
  const landing = play(time(4, 4) + ornamented("G", 16, trill, tie("start")), tied("G", 2) + note("C", 14));
  const inBar = notes(landing).filter(([, start]) => start >= 4);
  assert.deepEqual(inBar.map(([step]) => step), ["C"], "nothing is struck in the second bar before the C");
  const [step, , end] = notes(landing).filter(([, start]) => start < 4).at(-1);
  assert.equal(step, "G");
  assert.ok(end > 4.4, "its last note is held into the next bar");
});

test("a trill stops for the grace notes that end it", () => {
  const played = notes(play(time(4, 4) + ornamented("G", 8, trill) + grace("F") + grace("G") + note("A", 8)));
  assert.deepEqual(played.slice(-3).map(([step, start]) => [step, start]), [["F", 1.68], ["G", 1.84], ["A", 2]]);
  assert.ok(played.slice(0, -3).every(([, , end]) => end <= 1.68));
});

test("turns and mordents are quick notes at the start, and the rest of the note is held", () => {
  const steps = (mark) => notes(play(time(4, 4) + ornamented("G", 16, mark)));
  assert.equal(steps("<turn/>").map(([step]) => step).join(""), "AGFG");
  assert.equal(steps("<inverted-turn/>").map(([step]) => step).join(""), "FGAG");
  assert.equal(steps("<delayed-turn/>").map(([step]) => step).join(""), "GAGFG");
  assert.equal(steps("<mordent/>").map(([step]) => step).join(""), "GFG");
  assert.equal(steps("<inverted-mordent/>").map(([step]) => step).join(""), "GAG");
  const [, , last] = steps("<mordent/>");
  assert.ok(last[1] < .5 && last[2] > 3.8);
  assert.ok(steps("<delayed-turn/>")[1][1] > 3);
});
