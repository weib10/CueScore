import assert from "node:assert/strict";
import test from "node:test";
import { near, note, perform, play, time } from "./madeUpScore.mjs";

const words = (text) => `<direction><direction-type><words>${text}</words></direction-type></direction>`;
const rest = (duration) => `<note><rest/><duration>${duration}</duration><voice>1</voice></note>`;
const marked = (step, duration, notations, inside = "", first = "") => (
  `<note>${first}<pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration>${inside}<voice>1</voice><type>quarter</type>`
  + `<notations>${notations}</notations></note>`
);
const dot = "<articulations><staccato/></articulations>";
const slur = (type) => `<slur type="${type}" number="1"/>`;
const bar = time(4, 4);
const eighths = (count) => note("C", 2).repeat(count);
const again = '<barline location="right"><repeat direction="backward"/></barline>';

test("PDF positions match written chords regardless of order, skip graces and reject edited notes", () => {
  const head = (pitch) => ({ pitch, voice: "1", alter: 0, duration: 1, x: .2, y: .5, width: .1, height: .1, path: "M0 0L1 0L1 1Z" });
  const noteStops = [{ beat: 0, x: .2, glyphs: [head("E4"), head("C4")] }, { beat: 1, x: .7, glyphs: [{ ...head(null), x: .7, duration: 3 }] }];
  const measureMap = { source: "pdf-vector-v1", measures: [{ sequenceIndex: 0, pageIndex: 0,
    rect: { x: 0, y: 0, width: 1, height: 1 }, noteStops }] };
  const positions = (pitch) => perform([bar + note("D", 0, "<grace/>") + note(pitch, 4) + note("E", 4, "<chord/>") + rest(12)],
    { measureMap }).measureRects[0].noteStops;
  assert.deepEqual(positions("C"), noteStops);
  assert.equal(positions("G"), undefined);
  noteStops[1].glyphs[0].duration = 2;
  assert.equal(positions("C"), undefined, "a changed rest must not light up");
  noteStops[1].glyphs[0].duration = 3;
  noteStops[1].x = .1;
  assert.equal(positions("C"), undefined);
  noteStops[1].x = .7;
  noteStops[0].glyphs[0].voice = "2";
  assert.equal(positions("C"), undefined);
});

test("a printed multi-rest stays lit only if all its hidden bars still match", () => {
  const measureMap = { source: "pdf-vector-v1", measures: [0, 1].map((sequenceIndex) => ({
    sequenceIndex, pageIndex: 0, rect: { x: 0, y: 0, width: 1, height: 1 },
    noteStops: [{ beat: 0, x: .5, span: 2, glyphs: [{ pitch: null, voice: "1", alter: 0,
      duration: 4, x: .5, y: .5, width: .6, height: .1, path: "M0 0L1 0L1 1L0 1Z" }] }],
  })) };
  const positions = (last) => perform([bar + rest(16), last], { measureMap }).measureRects[0].noteStops;
  assert.equal(positions(rest(16))[0].span, 2);
  assert.equal(positions(note("C", 16)), undefined);
});

const lengths = (data) => data.partEvents.map(({ durationBeats }) => near(durationBeats));
const starts = (events) => events.map(({ startBeat }) => near(startBeat));

test("a dot shortens its note to half, less under a slur or with a line", () => {
  assert.deepEqual(lengths(play(bar + marked("C", 4, dot) + note("D", 4) + marked("E", 8, dot))), [.5, .96, 1]);
  assert.deepEqual(lengths(play(bar + marked("C", 4, "<articulations><staccatissimo/></articulations>") + note("D", 12))), [.3, 2.88]);
  assert.deepEqual(lengths(play(bar + marked("C", 4, "<articulations><staccato/><tenuto/></articulations>") + note("D", 12))), [.7, 2.88]);
  // Under a slur, without the overlap that joins the other notes.
  const slurred = play(bar + marked("C", 4, slur("start")) + marked("D", 4, dot) + marked("E", 8, slur("stop") + dot));
  assert.deepEqual(lengths(slurred), [.989, .7, 1.4]);
});

test("a mark on one note of a chord is for all its notes", () => {
  const accent = "<articulations><accent/></articulations>";
  const chord = (first, second) => (
    play(bar + marked("C", 4, first) + marked("E", 4, second, "", "<chord/>") + note("G", 12)).partEvents.slice(0, 2)
  );
  const [plain] = chord("", "");
  for (const [low, high] of [chord(dot, ""), chord("", dot)]) {
    assert.deepEqual([low.durationBeats, high.durationBeats], [.5, .5]);
    assert.equal(low.velocity, high.velocity);
  }
  for (const [low, high] of [chord(accent, ""), chord("", accent)]) {
    assert.ok(low.velocity > plain.velocity);
    assert.equal(low.velocity, high.velocity);
  }
  // The end of the slur is written on the first note only, too.
  const slurred = play(bar + marked("G", 4, slur("start")) + marked("C", 4, slur("stop") + dot) + marked("E", 4, "", "", "<chord/>") + rest(8));
  assert.deepEqual(lengths(slurred).slice(1), [.7, .7]);
});

test("a dot on the last note of a tie shortens that part of it only", () => {
  const tied = (first, last) => lengths(play(bar + marked("C", 16, first, '<tie type="start"/>'), marked("C", 4, last, '<tie type="stop"/>') + rest(12)));
  assert.deepEqual(tied("", dot), [4.5]);
  assert.deepEqual(tied(dot, ""), [5], "one on its first note is not for the length");
});

test("a dot does not shorten the strokes of a tremolo", () => {
  const strokes = (notations) => lengths(play(bar + marked("C", 16, `<ornaments><tremolo type="single">1</tremolo></ornaments>${notations}`)));
  assert.deepEqual(strokes(dot), strokes(""));
});

test("a cello plucks from pizz. to arco, and no other instrument does", () => {
  const cello = (...bars) => perform(bars, { manifest: { instrument: "cello" } }).partEvents.map(({ plucked }) => (plucked ? "p" : "b")).join("");
  const [quarters, half] = [note("C", 4), note("C", 8)];
  const four = quarters.repeat(4);
  assert.equal(cello(bar + four), "bbbb");
  // In the middle of a bar, over the bar lines, and back in the middle of a bar.
  assert.equal(cello(bar + quarters + words("pizz.") + quarters.repeat(3), four, quarters.repeat(2) + words("arco") + half), "bppp" + "pppp" + "ppb");
  // A repeat plays each bar the way it is printed, whatever came just before.
  assert.equal(cello(bar + four, words("pizz.") + four + again, words("arco") + four), "bbbb" + "pppp" + "bbbb" + "pppp" + "bbbb");
  // For both voices, also for the one that is written before the word.
  const second = (step) => note(step, 8).replace("<voice>1<", "<voice>2<");
  const back = "<backup><duration>16</duration></backup>";
  const twoVoices = perform([bar + half + half + back + second("E") + words("pizz.") + second("E")], { manifest: { instrument: "cello" } });
  assert.deepEqual(twoVoices.partEvents.map(({ startBeat, plucked }) => [startBeat, Boolean(plucked)]).sort(), [[0, false], [0, false], [2, true], [2, true]]);
  // One that names its voice is for that voice only: the other one goes on with the bow. An arco without a voice ends it.
  const lower = words("pizz.").replace("</direction>", "<voice>2</voice></direction>");
  const divided = half + half + back + second("E") + second("E");
  const byVoice = perform([bar + lower + divided, divided, words("arco") + divided], { manifest: { instrument: "cello" } }).partEvents;
  for (const [midi, played] of [[60, "bbbbbb"], [64, "ppppbb"]]) {
    assert.equal(byVoice.filter((event) => event.midi === midi).map(({ plucked }) => (plucked ? "p" : "b")).join(""), played);
  }
  for (const text of ["pizz.", "Pizz", "pizzicato", "f pizz.", "pizz. sempre"]) assert.equal(cello(bar + words(text) + four), "pppp", text);
  for (const text of ["l.h. pizz.", "senza pizz.", "quasi pizz.", "pizza"]) assert.equal(cello(bar + words(text) + four), "bbbb", text);
  for (const text of ["arco", "Arco.", "col arco", "mf arco"]) assert.equal(cello(bar + words("pizz.") + half + words(text) + half), "pb", text);
  assert.ok(play(bar + words("pizz.") + four).partEvents.every((event) => !("plucked" in event)), "a clarinet has no strings");
});

test("the other parts of a full score play short notes too", () => {
  const data = perform([bar + note("C", 16)], { background: [{ name: "Flute", bars: [bar + marked("E", 4, dot) + note("G", 12)] }] });
  assert.deepEqual(data.backgroundEvents.map(({ durationBeats }) => near(durationBeats)), [.5, 2.88]);
});

test("in swing the second eighth comes two thirds through its quarter", () => {
  for (const word of ["Swing", "Medium Swing", "SHUFFLE", "Moderate swing feel"]) {
    const data = play(bar + words(word) + eighths(4) + note("D", 8));
    assert.deepEqual(starts(data.partEvents), [0, .667, 1, 1.667, 2], word);
    assert.deepEqual(lengths(data), [.64, .32, .64, .32, 1.92], word);
  }
  // It goes on in the next bars, until it says straight.
  assert.deepEqual(starts(play(bar + words("Swing") + note("C", 16), eighths(8), words("Straight 8ths") + eighths(8)).partEvents), [
    0, 4, 4.667, 5, 5.667, 6, 6.667, 7, 7.667, 8, 8.5, 9, 9.5, 10, 10.5, 11, 11.5,
  ]);
  for (const word of ["No swing", "Even 8ths", "even eighths", "Rock", "Slow Rock", "Latin", "Bossa Nova", "Funk"]) {
    assert.deepEqual(starts(play(bar + words("Swing") + eighths(8), words(word) + eighths(8)).partEvents).slice(8), [4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5], word);
  }
  assert.deepEqual(starts(play(bar + words("Swing") + note("C", 16), words("Straight ahead") + eighths(8)).partEvents).slice(1, 3), [4, 4.667]);
  for (const word of ["Swing 16ths", "Swing the 16ths", "16th shuffle"]) assert.deepEqual(starts(play(bar + words(word) + eighths(8)).partEvents).slice(0, 3), [0, .5, 1], word);
  for (const word of ["Rock Shuffle", "Latin Swing"]) assert.deepEqual(starts(play(bar + words(word) + eighths(2) + note("D", 12)).partEvents), [0, .667, 1], word);
  assert.deepEqual(starts(play(bar + words("No swing") + eighths(2) + note("D", 12)).partEvents), [0, .5, 1]);
  assert.equal(play(bar + words("Medium Swing") + note("C", 16)).song.bpm, 112);
  assert.equal(play(bar + words("Moderate Swing") + note("C", 16)).song.bpm, 112);
});

test("a quarter with sixteenths or a triplet is played as written, and so is a meter in eighths", () => {
  const sixteenths = note("C", 1).repeat(2) + note("C", 2) + eighths(2) + note("D", 8);
  assert.deepEqual(starts(play(bar + words("Swing") + sixteenths).partEvents), [0, .25, .5, 1, 1.667, 2]);
  const triplet = '<attributes><divisions>6</divisions><time><beats>2</beats><beat-type>4</beat-type></time></attributes>';
  assert.deepEqual(starts(play(triplet + words("Swing") + note("C", 2).repeat(3) + note("C", 3).repeat(2)).partEvents), [0, .333, .667, 1, 1.667]);
  assert.deepEqual(starts(play(time(6, 8) + words("Swing") + eighths(6)).partEvents), [0, .5, 1, 1.5, 2, 2.5]);
});

test("a syncopation, a tie and a pickup swing with the beat", () => {
  assert.deepEqual(starts(play(bar + words("Swing") + eighths(1) + note("D", 4) + eighths(1) + note("E", 8)).partEvents), [0, .667, 1.667, 2]);
  const tied = play(bar + words("Swing") + eighths(1) + marked("D", 2, "", '<tie type="start"/>') + marked("D", 2, "", '<tie type="stop"/>') + eighths(1) + note("E", 8));
  assert.deepEqual(starts(tied.partEvents), [0, .667, 1.667, 2]);
  // An eighth in front of the first bar is the second one of its quarter.
  const pickup = play(['number="0" implicit="yes"', bar + words("Swing") + eighths(1)], ['number="1"', eighths(2) + note("D", 12)]);
  assert.deepEqual(starts(pickup.partEvents), [.167, .5, 1.167, 1.5]);
});

test("the other parts swing in the same bars, and the playhead stands on the note that sounds", () => {
  const data = perform([bar + words("Swing") + eighths(8), words("Straight") + eighths(8)], {
    background: [{ name: "Flute", bars: [bar + note("E", 2) + note("E", 2) + note("E", 1).repeat(4) + note("G", 8), eighths(8)] }],
    measureMap: { measures: [0, 1].map((index) => ({ pageIndex: 0, rect: { x: 100 + 400 * index, y: 100, width: 400, height: 80 } })) },
  });
  assert.deepEqual(starts(data.backgroundEvents).slice(0, 8), [0, .667, 1, 1.25, 1.5, 1.75, 2, 4]);
  const anchors = (index) => data.measureRects[index].beatCurve.map(([beat]) => near(beat * 4)).filter((beat) => beat > 0 && beat < 4);
  assert.deepEqual(anchors(0), starts(data.partEvents).slice(1, 8));
  assert.deepEqual(anchors(1), [.5, 1, 1.5, 2, 2.5, 3, 3.5]);
});

test("notes for one time through are silent the other times", () => {
  /** In which times through the second of two repeated bars its note sounds. */
  const heard = (text, times = 2) => {
    const data = play(bar + note("C", 16), words(text) + note("D", 16) + `<barline location="right"><repeat direction="backward" times="${times}"/></barline>`);
    return data.partEvents.filter(({ startBeat }) => startBeat % 8 === 4).map(({ startBeat }) => (startBeat + 4) / 8);
  };
  for (const text of ["2nd time only", "(2nd time only)", "play 2nd time", "Second time only", "D.S. time only", "tacet 1st time", "1st time: rest", "1st time tacet", "2nd x only", "2x only"]) {
    assert.deepEqual(heard(text), [2], text);
  }
  for (const text of ["1st time only", "Play 1st time, tacet 2nd time", "Play 1st time, rest 2nd time"]) assert.deepEqual(heard(text), [1], text);
  assert.deepEqual(heard("2nd &amp; 3rd time only", 3), [2, 3]);
  assert.deepEqual(heard("D.S. time only", 3), [3], "the last one");
  assert.deepEqual(heard("3rd time only"), [1, 2], "a time that does not come");
  for (const text of ["Play 3 times", "play 3x", "3 times"]) assert.deepEqual(heard(text, 3), [1, 2, 3], `${text}: how often, not when`);
  for (const text of ["(D.S. time)", "2nd time", "8va 2nd time only", "1st only", "Take your time"]) assert.deepEqual(heard(text), [1, 2], text);
});

test("what is for one time ends at a whole bar of rest, at the next such text or at the repeat sign, and means nothing in a bar played once", () => {
  const sounding = (...contents) => starts(play(...contents).partEvents).filter((beat) => beat < 16);
  assert.deepEqual(sounding(bar + note("C", 8) + words("2nd time only") + note("D", 8), note("E", 16), rest(16), note("F", 16) + again), [0, 12]);
  assert.deepEqual(sounding(bar + words("2nd time only") + note("C", 16), words("1st time only") + note("E", 16), rest(16), note("F", 16) + again), [4, 12]);
  assert.deepEqual(sounding(bar + words("2nd time only") + note("C", 16), note("E", 16)), [0, 4]);
  for (const text of ["Both times", "play both x", "(every time)"]) {
    assert.deepEqual(sounding(bar + words("2nd time only") + note("C", 16), words(text) + note("E", 16), note("F", 16), note("G", 16) + again), [4, 8, 12], text);
  }
  const twoRepeats = play(bar + words("2nd time only") + note("C", 16) + again, `<barline location="left"><repeat direction="forward"/></barline>${note("E", 16)}${again}`);
  assert.deepEqual(starts(twoRepeats.partEvents), [4, 8, 12]);
});

test("a diamond or cross head in a woodwind part is air", () => {
  const headed = (head) => marked("C", 4, "", "").replace("<notations>", `<notehead>${head}</notehead><notations>`);
  const score = [bar + headed("diamond") + headed("x") + headed("cross") + headed("normal")];
  assert.deepEqual(play(...score).partEvents.map(({ air }) => air), [true, true, true, undefined]);
  assert.deepEqual(perform(score, { manifest: { instrument: "cello" } }).partEvents.map(({ air }) => air), Array(4).fill(undefined), "on a cello it is a harmonic");
  const { backgroundEvents } = perform([bar + note("C", 16)], { background: [{ name: "Flute", bars: score }] });
  assert.deepEqual(backgroundEvents.map(({ air }) => air), Array(4).fill(undefined));
});
