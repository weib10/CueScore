import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

/** app/playheadBeat.ts with a React whose useSyncExternalStore only records what it was given. */
async function load() {
  const source = await readFile(new URL("../app/playheadBeat.ts", import.meta.url), "utf8");
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText, { context });
  const calls = [];
  await mod.link(() => new vm.SyntheticModule(["useSyncExternalStore"], function initialize() {
    this.setExport("useSyncExternalStore", (subscribe, getSnapshot) => { calls.push({ subscribe, getSnapshot }); return getSnapshot(); });
  }, { context }));
  await mod.evaluate();
  return { ...mod.namespace, calls };
}

test("the playhead tells its listeners when it moves, and only then", async () => {
  const { createPlayheadBeat } = await load();
  const playhead = createPlayheadBeat();
  const heard = [];
  const stop = playhead.subscribe(() => heard.push(playhead.get()));
  playhead.set(0);
  assert.deepEqual(heard, [], "it starts at 0, so that is no move");
  playhead.set(1.5);
  playhead.set(1.5);
  playhead.set(2);
  assert.deepEqual(heard, [1.5, 2]);
  stop();
  playhead.set(3);
  assert.deepEqual(heard, [1.5, 2]);
  assert.equal(playhead.get(), 3);
});

test("a listener that leaves while the others are told does not silence them", async () => {
  const { createPlayheadBeat } = await load();
  const playhead = createPlayheadBeat();
  const heard = [];
  const stopFirst = playhead.subscribe(() => { heard.push("first"); stopFirst(); });
  playhead.subscribe(() => heard.push("second"));
  playhead.set(1);
  playhead.set(2);
  assert.deepEqual(heard, ["first", "second", "second"]);
});

test("a component reads what it makes of the beat, not the beat", async () => {
  const { calls, createPlayheadBeat, usePlayheadBeat } = await load();
  const playhead = createPlayheadBeat();
  const bar = (beat) => Math.floor(beat / 4);
  assert.equal(usePlayheadBeat(playhead, bar), 0);
  const { getSnapshot, subscribe } = calls[0];
  assert.equal(subscribe, playhead.subscribe, "the same function every time, or React subscribes again at every render");
  playhead.set(3.9);
  assert.equal(getSnapshot(), 0, "same bar: React compares this and draws nothing");
  playhead.set(4);
  assert.equal(getSnapshot(), 1);
});
