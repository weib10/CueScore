import assert from "node:assert/strict";
import test from "node:test";
import { load, near, note, perform, play, time } from "./madeUpScore.mjs";

const { scoreMetronomePattern } = await load("../app/metronome.ts");
const { scoreSecondsAtBeat } = await load("../app/scoreSync.ts");

const direction = (type) => `<direction><direction-type>${type}</direction-type></direction>`;
const words = (text) => direction(`<words>${text}</words>`);
const number = (perMinute, unit = "quarter") => direction(`<metronome><beat-unit>${unit}</beat-unit><per-minute>${perMinute}</per-minute></metronome>`);
const whole = note("C", 16);
const bars = (count, contents = whole) => Array(count).fill(contents);
const doubleLine = '<barline location="right"><bar-style>light-light</bar-style></barline>';
const marked = (duration, notations, extra = "") => (
  `<note>${extra}<pitch><step>G</step><octave>4</octave></pitch><duration>${duration}</duration><voice>1</voice><notations>${notations}</notations></note>`
);
const fermata = "<fermata/>";
const caesura = "<articulations><caesura/></articulations>";

/** The speeds as "beat:bpm", with ~ where it is not the speed of the piece. */
const speeds = (data) => data.song.tempoMap.map(({ beat, bpm, passing }) => `${near(beat)}:${Math.round(bpm * 10) / 10}${passing ? "~" : ""}`);
const speedAt = (data, beat) => near(data.song.tempoMap.filter((point) => point.beat <= beat + 1e-6).at(-1).bpm);
const seconds = (data, from, to) => near(scoreSecondsAtBeat(to, data.song.tempoMap, data.song.bpm) - scoreSecondsAtBeat(from, data.song.tempoMap, data.song.bpm));
const starts = (word, meter = time(4, 4)) => play(meter + words(word) + whole, whole).song;

test("a tempo word without a number has its usual speed, in beats of the time signature", () => {
  for (const [word, bpm] of [
    ["Largo", 50], ["Lento", 52], ["Larghetto", 60], ["Slow", 63], ["Slowly", 63], ["Adagio", 66], ["Andante", 84], ["Andantino", 92],
    ["Moderato", 112], ["Moderately", 112], ["Allegretto", 112], ["Allegro moderato", 116], ["Tempo di Marcia", 120],
    ["ALLEGRO", 126], ["Vivace", 144], ["Fast", 144], ["Presto", 176], ["Slow, but moving", 63], ["(Allegro ma non troppo)", 126],
    ["Moderately slow", 76], ["Medium slow", 76], ["Moderately fast", 126], ["Medium fast", 126],
  ]) {
    const { bpm: speed, scoreTempoAvailable, printedTempo, tempoMap } = starts(word);
    assert.deepEqual([speed, scoreTempoAvailable, printedTempo], [bpm, false, word]);
    assert.deepEqual(tempoMap, [{ beat: 0, bpm }]);
  }
  assert.equal(starts("Allegro", time(6, 8)).bpm, 189, "126 dotted quarters");
  assert.equal(starts("Allegro", time(2, 2)).bpm, 252, "126 half notes");
  for (const word of ["Maestoso", "Grandioso", "Brillante", "Broadly", "Lightly", "Gently", "Brightly", "Spirited", "Heavily", "Calmando", "Solo"]) {
    const { bpm, printedTempo } = starts(word);
    assert.deepEqual([bpm, printedTempo], [76, undefined], word);
  }
});

test("the first speed of the part is also the speed before it, and a later word changes it", () => {
  assert.deepEqual(speeds(play(time(4, 4) + whole, words("Vivace") + whole, whole, words("Andante") + whole)), ["0:144", "12:84"]);
  assert.deepEqual(speeds(play(time(4, 4) + words("Brightly") + whole, whole, whole, words("Slowly") + whole)), ["0:76", "12:63"], "a word far into the piece says nothing about its start");
  assert.deepEqual(speeds(play(time(4, 4) + whole, whole, whole, number(90) + whole)), ["0:90"], "a number does");
});

test("a word about the speed that is denied, or part of a comparison, changes nothing", () => {
  for (const word of ["no rit.", "non rit.", "senza rall.", "without accel.", "Don't rush", "Not too fast", "non troppo presto", "Half as fast", "as slow as possible",
    "slow air", "Fast tongue", "slow gliss.", "faster air", "fade slowly", "medium hard mallets", "slowly rise", "Slow vibrato",
    "rit. 2nd time only", "2nd time rit.", "rit. (last time)", "rit. on D.S.", "2nd time slower"]) {
    assert.deepEqual(speeds(play(time(4, 4) + number(100) + whole, words(word) + whole, whole)), ["0:100"], word);
  }
  assert.deepEqual(speeds(play(time(4, 4) + number(100) + whole, words("Slow down") + whole, words("a tempo") + whole)),
    speeds(play(time(4, 4) + number(100) + whole, words("rit.") + whole, words("a tempo") + whole)), "it is a rit., not the word Slow");
  assert.equal(speedAt(play(time(4, 4) + number(100) + whole, words("Slowly, with vibrato") + whole), 4), 63);
});

test("a printed number wins over the words in its bar", () => {
  const { song } = play(time(4, 4) + words("Allegro") + number(100) + whole);
  assert.deepEqual([song.bpm, song.scoreTempoAvailable, song.printedTempo], [100, true, undefined]);
  assert.deepEqual(speeds(play(time(4, 4) + number(100) + whole, words("Più mosso") + number(110) + whole, words("a tempo") + number(90) + whole)), ["0:100", "4:110", "8:90"]);
  assert.equal(starts("Allegro ♩ = 96").bpm, 76, "a number in the text says that the usual speed is not meant");
  assert.equal(starts("Allegro, 82 ca.").bpm, 76);
});

test("a speed someone set for the song goes before the usual speed of its first word", () => {
  const score = [time(4, 4) + words("Allegro") + whole, words("Andante") + whole, words("Tempo I") + whole];
  const { song } = perform(score, { manifest: { bpm: 104, bpmIsFallback: false } });
  assert.deepEqual([song.bpm, song.scoreTempoAvailable, song.printedTempo], [104, true, undefined]);
  assert.deepEqual(speeds({ song }), ["0:104", "4:84", "8:104"]);
  assert.equal(perform(score, { manifest: { bpm: 76, bpmIsFallback: true } }).song.bpm, 126);
});

test("faster and slower change the speed by a share of it", () => {
  for (const [word, bpm] of [
    ["Più mosso", 115], ["PIU MOSSO", 115], ["faster", 115], ["Meno mosso", 85], ["Slower", 85], ["Poco più mosso", 107.5], ["un poco meno mosso", 92.5],
    ["Slightly slower", 92.5], ["molto più mosso", 130], ["Più mosso (Andante)", 84],
  ]) {
    assert.deepEqual(speeds(play(time(4, 4) + number(100) + whole, words(word) + whole)), ["0:100", `4:${bpm}`], word);
  }
});

test("l'istesso tempo keeps the beat when the beat gets longer or shorter", () => {
  const sixEight = time(6, 8) + words("L'istesso tempo") + note("C", 12);
  assert.deepEqual(speeds(play(time(2, 4) + number(100) + note("C", 8), sixEight, time(2, 4) + words("L’istesso Tempo") + note("C", 8))), ["0:100", "2:150", "5:100"]);
  assert.deepEqual(speeds(play(time(2, 4) + number(100) + note("C", 8), time(3, 4) + words("L'istesso tempo") + note("C", 12))), ["0:100"]);
});

test("a tempo goes back to the speed before the last change, and Tempo I to the first speed", () => {
  const back = (first, second, ...more) => speeds(play(time(4, 4) + number(100) + whole, first + whole, second + whole, ...more)).filter((point) => !point.endsWith("~"));
  assert.deepEqual(back(words("rit."), words("a tempo")), ["0:100", "8:100"]);
  for (const word of ["A Tempo", "In tempo", "Tempo"]) assert.deepEqual(back(words("Meno mosso"), words(word)), ["0:100", "4:85", "8:100"], word);
  assert.deepEqual(back(words("Meno mosso"), words("rit."), words("atempo") + whole), ["0:100", "4:85", "12:85"], "the last gradual change goes first");
  for (const word of ["Tempo I", "Tempo 1", "Tempo primo", "(Tempo 1)", "TEMPO 1°", "Tempo Iº", "Tempo 1º"]) {
    assert.deepEqual(back(number(60), words(word)), ["0:100", "4:60", "8:100"], word);
  }
});

test("rit. slows down step by step until the next mark about the speed", () => {
  const data = play(time(4, 4) + number(100) + whole, words("rit.") + whole, words("a tempo") + whole);
  assert.deepEqual(speeds(data), [
    "0:100", "4:95.6~", "4.5:91.3~", "5:86.9~", "5.5:82.5~", "6:78.1~", "6.5:73.8~", "7:69.4~", "7.5:65~", "8:100",
  ]);
  const arrives = (word) => speedAt(play(time(4, 4) + number(100) + whole, words(word) + whole, words("a tempo") + whole), 7.9);
  for (const word of ["ritard.", "ritardando", "riten.", "rall.", "Rallentando", "allarg.", "allargando", "slargando", "calando", "morendo", "smorz.", "dim. e rit.", "allarg- Maestoso"]) {
    assert.equal(arrives(word), 65, word);
  }
  for (const word of ["accel.", "accelerando", "string.", "stringendo", "cresc. ed accel."]) assert.equal(arrives(word), 125, word);
  for (const [word, bpm] of [["poco rit.", 80], ["molto rit.", 50], ["rallentando molto", 50], ["poco accel.", 112], ["poco string.", 112], ["molto accel.", 150]]) {
    assert.equal(arrives(word), bpm, word);
  }
  for (const word of ["string. pizz.", "Strings", "Ritmo", "accent"]) assert.equal(arrives(word), 100, word);
});

test("in a text with a rit. and what comes after it, the second part counts from the next bar", () => {
  const apart = (second, first = "rit.") => speeds(play(time(4, 4) + number(100) + whole, words(first) + whole, words(second) + whole, whole));
  const together = (text) => speeds(play(time(4, 4) + number(100) + whole, words(text) + whole, whole, whole));
  assert.deepEqual(together("rit. a tempo"), apart("a tempo"));
  assert.deepEqual(together("rit. - - - Tempo I"), apart("Tempo I"));
  assert.deepEqual(together("molto rall. Adagio"), apart("Adagio", "molto rall."));
  assert.deepEqual(together("rit. poco a poco, meno mosso"), apart("meno mosso", "rit. poco a poco"));
  assert.deepEqual(together("a tempo, poco rit."), together("poco rit."), "the other way round it starts here");
});

test("a gradual change ends at a double bar line, or after sixteen quarters when nothing ends it", () => {
  const rit = time(4, 4) + number(100) + words("rit.") + whole;
  const back = (data) => speeds(data).filter((point) => !point.endsWith("~"));
  assert.deepEqual(back(play(rit, whole + doubleLine, ...bars(4))), ["0:100", "8:100"]);
  assert.deepEqual(back(play(rit, ...bars(3), '<barline location="left"><repeat direction="forward"/></barline>' + whole, ...bars(2))), ["0:100", "16:100"]);
  assert.deepEqual(back(play(rit, ...bars(9), whole + doubleLine, whole)), ["0:100", "16:100"], "44 quarters is too far away");
  assert.deepEqual(back(play(rit, ...bars(8), whole + doubleLine, whole)), ["0:100", "40:100"]);
  assert.equal(speedAt(play(rit, ...bars(2)), 11.9), 65, "up to the last note");
  const jump = '<direction><direction-type><words>D.S. al Coda</words></direction-type><sound dalsegno="s"/></direction>';
  const coda = '<direction><direction-type><coda/></direction-type><sound coda="c"/></direction>';
  assert.deepEqual(back(play(time(4, 4) + number(100) + whole, words("rit.") + whole + jump, ...bars(2))), ["0:100", "8:100"], "the music goes on somewhere else");
  assert.deepEqual(back(play(time(4, 4) + number(100) + whole, words("rit.") + whole, coda + whole, whole)), ["0:100", "8:100"], "and comes to the coda from somewhere else");
});

test("a gradual change that goes on to the end, or little by little, has no limit", () => {
  for (const word of ["rit. al fine", "rit. to the end", "rit. poco a poco"]) {
    const data = play(time(4, 4) + number(100) + words(word) + whole, ...bars(19));
    assert.equal(speedAt(data, 39.9), 82.5, word);
    assert.equal(speedAt(data, 79.9), 65, word);
    const held = play(time(4, 4) + number(100) + words(word) + whole, note("C", 12) + marked(4, fermata), ...bars(18));
    assert.equal(speedAt(held, 79.9), 65, `${word}, over a held note`);
  }
});

test("a rit. leads to the next held note, and then the speed is back", () => {
  const data = play(time(4, 4) + number(100) + whole, words("rit.") + whole, note("C", 12) + marked(4, fermata), ...bars(3));
  assert.deepEqual([7.9, 10.9, 12, 20].map((beat) => speedAt(data, beat)), [82.5, 69.375, 100, 100]);
  assert.equal(speedAt(data, 11.9), near(65 / 1.9), "and the note is held as slowly as the rit. has got");
});

test("a second rit. on the way belongs to the first, and one the other way starts from where it got to", () => {
  const once = speeds(play(time(4, 4) + number(100) + words("rit.") + whole, whole, words("a tempo") + whole));
  assert.deepEqual(speeds(play(time(4, 4) + number(100) + words("rit.") + whole, words("rall.") + whole, words("a tempo") + whole)), once);
  const data = play(time(4, 4) + number(100) + words("rit.") + whole, words("accel.") + whole, words("a tempo") + whole);
  assert.deepEqual([3.9, 7.9, 8].map((beat) => speedAt(data, beat)), [65, 81.25, 100]);
});

test("a rit. in front of a slower number or word goes all the way there", () => {
  const before = (mark, word = "rit.") => speedAt(play(time(4, 4) + number(100) + words(word) + whole, mark + whole), 3.9);
  assert.equal(before(number(40)), 40);
  assert.equal(before(words("Largo")), 50);
  assert.equal(before(number(80)), 65);
  assert.equal(before(number(200), "accel."), 200);
});

test("a fermata holds its note almost twice as long, and never more than two quarters longer", () => {
  const held = play(time(4, 4) + number(60) + note("C", 4) + marked(4, fermata) + note("D", 8), marked(16, fermata), whole);
  assert.equal(seconds(held, 0, 1), 1);
  assert.equal(seconds(held, 1, 2), 1.9);
  assert.equal(seconds(held, 2, 4), 2);
  assert.equal(seconds(held, 4, 8), 6);
  assert.equal(seconds(held, 8, 12), 4);
  assert.deepEqual(speeds(held), ["0:60", "1:31.6~", "2:60", "4:40~", "8:60"]);
  const rest = `<note><rest/><duration>16</duration><voice>1</voice><notations>${fermata}</notations></note>`;
  assert.equal(seconds(play(time(4, 4) + number(60) + rest, whole), 0, 4), 6, "also a rest");
  const chord = play(time(4, 4) + number(60) + marked(8, fermata) + marked(8, fermata, "<chord/>") + note("D", 8));
  assert.equal(seconds(chord, 0, 2), 3.8, "a chord counts once");
  const slowing = play(time(4, 4) + number(60) + words("rit.") + note("C", 8) + marked(8, fermata), words("a tempo") + whole);
  const plain = play(time(4, 4) + number(60) + words("rit.") + note("C", 8) + note("G", 8), words("a tempo") + whole);
  assert.equal(seconds(slowing, 2, 4), near(seconds(plain, 2, 4) * 1.9), "on top of a rit.");
  assert.equal(seconds(slowing, 4, 8), 4);
});

test("a caesura is a beat of silence before the next note", () => {
  const data = play(time(4, 4) + number(60) + note("C", 8) + marked(8, caesura), note("D", 16));
  const plain = play(time(4, 4) + number(60) + note("C", 8) + marked(8, ""), note("D", 16));
  assert.ok(Math.abs(seconds(data, 0, 4) - seconds(plain, 0, 4) - 1) < .05);
  const [, before, after] = data.partEvents;
  const end = before.startBeat + before.durationBeats;
  assert.ok(seconds(data, end, after.startBeat) >= 1);
  assert.equal(seconds(data, 4, 8), 4);
  // Counted in dotted quarters, the beat is one of those.
  const compound = play(time(6, 8) + number(60) + marked(12, caesura), note("D", 12));
  assert.ok(Math.abs(seconds(compound, 0, 3) - 4.5) < .05);
});

test("a fermata over a bar line is a silence too, also for the other parts, and none at the end of the piece", () => {
  const line = '<barline location="right"><fermata/></barline>';
  const slurred = `${note("C", 8)}${marked(8, '<slur type="start"/>')}${line}`;
  const data = perform([time(4, 4) + number(60) + slurred, marked(16, '<slur type="stop"/>')], {
    background: [{ name: "Flute", bars: [time(4, 4) + marked(16, "<tied type=\"start\"/>", '<tie type="start"/>'), marked(16, "<tied type=\"stop\"/>", '<tie type="stop"/>')] }],
  });
  const quiet = data.song.tempoMap.find(({ passing }) => passing).beat;
  assert.ok(quiet > 3.9 && quiet < 4 && seconds(data, quiet, 4) === 1);
  for (const { startBeat, durationBeats } of [...data.partEvents, ...data.backgroundEvents]) {
    assert.ok(startBeat >= 4 || startBeat + durationBeats <= quiet + 1e-9, "nothing sounds in it");
  }
  assert.deepEqual(speeds(play(time(4, 4) + number(60) + marked(16, caesura) + line)), ["0:60"]);
});

test("a held note before a caesura is held first, and grace notes come after the silence", () => {
  const data = play(time(4, 4) + number(60) + marked(16, fermata + caesura), whole);
  assert.ok(Math.abs(seconds(data, 0, 4) - 7) < .07);
  const grace = "<note><grace/><pitch><step>B</step><octave>4</octave></pitch><voice>1</voice></note>";
  const [first, small, main] = (({ partEvents }) => partEvents)(play(time(4, 4) + number(60) + marked(16, caesura), grace + whole));
  assert.ok(first.startBeat + first.durationBeats < small.startBeat);
  const { song } = play(time(4, 4) + number(60) + marked(16, caesura), grace + whole);
  const pause = song.tempoMap.find(({ passing }) => passing);
  assert.ok(pause.beat < small.startBeat && speedAt({ song }, small.startBeat) === 60 && main.startBeat === 4);
});

test("a trill goes on as quickly while the band slows down", () => {
  const trill = '<ornaments><trill-mark/></ornaments>';
  const { song, partEvents } = play(time(4, 4) + number(60) + whole, words("molto rit.") + marked(16, trill), words("a tempo") + whole);
  const small = partEvents.slice(1, -1).map(({ startBeat }) => seconds({ song }, 0, startBeat));
  const steps = small.slice(1).map((at, index) => at - small[index]);
  assert.ok(small.length > 60);
  for (const step of steps) assert.ok(Math.abs(step - 1 / 13) < .004, String(step));
});

test("a repeated bar has the speed it is printed under each time", () => {
  const data = play(
    time(4, 4) + number(100) + whole, words("rit.") + whole + '<barline location="right"><repeat direction="backward"/></barline>', number(90) + whole,
  );
  assert.deepEqual([0, 3.9, 7.9, 8, 11.9, 15.9, 16].map((beat) => speedAt(data, beat)), [100, 100, 65, 100, 100, 65, 90]);
});

test("the metronome takes the speed of the piece, not the one of a rit. or a held note", () => {
  const { song } = play(time(4, 4) + number(100) + whole, words("rit.") + whole, words("a tempo") + marked(16, fermata), number(60) + marked(16, fermata));
  const metronomeAt = (beat) => scoreMetronomePattern(beat, { beats: 4, beatType: 4 }, song.tempoMap, song.bpm, 1).bpm;
  assert.deepEqual([0, 4, 7.9, 8, 10, 12].map(metronomeAt), [100, 100, 100, 100, 100, 60]);
});
