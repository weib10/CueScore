import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

// 「這小節怪怪的」 names the measures that have just sounded (heardMeasures.ts), not the one the playhead is in.

async function load() {
  const context = vm.createContext({});
  const compile = async (file, dependencies = {}) => {
    const url = new URL(`../app/${file}`, import.meta.url);
    const javascript = ts.transpileModule(await readFile(url, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: file,
    }).outputText;
    const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
    await mod.link((specifier) => dependencies[specifier]);
    await mod.evaluate();
    return mod;
  };
  return (await compile("heardMeasures.ts", { "./measureBoxes": await compile("measureBoxes.ts") })).namespace;
}

const measure = (printedNumber, pass = 1) => {
  const startBeat = ((pass - 1) * 1000 + printedNumber) * 4;
  return { occurrenceId: `play-${startBeat}`, printedMeasureId: `measure-${printedNumber}`, printedNumber, startBeat, endBeat: startBeat + 4, pass };
};

/** The player of a score whose measures last two seconds, drawn every 100 ms. */
async function listen() {
  const { createHeardMeasures } = await load();
  const heard = createHeardMeasures();
  let now = 5_000;
  let where = measure(1);
  const sound = (occurrence, seconds = 2) => {
    where = occurrence;
    for (const end = now + seconds * 1000; now < end; now += 100) heard.sounding(occurrence, now);
  };
  return {
    play: (...numbers) => { heard.start(now); for (const number of numbers) sound(typeof number === "number" ? measure(number) : number); },
    hold: (number, seconds) => sound(measure(number), seconds),
    wait: (seconds) => { now += seconds * 1000; },
    moveTo: (number) => { where = measure(number); heard.moved(); },
    /** The playhead goes there by itself: the score has ended. */
    endsAt: (number) => { where = measure(number); },
    named: () => Array.from(heard.justHeard(where), (item) => item.printedNumber),
    passes: () => Array.from(heard.justHeard(where), (item) => item.pass),
  };
}

test("before anything has sounded, a press names the measure the playhead is in", async () => {
  const player = await listen();
  assert.deepEqual(player.named(), [1]);
});

test("while it plays, a press names every measure of the last eight seconds, in the order heard", async () => {
  const player = await listen();
  player.play(47, 48, 49, 50, 51, 52);
  player.hold(53, 1);
  assert.deepEqual(player.named(), [49, 50, 51, 52, 53], "49 sounded until seven seconds ago, 48 until nine");
});

test("one long measure is all there is once the others are eight seconds back", async () => {
  const player = await listen();
  player.play(1, 2);
  player.hold(3, 9);
  assert.deepEqual(player.named(), [3]);
});

test("after stopping, a press still names what sounded, however long ago it stopped", async () => {
  const player = await listen();
  player.play(50, 51, 52, 53);
  player.wait(600);
  assert.deepEqual(player.named(), [50, 51, 52, 53]);
});

test("a pause does not count: the eight seconds go on where they stopped", async () => {
  const player = await listen();
  player.play(10, 11);
  player.wait(60);
  player.play(12);
  assert.deepEqual(player.named(), [10, 11, 12]);
  player.play(13, 14);
  player.hold(15, 1);
  assert.deepEqual(player.named(), [11, 12, 13, 14, 15]);
});

test("moving the playhead forgets what sounded before: a press names the measure chosen, then what sounds from there", async () => {
  const player = await listen();
  player.play(1, 2, 3);
  player.moveTo(20);
  assert.deepEqual(player.named(), [20]);
  player.play(20, 21);
  assert.deepEqual(player.named(), [20, 21]);
});

test("a loop that has just jumped back: the end of the last round, then the start of this one", async () => {
  const player = await listen();
  player.play(12, 13, 14, 15, 16, 12);
  assert.deepEqual(player.named(), [14, 15, 16, 12]);
});

test("a loop heard all the way round names each measure once, in the order of the score", async () => {
  const player = await listen();
  player.play(12, 13, 12, 13, 12);
  player.hold(12, 1);
  assert.deepEqual(player.named(), [12, 13], "wherever in it the eight seconds begin");
  player.hold(13, 1);
  assert.deepEqual(player.named(), [12, 13]);
});

test("a repeat and a D.S. are heard like any other measure, with the pass they were in", async () => {
  const player = await listen();
  player.play(7, 8, measure(7, 2), measure(8, 2));
  assert.deepEqual(player.named(), [7, 8]);
  assert.deepEqual(player.passes(), [2, 2]);
  player.play(9, 40, measure(3, 2));
  player.hold(4, 1);
  assert.deepEqual(player.named(), [8, 9, 40, 3, 4]);
});

test("at the end of the score the playhead goes back to the start, but a press names the last measures", async () => {
  const player = await listen();
  player.play(98, 99, 100);
  player.endsAt(1);
  assert.deepEqual(player.named(), [98, 99, 100]);
});

test("a page in the background draws nothing: the measure it left at is not named when it comes back later", async () => {
  const player = await listen();
  player.play(10);
  player.wait(30);
  player.hold(25, 1);
  assert.deepEqual(player.named(), [25]);
});

test("the measures as the line says them", async () => {
  const { measuresText } = await load();
  assert.equal(measuresText([50, 51, 52, 53]), "第 50–53 小節");
  assert.equal(measuresText([7]), "第 7 小節");
  assert.equal(measuresText([14, 15, 16, 12]), "第 14–16、12 小節");
  assert.equal(measuresText([8, 9, 40, 3]), "第 8–9、40、3 小節");
  assert.equal(measuresText([3, 3, 4]), "第 3–4 小節", "a printed bar written as two measures");
});
