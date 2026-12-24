import assert from "node:assert/strict";
import test from "node:test";
import { near, note, perform, play, time } from "./madeUpScore.mjs";

const direction = (type, rest = "") => `<direction><direction-type>${type}</direction-type>${rest}</direction>`;
const sign = (name, rest) => direction(`<dynamics><${name}/></dynamics>`, rest);
const words = (text) => direction(`<words>${text}</words>`);
const louder = direction('<wedge type="crescendo" number="1"/>');
const softer = direction('<wedge type="diminuendo" number="1"/>');
const stop = direction('<wedge type="stop" number="1"/>');
const rest = (duration) => `<note><rest/><duration>${duration}</duration><voice>1</voice></note>`;
const quarters = (count) => note("C", 4).repeat(count);
const bar = time(4, 4);
const marked = (step, duration, notations, inside = "") => (
  `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration>${inside}<voice>1</voice><type>half</type><notations>${notations}</notations></note>`
);
const tie = (type) => `<tie type="${type}"/>`;

const [pp, p, mp, mf, f, ff] = [.32, .4, .52, .66, .78, .9];
/** How loud each note starts. */
const loud = (data) => data.partEvents.map(({ velocity }) => near(velocity));
/** One note's loudness: its start, then [beat, loudness] where it changes direction or stops changing. */
const course = ({ velocity, swell = [] }) => [near(velocity), ...swell.map((point) => [near(point.beat), near(point.velocity)])];
const courses = (data) => data.partEvents.map(course);

test("a hairpin goes in a straight line from the loudness at its start to the level at its end", () => {
  assert.deepEqual(courses(play(bar + sign("p") + louder + quarters(4) + stop, sign("f") + note("C", 16))), [
    [p, [1, .495]], [.495, [2, .59]], [.59, [3, .685]], [.685, [4, f]], [f],
  ]);
  assert.deepEqual(loud(play(bar + sign("f") + softer + quarters(4) + stop, sign("p") + note("C", 16))), [f, .685, .59, .495, p]);
  assert.deepEqual(courses(play(bar + sign("p") + louder + note("C", 16) + stop, sign("f") + note("C", 16)))[0], [p, [4, f]], "also inside one note");
  // The level may stand up to a quarter behind the end of the hairpin.
  assert.deepEqual(loud(play(bar + sign("p") + louder + quarters(3) + stop + quarters(1), sign("f") + note("C", 16))), [p, .527, .653, f, f]);
});

test("a hairpin without a level at its end changes one step, and a rest of a quarter brings the printed level back", () => {
  assert.deepEqual(loud(play(bar + sign("mf") + louder + quarters(2) + stop + quarters(2), quarters(2) + rest(2) + note("D", 2) + rest(4), note("E", 16))), [
    mf, .72, f, f, f, f, f, mf,
  ]);
  assert.deepEqual(loud(play(bar + sign("mf") + softer + quarters(1) + stop + quarters(1) + rest(4) + quarters(1))), [mf, mp, mf]);
});

test("a second hairpin the other way starts from where the first one got to", () => {
  // < > under two half notes, and after it the music is as loud as before.
  assert.deepEqual(courses(play(bar + sign("p") + louder + note("C", 8) + stop + softer + note("D", 8) + stop, note("E", 16))), [
    [p, [2, mp]], [mp, [4, p]], [p],
  ]);
});

test("unmarked hairpins one after another start from the printed level each time", () => {
  const swell = louder + quarters(2) + stop + quarters(2);
  assert.deepEqual(loud(play(bar + sign("p") + swell, swell, swell)), Array(3).fill([p, .46, mp, mp]).flat());
});

test("a crescendo in front of a softer level still gets louder, and the level is there when it is printed", () => {
  assert.deepEqual(loud(play(bar + sign("mf") + louder + quarters(4) + stop, sign("p") + quarters(4))), [mf, .69, .72, .75, p, p, p, p]);
  assert.deepEqual(loud(play(bar + sign("p") + words("dim.") + quarters(4), sign("f") + note("C", 16))), [p, .38, .36, .34, f]);
});

test("a hairpin broken at the end of a line is one, and so is a word with a hairpin after it", () => {
  const whole = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((beat) => near(p + (f - p) * beat / 8));
  assert.deepEqual(loud(play(bar + sign("p") + louder + quarters(4), quarters(4) + stop, sign("f") + note("C", 16))), whole);
  for (const again of [louder, words("(cresc.)")]) {
    assert.deepEqual(loud(play(bar + sign("p") + louder + quarters(4) + stop, again + quarters(4) + stop, sign("f") + note("C", 16))), whole);
  }
  assert.deepEqual(loud(play(bar + sign("p") + words("cresc.") + quarters(4), louder + quarters(4) + stop, sign("f") + note("C", 16))), whole);
});

test("a swell word goes to the next level, or to the next swell the other way", () => {
  const upTo = (level) => [0, 1, 2, 3, 4, 5, 6, 7].map((beat) => near(p + (level - p) * beat / 8));
  for (const word of ["cresc.", "Crescendo", "(cresc.)", "molto cresc.", "espress. e cresc."]) {
    assert.deepEqual(loud(play(bar + sign("p") + words(word) + quarters(4), quarters(4), sign("f") + note("C", 16))), [...upTo(f), f], word);
  }
  const down = [0, 1, 2, 3].map((beat) => near(f + (p - f) * beat / 4));
  for (const word of ["dim.", "dimin.", "Diminuendo", "decresc.", "decrescendo"]) {
    assert.deepEqual(loud(play(bar + sign("f") + words(word) + quarters(4), sign("p") + note("C", 16))), [...down, p], word);
  }
  assert.deepEqual(loud(play(bar + sign("p") + words("cresc.") + quarters(4), softer + quarters(4) + stop)), [p, .43, .46, .49, mp, .49, .46, .43]);
  assert.deepEqual(loud(play(bar + sign("p") + words("crisp") + quarters(4), sign("f") + note("C", 16))), [p, p, p, p, f], "another word");
  assert.deepEqual(loud(play(bar + sign("p") + words("senza cresc.") + quarters(4), sign("f") + note("C", 16))), [p, p, p, p, f]);
});

test("a swell word with nothing to go to takes eight quarters, and poco a poco goes as far as it has to", () => {
  const far = (word) => loud(play(bar + sign("p") + words(word) + quarters(4), ...Array(9).fill(quarters(4)), sign("f") + note("C", 16)));
  assert.deepEqual(far("cresc.").slice(6, 12), [.49, .505, mp, mp, mp, mp]);
  assert.deepEqual(far("cresc. poco a poco"), [...Array.from({ length: 40 }, (_, beat) => near(p + (f - p) * beat / 40)), f]);
});

test("a hairpin whose stop is missing, or more than 32 quarters away, ends like a word", () => {
  const far = loud(play(bar + sign("p") + louder + quarters(4), ...Array(8).fill(quarters(4)), quarters(4) + stop));
  assert.deepEqual(far.slice(0, 9), [p, .415, .43, .445, .46, .475, .49, .505, mp]);
  assert.deepEqual(loud(play(bar + sign("p") + louder + quarters(4), sign("f") + note("C", 16))), [p, .495, .59, .685, f]);
});

test("a level printed inside a hairpin is its goal", () => {
  assert.deepEqual(loud(play(bar + sign("p") + louder + quarters(2) + sign("f") + quarters(1) + stop + quarters(1))), [p, .59, f, f]);
});

test("sf hits the notes that start there and nothing after them", () => {
  const hit = near(f * 1.2);
  for (const name of ["sf", "sfz", "sffz", "fz", "rf", "rfz"]) {
    assert.deepEqual(courses(play(bar + sign("p") + quarters(1) + sign(name) + note("D", 4) + note("F", 4, "<chord/>") + quarters(2))), [[p], [hit], [hit], [p], [p]], name);
  }
  assert.deepEqual(loud(play(bar + sign("ff") + sign("sfz") + quarters(2))), [1, ff], "louder than what is around it");
  // The number beside it is for that note, not a level.
  assert.deepEqual(loud(play(bar + sign("p") + sign("sfz", '<sound dynamics="120"/>') + quarters(2))), [hit, p]);
  // It keeps its loudness over a tie, also under a hairpin.
  const held = play(bar + sign("p") + sign("sfz") + louder + marked("C", 16, "", tie("start")), marked("C", 16, "", tie("stop")) + stop);
  assert.deepEqual(courses(held), [[hit]]);
});

test("fp is loud for a moment, and then the music is soft", () => {
  const hit = near(f * 1.2);
  for (const [mark, level] of [[sign("fp"), p], [sign("sfp"), p], [sign("sfpp"), pp], [direction("<dynamics><other-dynamics>ffp</other-dynamics></dynamics>"), p]]) {
    assert.deepEqual(courses(play(bar + sign("mf") + quarters(1) + mark + note("D", 8) + quarters(1))), [[mf], [hit, [1.25, level]], [level]]);
  }
  assert.deepEqual(courses(play(bar + sign("fp") + note("C", 1) + note("D", 3)))[0], [hit, [.125, p]], "a short note is soft from its middle on");
  // And then louder again, over the bar line.
  const data = play(bar + sign("fp") + louder + marked("C", 16, "", tie("start")), marked("C", 16, "", tie("stop")) + stop, sign("f") + note("C", 16));
  assert.deepEqual(courses(data), [[hit, [.25, .412], [4, .59], [8, f]], [f]]);
});

test("after an fp the music is soft up to the next level, or until it comes in again after a rest", () => {
  const hit = near(f * 1.2);
  assert.deepEqual(loud(play(bar + sign("f") + quarters(1) + sign("fp") + quarters(3), quarters(2) + rest(8), quarters(4))), [f, hit, p, p, p, p, f, f, f, f]);
  assert.deepEqual(loud(play(bar + sign("f") + quarters(1) + sign("fp") + quarters(1) + rest(8), sign("mp") + quarters(4))), [f, hit, mp, mp, mp, mp]);
  // With a hairpin after it, that is what ends at the rest.
  assert.deepEqual(loud(play(bar + sign("f") + sign("fp") + quarters(2) + louder + quarters(2) + stop, quarters(2) + rest(8), quarters(4))), [hit, p, p, .46, mp, mp, f, f, f, f]);
  assert.deepEqual(loud(play(bar + sign("fp") + quarters(2) + rest(8), quarters(4))), [hit, p, .7, .7, .7, .7], "without a level before it");
});

test("an accent or a dot belongs to its note and scales all of it", () => {
  const swell = (sign) => courses(play(bar + "<direction><direction-type><dynamics><p/></dynamics></direction-type></direction>" + louder + marked("C", 16, `<articulations><${sign}/></articulations>`) + stop, note("C", 16)))[0];
  for (const [name, factor] of [["accent", 1.12], ["strong-accent", 1.2], ["staccato", .92]]) {
    const [start, [, end]] = swell(name);
    assert.deepEqual([start, end], [near(p * factor), near(mp * factor)], name);
  }
});

test("a tied note swells on over the bar line", () => {
  const data = play(bar + sign("p") + note("G", 8) + louder + marked("C", 8, "", tie("start")), marked("C", 8, "", tie("stop")) + stop + sign("f") + note("D", 8));
  assert.deepEqual(courses(data), [[p], [p, [4, .59], [6, f]], [f]]);
  // A level printed under a held note does not touch it, but a swell from that level does.
  const under = (mark) => courses(play(bar + sign("f") + marked("C", 16, "", tie("start")), mark + marked("C", 16, "", tie("stop")) + stop))[0];
  assert.deepEqual(under(sign("p")), [f]);
  assert.deepEqual(under(sign("p") + louder), [f, [4, f], [4.25, .408], [8, mp]]);
});

test("the notes of a tremolo and of a trill each have the loudness of their moment", () => {
  const swelling = (notations) => play(bar + sign("p") + louder + marked("C", 16, notations) + stop, sign("f") + note("C", 16)).partEvents.slice(0, -1);
  for (const notations of ['<ornaments><tremolo type="single">2</tremolo></ornaments>', "<ornaments><trill-mark/></ornaments>"]) {
    const notes = swelling(notations);
    assert.ok(notes.length >= 16);
    for (const { startBeat, velocity } of notes) assert.equal(near(velocity), near(p + (f - p) * startBeat / 4));
    const { beat, velocity } = notes.at(-1).swell.at(-1);
    assert.equal(near(velocity), near(p + (f - p) * beat / 4), "it goes on within the note");
  }
});

test("a grace note is as loud as the moment it is played in", () => {
  const grace = "<note><grace/><pitch><step>B</step><octave>4</octave></pitch><voice>1</voice></note>";
  const [, small, main] = loud(play(bar + sign("p") + louder + note("C", 8) + grace + note("D", 8) + stop, sign("f") + note("C", 16)));
  assert.equal(small, near(p + (f - p) * 1.84 / 4));
  assert.equal(main, .59);
});

test("the other parts of a full score follow their own marks", () => {
  const data = perform([bar + note("C", 16), note("C", 16)], {
    background: [{ name: "Flute", bars: [bar + sign("p") + louder + note("E", 8) + note("G", 8) + stop, sign("f") + note("E", 16)] }],
  });
  assert.deepEqual(data.backgroundEvents.map(course), [[p * .72, [2, .59 * .72]], [.59 * .72, [4, f * .72]], [f * .72]].map(([start, ...rest]) => [near(start), ...rest.map(([beat, to]) => [beat, near(to)])]));
  assert.deepEqual(courses(data), [[.7], [.7]]);
});

test("a bar that is played again is as loud as the first time", () => {
  const data = play(bar + sign("p") + quarters(4), louder + quarters(4) + stop, sign("f") + quarters(4) + '<barline location="right"><repeat direction="backward"/></barline>');
  assert.deepEqual(loud(data).slice(0, 12), loud(data).slice(12));
  assert.deepEqual(courses(data)[17], [.495, [18, .59]]);
});
