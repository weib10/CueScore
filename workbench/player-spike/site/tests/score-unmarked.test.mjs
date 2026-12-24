import assert from "node:assert/strict";
import test from "node:test";
import { near, note, perform, time } from "./madeUpScore.mjs";

const level = (sign, sound = "") => `<direction><direction-type><dynamics><${sign}/></dynamics></direction-type>${sound && `<sound dynamics="${sound}"/>`}</direction>`;
const speed = (perMinute) => `<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${perMinute}</per-minute></metronome></direction-type></direction>`;
const marked = (step, duration, notations, inside = "") => (
  `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration>${inside}<voice>1</voice><type>half</type><notations>${notations}</notations></note>`
);
const tie = (type) => `<tie type="${type}"/>`;
const barline = (location, inside) => `<barline location="${location}">${inside}</barline>`;
const secondVoice = (contents) => `<backup><duration>16</duration></backup>${contents.replaceAll("<voice>1</voice>", "<voice>2</voice>")}`;

/** Everything the player already played before it knew swells, tempo words, holds, dots and swing, and none of those. */
const bars = [
  ['number="0" implicit="yes"', time(4, 4) + speed(100) + note("G", 4)],
  ['number="1"', level("p") + note("C", 4) + marked("D", 4, "<articulations><accent/></articulations>") + level("ff", "110") + note("E", 8)],
  // Two voices: the level is printed in the first one, before the second one is written down.
  ['number="2"', barline("left", '<repeat direction="forward"/>') + note("C", 8) + level("mf") + note("D", 8) + secondVoice(note("E", 4) + note("F", 12))],
  ['number="3"', marked("G", 16, "<articulations><strong-accent/></articulations>", tie("start"))],
  ['number="4"', speed(132) + level("f") + marked("G", 4, "", tie("stop")) + marked("A", 4, '<slur type="start"/>') + marked("B", 8, '<slur type="stop"/>')
    + barline("right", '<ending number="1" type="stop"/><repeat direction="backward"/>')],
  ['number="5"', marked("C", 8, "<ornaments><trill-mark/></ornaments>")
    + `<note><grace/><pitch><step>B</step><octave>4</octave></pitch><voice>1</voice></note>` + note("A", 8)],
  ['number="6"', marked("F", 8, '<ornaments><tremolo type="single">1</tremolo></ornaments>') + marked("G", 8, "")],
];
const flute = [
  ['number="0" implicit="yes"', time(4, 4) + note("E", 4)],
  ...[1, 2, 3, 4, 5, 6].map((number) => [`number="${number}"`, level(number % 2 ? "mp" : "f") + note("C", 6) + note("E", 2) + marked("G", 8, "<articulations><accent/></articulations>")]),
];

const events = (list) => list.map(({ startBeat, durationBeats, midi, velocity, legato, ensembleGain = 1, ...rest }) => {
  assert.deepEqual(Object.keys(rest).filter((key) => key === "swell" || key === "air"), []);
  return [startBeat, durationBeats, midi, velocity, legato ? 1 : 0, ensembleGain].map(near).join(" ");
});

test("a score with none of the marks plays as it did before the player knew them", () => {
  const data = perform(bars, { background: [{ name: "Flute", bars: flute }] });
  assert.deepEqual(data.song.tempoMap, [{ beat: 0, bpm: 100 }, { beat: 13, bpm: 132 }, { beat: 17, bpm: 100 }, { beat: 25, bpm: 132 }]);
  assert.deepEqual(events(data.partEvents), [
    "0 0.96 65 0.7 0 1",
    "1 0.96 58 0.4 0 1",
    "2 0.96 60 0.448 0 1",
    "3 1.92 62 0.866 0 1",
    "5 1.92 58 0.866 0 1",
    "5 0.96 62 0.66 0 1",
    "6 2.88 63 0.66 0 1",
    "7 1.92 60 0.66 0 1",
    "9 5 65 0.792 0 1",
    "14 0.989 67 0.78 1 1",
    "15 1.92 69 0.78 1 1",
    "17 1.92 58 0.866 0 1",
    "17 0.96 62 0.66 0 1",
    "18 2.88 63 0.66 0 1",
    "19 1.92 60 0.66 0 1",
    "21 5 65 0.792 0 1",
    "26 0.989 67 0.78 1 1",
    "27 1.92 69 0.78 1 1",
    "29 0.197 58 0.78 1 1",
    "29.167 0.197 60 0.78 1 1",
    "29.335 0.197 58 0.78 1 1",
    "29.502 0.197 60 0.78 1 1",
    "29.669 0.197 58 0.78 1 1",
    "29.836 0.197 60 0.78 1 1",
    "30.004 0.197 58 0.78 1 1",
    "30.171 0.197 60 0.78 1 1",
    "30.338 0.197 58 0.78 1 1",
    "30.505 0.197 60 0.78 1 1",
    "30.673 0.167 58 0.78 1 1",
    "30.84 0.154 69 0.78 0 1",
    "31 1.92 67 0.78 0 1",
    "33 0.48 63 0.78 0 1",
    "33.5 0.48 63 0.78 0 1",
    "34 0.48 63 0.78 0 1",
    "34.5 0.48 63 0.78 0 1",
    "35 1.92 65 0.78 0 1",
  ]);
  assert.deepEqual(events(data.backgroundEvents), [
    "0 0.96 64 0.504 0 1.38",
    "1 1.44 60 0.374 0 1.38",
    "2.5 0.48 64 0.374 0 1.38",
    "3 1.92 67 0.419 0 1.38",
    "5 1.44 60 0.562 0 1.38",
    "6.5 0.48 64 0.562 0 1.38",
    "7 1.92 67 0.629 0 1.38",
    "9 1.44 60 0.374 0 1.38",
    "10.5 0.48 64 0.374 0 1.38",
    "11 1.92 67 0.419 0 1.38",
    "13 1.44 60 0.562 0 1.38",
    "14.5 0.48 64 0.562 0 1.38",
    "15 1.92 67 0.629 0 1.38",
    "17 1.44 60 0.562 0 1.38",
    "18.5 0.48 64 0.562 0 1.38",
    "19 1.92 67 0.629 0 1.38",
    "21 1.44 60 0.374 0 1.38",
    "22.5 0.48 64 0.374 0 1.38",
    "23 1.92 67 0.419 0 1.38",
    "25 1.44 60 0.562 0 1.38",
    "26.5 0.48 64 0.562 0 1.38",
    "27 1.92 67 0.629 0 1.38",
    "29 1.44 60 0.374 0 1.38",
    "30.5 0.48 64 0.374 0 1.38",
    "31 1.92 67 0.419 0 1.38",
    "33 1.44 60 0.562 0 1.38",
    "34.5 0.48 64 0.562 0 1.38",
    "35 1.92 67 0.629 0 1.38",
  ]);
});
