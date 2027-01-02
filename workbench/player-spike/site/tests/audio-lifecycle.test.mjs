import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findByText, findElement, jsxRuntime } from "./hookRuntime.mjs";
import { phon } from "./loudness.mjs";
import { compilePageTurn, linkPlayerParts } from "./playerParts.mjs";

const audioEngineSourceUrl = new URL("../app/audioEngine.ts", import.meta.url);
const scoreSyncSourceUrl = new URL("../app/scoreSync.ts", import.meta.url);
const swellSourceUrl = new URL("../app/swell.ts", import.meta.url);
const playerSourceUrl = new URL("../app/PracticePlayer.tsx", import.meta.url);
const practiceStatusSourceUrl = new URL("../app/practiceStatus.ts", import.meta.url);
const metronomeSourceUrl = new URL("../app/metronome.ts", import.meta.url);

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await settled();
};

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

async function compileTsModule(url, fileName, context, link) {
  const source = await readFile(url, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName,
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, {
    context,
    identifier: url.href,
  });
  await mod.link(link ?? (() => { throw new Error(`Unexpected import in ${fileName}`); }));
  await mod.evaluate();
  return mod;
}

function createMountableHookRuntime() {
  const { hooks, render } = createHookRuntime();
  const cleanups = new Map();
  let effectSlot = 0;
  const wrappedHooks = {
    ...hooks,
    useEffect(callback, deps) {
      const slot = effectSlot;
      effectSlot += 1;
      return hooks.useEffect(() => {
        const cleanup = callback();
        cleanups.set(slot, cleanup ?? null);
        return () => {
          cleanups.delete(slot);
          cleanup?.();
        };
      }, deps);
    },
  };
  return {
    hooks: wrappedHooks,
    render(component, props) {
      return render((currentProps) => {
        effectSlot = 0;
        return component(currentProps);
      }, props);
    },
    unmount() {
      const pending = Array.from(cleanups.values());
      cleanups.clear();
      for (const cleanup of pending) cleanup?.();
    },
  };
}

/** A setting of an audio node, with everything that was asked of it: [what, value, time]. */
function makeAudioParam(initial = 0) {
  const param = { value: initial, asked: [] };
  param.cancelScheduledValues = function cancel(time) {
    this.asked.push(["cancelScheduledValues", time, time]);
  };
  for (const what of ["setValueAtTime", "linearRampToValueAtTime", "exponentialRampToValueAtTime", "setTargetAtTime"]) {
    param[what] = function ask(value, time) {
      this.value = value;
      this.asked.push([what, value, time]);
    };
  }
  return param;
}

/** What such a setting is at a time, as a browser works it out. */
function valueAt({ asked }, time) {
  const next = asked.findIndex(([, , at]) => at > time);
  const [, before, from] = asked[(next < 0 ? asked.length : next) - 1];
  if (next < 0 || asked[next][0] === "setValueAtTime") return before;
  const [what, after, to] = asked[next];
  const part = (time - from) / (to - from);
  return what === "linearRampToValueAtTime" ? before + (after - before) * part : before * (after / before) ** part;
}

/** An audio node that remembers what it was connected to. */
function connectable(node) {
  node.targets = [];
  node.connect = (target) => { node.targets.push(target); return target; };
  return node;
}

function createAudioHarness({
  fetchImpl,
  decodeImpl,
  capTimeoutMs = null,
  omitWindowListeners = false,
} = {}) {
  const contexts = [];
  const fetchCalls = [];
  const decodeCalls = [];
  const recordedTimeoutDelays = [];
  const windowListeners = new Map();
  const intervals = new Set();
  const frames = new Set();
  const storedValues = new Map();

  class FakeAudioContext {
    constructor(options) {
      this.options = options;
      this.state = "suspended";
      this.currentTime = 0;
      this.destination = { kind: "destination" };
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.gainNodes = [];
      this.oscillators = [];
      this.bufferSources = [];
      this.filters = [];
      this.buffers = [];
      this.decodeCalls = 0;
      contexts.push(this);
    }

    createDynamicsCompressor() {
      return {
        threshold: makeAudioParam(0),
        knee: makeAudioParam(0),
        ratio: makeAudioParam(1),
        attack: makeAudioParam(0),
        release: makeAudioParam(0),
        connect() {},
      };
    }

    createGain() {
      const node = connectable({ gain: makeAudioParam(1) });
      this.gainNodes.push(node);
      return node;
    }

    createBiquadFilter() {
      const node = connectable({
        type: "lowpass",
        frequency: makeAudioParam(1000),
        Q: makeAudioParam(1),
        gain: makeAudioParam(0),
      });
      this.filters.push(node);
      return node;
    }

    createBuffer(channels, length, sampleRate) {
      const samples = new Float32Array(length);
      const buffer = { length, sampleRate, getChannelData: () => samples };
      this.buffers.push(buffer);
      return buffer;
    }

    createStereoPanner() {
      return connectable({ pan: makeAudioParam(0) });
    }

    createPeriodicWave(real, imag, opts) {
      return { real, imag, opts };
    }

    createOscillator() {
      const osc = {
        type: "sine",
        frequency: makeAudioParam(440),
        periodicWave: null,
        started: false,
        immediateStopCalls: 0,
        setPeriodicWave(wave) { this.periodicWave = wave; },
        connect() {},
        start(when) { this.started = true; this.startTime = when; },
        stop(when) { if (when === undefined) this.immediateStopCalls += 1; else this.stopTime = when; },
        addEventListener() {},
      };
      this.oscillators.push(osc);
      return osc;
    }

    createBufferSource() {
      const source = {
        buffer: null,
        playbackRate: makeAudioParam(1),
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        started: false,
        immediateStopCalls: 0,
        connect() {},
        start(when, offset) { this.started = true; this.startTime = when; this.startOffset = offset; },
        stop(when) { if (when === undefined) this.immediateStopCalls += 1; else this.stopTime = when; },
        addEventListener() {},
      };
      this.bufferSources.push(source);
      return source;
    }

    async resume() {
      this.resumeCalls += 1;
      if (this.state !== "closed") this.state = "running";
    }

    async close() {
      this.closeCalls += 1;
      this.state = "closed";
    }

    decodeAudioData(encoded) {
      this.decodeCalls += 1;
      decodeCalls.push({ context: this, encoded });
      if (decodeImpl) return decodeImpl(encoded, this);
      return Promise.resolve({ duration: 10, length: 44100, sampleRate: 44100, encoded });
    }
  }

  const fakeFetch = (url, init = {}) => {
    const record = { url, signal: init?.signal ?? null, aborted: false };
    fetchCalls.push(record);
    if (init?.signal) {
      init.signal.addEventListener("abort", () => { record.aborted = true; }, { once: true });
    }
    if (fetchImpl) return fetchImpl(url, init, record);
    return Promise.resolve({
      ok: true,
      status: 200,
      async arrayBuffer() {
        return new ArrayBuffer(16);
      },
    });
  };

  const wrappedSetTimeout = (fn, delay = 0) => {
    recordedTimeoutDelays.push(delay);
    const effective = capTimeoutMs !== null ? Math.min(delay, capTimeoutMs) : delay;
    return setTimeout(fn, effective);
  };

  const fakeWindow = omitWindowListeners ? {
    location: { origin: "http://127.0.0.1:3000" },
    setTimeout: wrappedSetTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => undefined,
  } : {
    location: { origin: "http://127.0.0.1:3000" },
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      windowListeners.get(type)?.delete(handler);
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    setTimeout: wrappedSetTimeout,
    clearTimeout,
    setInterval: (callback) => { intervals.add(callback); return callback; },
    clearInterval: (callback) => { intervals.delete(callback); },
  };

  const context = vm.createContext({
    AbortController,
    AudioContext: FakeAudioContext,
    DOMException,
    Float32Array,
    cancelAnimationFrame: (callback) => { frames.delete(callback); },
    clearTimeout,
    console,
    document: { addEventListener() {}, removeEventListener() {} },
    fetch: fakeFetch,
    localStorage: {
      getItem: (key) => storedValues.get(key) ?? null,
      setItem: (key, value) => storedValues.set(key, value),
    },
    performance: { now: () => 0 },
    requestAnimationFrame: (callback) => { frames.add(callback); return callback; },
    setTimeout: wrappedSetTimeout,
    window: fakeWindow,
  });
  fakeWindow.localStorage = context.localStorage;

  return {
    context,
    contexts,
    fetchCalls,
    decodeCalls,
    recordedTimeoutDelays,
    /** Let the audio clock run, the engine's timer firing every `step` seconds. No picture is drawn. */
    runClock(until, step = .75) {
      const [context] = contexts;
      while (context.currentTime < until) {
        context.currentTime = Math.min(until, context.currentTime + step);
        for (const callback of [...intervals]) callback();
      }
    },
    runFrame() {
      const pending = [...frames];
      frames.clear();
      pending.forEach((callback) => callback());
    },
    dispatchWindowEvent(type, event) {
      for (const handler of windowListeners.get(type) ?? []) handler(event);
    },
    listenerCount(type) {
      return windowListeners.get(type)?.size ?? 0;
    },
  };
}

async function loadAudioModule(harness) {
  const scoreSyncModule = await compileTsModule(scoreSyncSourceUrl, "scoreSync.ts", harness.context);
  const swellModule = await compileTsModule(swellSourceUrl, "swell.ts", harness.context);
  const metronomeModule = await compileTsModule(metronomeSourceUrl, "metronome.ts", harness.context);
  const audioModule = await compileTsModule(audioEngineSourceUrl, "audioEngine.ts", harness.context, (specifier) => {
    if (specifier === "./scoreSync") return scoreSyncModule;
    if (specifier === "./swell") return swellModule;
    if (specifier === "./metronome") return metronomeModule;
    throw new Error(`Unexpected import in audioEngine.ts: ${specifier}`);
  });
  return audioModule.namespace;
}

async function createPlayerSession(harness, audioNamespace) {
  const practiceStatusModule = await compileTsModule(practiceStatusSourceUrl, "practiceStatus.ts", harness.context);
  const metronomeModule = await compileTsModule(metronomeSourceUrl, "metronome.ts", harness.context);
  const audioMod = syntheticModule(harness.context, audioNamespace);
  let activeHooks = null;
  const reactProxy = {
    useCallback: (...args) => activeHooks.useCallback(...args),
    useEffect: (...args) => activeHooks.useEffect(...args),
    useLayoutEffect: (...args) => activeHooks.useEffect(...args),
    useMemo: (...args) => activeHooks.useMemo(...args),
    useRef: (...args) => activeHooks.useRef(...args),
    useState: (...args) => activeHooks.useState(...args),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useId: () => "lifecycle-test-id",
  };
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(harness.context, reactProxy)],
    ["react/jsx-runtime", syntheticModule(harness.context, jsxRuntime(inlineParts))],
    ["./ThemeSwitch", syntheticModule(harness.context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["./audioEngine", audioMod],
    ["./IndependentMetronome", syntheticModule(harness.context, { IndependentMetronome: function FakeMetronome() {} })],
    ["./metronome", metronomeModule],
    ["./PdfScore", syntheticModule(harness.context, { PdfScore: function FakePdfScore() {} })],
    ["./pageTurn", await compilePageTurn(harness.context)],
    ["./RecognizedScore", syntheticModule(harness.context, { RecognizedScore: function FakeRecognizedScore() {} })],
    ["./practiceStatus", practiceStatusModule],
    ["./TotalScoreReview", syntheticModule(harness.context, { TotalScoreReview: function FakeTotalScore() {} })],
    ["./testSong", syntheticModule(harness.context, {
      backgroundEvents: [],
      partEvents: [],
      measureRects: [],
      metronomeEvents: [],
      testSong: {},
      timeline: [],
    })],
    ["./useScreenAwake", syntheticModule(harness.context, { useScreenAwake: () => ({ state: "off", showTip: false, arm() {}, dismissTip() {} }) })],
    ["./YouTubePlayer", syntheticModule(harness.context, { YouTubePlayer: function FakeYouTubePlayer() {} })],
  ]);

  await linkPlayerParts(harness.context, modules, inlineParts);
  const playerModule = await compileTsModule(playerSourceUrl, "PracticePlayer.tsx", harness.context, (specifier) => {
    const dep = modules.get(specifier);
    if (!dep) throw new Error(`Unexpected import in PracticePlayer.tsx: ${specifier}`);
    return dep;
  });

  return {
    mount(props, options = {}) {
      const autoReadyPage = options.autoReadyPage !== false;
      const runtime = createMountableHookRuntime();
      let currentProps = props;
      const rerender = (nextProps = currentProps) => {
        currentProps = nextProps;
        activeHooks = runtime.hooks;
        return runtime.render(playerModule.namespace.PracticePlayer, currentProps);
      };
      let tree = rerender(props);
      const notifyPageReady = () => {
        const pdfNode = findElement(tree, (node) => typeof node.props?.onInitialPageReady === "function");
        if (pdfNode) {
          pdfNode.props.onInitialPageReady();
          tree = rerender(currentProps);
        }
      };
      if (autoReadyPage) notifyPageReady();
      return {
        tree,
        rerender,
        notifyPageReady,
        unmount() {
          activeHooks = runtime.hooks;
          runtime.unmount();
        },
      };
    },
  };
}

function makeSongData(songId, backgroundEvents = []) {
  return {
    song: {
      songId,
      title: `Synthetic ${songId}`,
      subtitle: "Clarinet 3",
      instrument: "clarinet3",
      bpm: 96,
      totalBeats: 4,
      pdfUrl: `/${songId}.pdf`,
      hasBackground: backgroundEvents.length > 0,
    },
    timeline: [
      { occurrenceId: `${songId}-m1`, printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 },
    ],
    measureRects: [],
    partEvents: [
      // songParser gives the own part its instrument's GM program: 72 plays the clarinet samples.
      { startBeat: 0, durationBeats: 1, midi: 60, velocity: 0.8, track: "part", midiProgram: 72, instrumentFamily: "woodwind" },
    ],
    backgroundEvents,
    metronomeEvents: [],
  };
}

const fluteEvent = {
  startBeat: 0,
  durationBeats: 1,
  midi: 72,
  velocity: 0.7,
  track: "background",
  midiProgram: 74,
  partId: "P2",
  partName: "Flute",
  instrumentFamily: "woodwind",
};

const trumpetEvent = {
  startBeat: 1,
  durationBeats: 1,
  midi: 67,
  velocity: 0.7,
  track: "background",
  midiProgram: 57,
  partId: "P3",
  partName: "Trumpet",
  instrumentFamily: "brass",
};

test("a count-in uses the starting meter and tempo, and the loop starts both tracks together", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const song = makeSongData("count-in-loop", [fluteEvent]);
  const events = [...song.partEvents, ...song.backgroundEvents].map((event) => ({ ...event, startBeat: 4 }));
  await engine.play({
    bpm: 96, speed: .5, startBeat: 4, stopBeat: 7, events,
    loop: { startBeat: 4, endBeat: 7 },
    tempoMap: [{ beat: 0, bpm: 96 }, { beat: 4, bpm: 120 }],
    countIn: { timeSignature: { beats: 6, beatType: 8 } },
  });
  const [context] = harness.contexts;
  const clicks = context.oscillators;
  assert.deepEqual(clicks.map(({ frequency }) => frequency.value), [1430, 960]);
  assert.equal(clicks[1].startTime - clicks[0].startTime, 1.5, "6/8 counted in dotted quarters at half speed");
  assert.equal(engine.countInRemaining(), 2);
  assert.equal(engine.currentBeat(), 4);
  context.currentTime = clicks[1].startTime + .01;
  assert.equal(engine.countInRemaining(), 1);
  assert.equal(engine.currentBeat(), 4);
  const starts = context.bufferSources.map(({ startTime }) => startTime);
  assert.deepEqual(starts.slice(0, 4), [3.045, 3.045, 6.045, 6.045]);
  harness.runClock(15);
  assert.equal(engine.countInRemaining(), null);
  assert.equal(clicks.length, 2, "the count-in never repeats at the loop seam");
  audio.disposeSharedAudioEngine();
});

test("a band arriving during the count-in joins the original downbeat without restarting the count", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const song = makeSongData("late-count-in", [fluteEvent]);
  const events = [...song.partEvents, ...song.backgroundEvents];
  await engine.prepare(events);
  await engine.play({
    bpm: 60, speed: 1, startBeat: 0, stopBeat: 4, events: song.partEvents,
    countIn: { timeSignature: { beats: 4, beatType: 4 } },
  });
  const [context] = harness.contexts;
  const first = context.bufferSources[0];
  context.currentTime = 1.5;
  engine.updateCountInScore(events);
  assert.equal(engine.countInRemaining(), 3);
  assert.equal(context.oscillators.length, 4);
  assert.ok(context.oscillators.every((click) => click.immediateStopCalls === 0));
  assert.equal(first.immediateStopCalls, 1);
  const sounding = context.bufferSources.filter((node) => node.immediateStopCalls === 0);
  assert.deepEqual(sounding.map((node) => node.startTime), [first.startTime, first.startTime]);
  audio.disposeSharedAudioEngine();
});

test("the clarinet sound chosen during the count-in plays from the first note, on the same downbeat", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const mounted = session.mount({ data: makeSongData("count-in-voice") });
  const button = (label) => findElement(mounted.rerender(), (node) => node.type === "button" && node.props["aria-label"] === label);
  await flushMicrotasks();
  button("播放前預備拍").props.onClick();
  button("播放樂譜").props.onClick();
  await flushMicrotasks();

  const [context] = harness.contexts;
  const [recorded] = context.bufferSources;
  const clicks = [...context.oscillators];
  context.currentTime = clicks[1].startTime + .01;
  harness.runFrame();
  const counted = button("取消預備拍").props.children;
  findElement(mounted.rerender(), (node) => node.type === "button" && findByText(node, "真人錄音音色")).props.onClick();
  await flushMicrotasks();

  assert.equal(button("取消預備拍").props.children, counted, "the count goes on");
  assert.equal(recorded.immediateStopCalls, 1, "the note with the old sound is never heard");
  const waiting = context.bufferSources.filter((node) => node.immediateStopCalls === 0);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].startTime, recorded.startTime, "the downbeat stays");
  assert.notEqual(waiting[0].buffer, recorded.buffer, "the other samples");
  assert.equal(context.oscillators.length, clicks.length, "no click is added");
  assert.ok(clicks.every((click) => click.immediateStopCalls === 0), "or taken away");
  mounted.unmount();
  audio.disposeSharedAudioEngine();
});

test("the player displays and cancels the count-in, and plays straight away when it is off", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const song = makeSongData("count-in-cancel");
  song.timeline[0].timeSignature = { beats: 3, beatType: 4 };
  const mounted = session.mount({ data: song });
  const button = (label) => findElement(mounted.rerender(), (node) => node.type === "button" && node.props["aria-label"] === label);
  await flushMicrotasks();

  assert.equal(button("播放前預備拍").props["aria-pressed"], false);
  button("播放前預備拍").props.onClick();
  button("播放樂譜").props.onClick();
  await flushMicrotasks();

  const [context] = harness.contexts;
  const [firstPart] = context.bufferSources;
  assert.equal(button("取消預備拍").props.children, 3);
  context.currentTime = context.oscillators[1].startTime + .01;
  harness.runFrame();
  assert.equal(button("取消預備拍").props.children, 2);
  button("取消預備拍").props.onClick();
  assert.equal(firstPart.immediateStopCalls, 1, "the future note is cancelled along with the count-in");
  assert.ok(context.oscillators.every((click) => click.immediateStopCalls === 1));
  harness.runClock(10);
  harness.runFrame();
  assert.ok(button("播放樂譜"), "the transport stays stopped beyond the cancelled start");
  assert.equal(context.bufferSources.length, 1);

  button("播放前預備拍").props.onClick();
  button("播放樂譜").props.onClick();
  await flushMicrotasks();
  assert.ok(button("暫停樂譜"));
  assert.equal(context.oscillators.length, 3, "no further count-in clicks");
  assert.equal(context.bufferSources.at(-1).startTime, 10.045);
  mounted.unmount();
  audio.disposeSharedAudioEngine();
});

test("audio preload waits for initial page ready and fetches primary instrument before background", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const song = makeSongData("page-first", [fluteEvent]);

  const mounted = session.mount({ data: song }, { autoReadyPage: false });
  const initialBtn = findElement(mounted.tree, (node) => node.type === "button" && node.props["aria-label"] === "載入完成後開始播放");
  assert.ok(initialBtn, "audioLoading stays true on first render before page 1 is ready when primary voice is not prepared");
  assert.equal(initialBtn.props["aria-busy"], true, "play button stays busy while waiting for page 1");
  await flushMicrotasks();
  assert.deepEqual(harness.fetchCalls, [], "no WAV preload before the first page finishes loading");
  assert.equal(
    findElement(mounted.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "載入完成後開始播放")?.props["aria-busy"],
    true,
    "audioLoading must not flicker to false while waiting for page 1",
  );

  mounted.notifyPageReady();
  await flushMicrotasks();
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.url),
    ["/audio/instruments/clarinet-recorded.m4a", "/audio/instruments/flute.m4a"],
    "solo instrument sample loads before accompaniment samples",
  );
  mounted.unmount();
  audio.disposeSharedAudioEngine();
});

test("audioLoading clears as soon as primaryEvents finishes even while background audio preload is still pending", async () => {
  let releaseFlute = () => {};
  const fluteGate = new Promise((resolve) => { releaseFlute = resolve; });
  const harness = createAudioHarness({
    fetchImpl(url) {
      if (url === "/audio/instruments/flute.m4a") {
        return fluteGate.then(() => ({
          ok: true,
          status: 200,
          async arrayBuffer() { return new ArrayBuffer(16); },
        }));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        async arrayBuffer() { return new ArrayBuffer(16); },
      });
    },
  });
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const song = makeSongData("unlock-primary", [fluteEvent]);

  const mounted = session.mount({ data: song });
  await flushMicrotasks();
  const treeWhileBgPending = mounted.rerender();
  const playBtn = findElement(treeWhileBgPending, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
  assert.ok(playBtn, "play button must unlock as soon as primaryEvents completes");
  assert.equal(playBtn.props["aria-busy"], false, "audioLoading must be false while accompaniment WAV is still pending");
  assert.equal(
    audio.getSharedAudioEngine().isPrepared(song.partEvents),
    true,
    "primary voice should be prepared",
  );
  assert.equal(
    audio.getSharedAudioEngine().isPrepared([...song.partEvents, ...song.backgroundEvents]),
    false,
    "background accompaniment should still be pending",
  );

  releaseFlute();
  await flushMicrotasks();
  assert.equal(
    audio.getSharedAudioEngine().isPrepared([...song.partEvents, ...song.backgroundEvents]),
    true,
    "background accompaniment finishes loading asynchronously",
  );
  mounted.unmount();
  audio.disposeSharedAudioEngine();
});

test("10 consecutive song switches reuse one AudioContext and decode each bank once", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);

  const songs = [
    makeSongData("solo-1"),
    makeSongData("solo-2"),
    makeSongData("ens-1", [fluteEvent]),
    makeSongData("solo-3"),
    makeSongData("ens-2", [fluteEvent, trumpetEvent]),
    makeSongData("solo-4"),
    makeSongData("ens-3", [fluteEvent]),
    makeSongData("ens-4", [fluteEvent, trumpetEvent]),
    makeSongData("solo-5"),
    makeSongData("solo-6"),
  ];

  const loadedBanks = new Set();
  for (let i = 0; i < songs.length; i += 1) {
    const data = songs[i];
    const allEvents = [...data.partEvents, ...data.backgroundEvents, ...data.metronomeEvents];
    const needed = new Set(["clarinet"]);
    for (const ev of data.backgroundEvents) {
      if (ev.midiProgram === 74) needed.add("flute");
      if (ev.midiProgram === 57) needed.add("trumpet");
    }
    const alreadyCached = Array.from(needed).every((b) => loadedBanks.has(b));

    const mounted = session.mount({ data });
    if (alreadyCached) {
      assert.equal(audio.getSharedAudioEngine().isPrepared(allEvents), true, `switch #${i + 1} should already be prepared`);
      const loadingBanner = findElement(mounted.tree, (node) => (
        typeof node.props?.className === "string" && node.props.className.includes("audio-status is-loading")
      ));
      assert.equal(loadingBanner, null, `switch #${i + 1} must not flash audio loading banner`);
      const playButton = findElement(mounted.tree, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
      assert.ok(playButton && playButton.props["aria-busy"] === false, `switch #${i + 1} play button must be immediately ready`);
    } else {
      await flushMicrotasks();
      const readyTree = mounted.rerender();
      const playButton = findElement(readyTree, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
      assert.ok(playButton, `switch #${i + 1} should finish loading`);
      for (const bank of needed) loadedBanks.add(bank);
    }
    mounted.unmount();
  }

  assert.equal(harness.contexts.length, 1, "10 song switches must create only 1 AudioContext");
  assert.equal(harness.contexts[0].closeCalls, 0, "song switching must keep the shared AudioContext open");
  assert.equal(
    harness.fetchCalls.filter((c) => c.url === "/audio/instruments/clarinet-recorded.m4a").length,
    1,
    "clarinet-recorded.m4a must be fetched exactly once across 10 switches",
  );
  assert.equal(
    harness.fetchCalls.filter((c) => c.url === "/audio/instruments/flute.m4a").length,
    1,
    "flute.m4a must be fetched exactly once",
  );
  assert.equal(
    harness.fetchCalls.filter((c) => c.url === "/audio/instruments/trumpet.m4a").length,
    1,
    "trumpet.m4a must be fetched exactly once",
  );
  assert.equal(harness.decodeCalls.length, 3, "only the 3 unique banks should be decoded");
});

test("leaving the page stops the sound but never closes the AudioContext; disposeSharedAudioEngine does", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);

  const engine1 = audio.getSharedAudioEngine();
  await engine1.preload();
  assert.equal(harness.contexts.length, 1);
  assert.equal(harness.listenerCount("pagehide"), 1, "pagehide listener must register once");

  // Both a page kept for the back button (persisted) and one going for good, such as a reload:
  // closing the context there crashes the page in Safari on iOS 16.7.
  for (const persisted of [true, false]) {
    const played = harness.contexts[0].bufferSources.length;
    await engine1.play({ bpm: 90, speed: 1, startBeat: 0, stopBeat: 4, events: [makeSongData("p1").partEvents[0]] });
    const playingSource = harness.contexts[0].bufferSources[played];
    assert.ok(playingSource && playingSource.started && playingSource.immediateStopCalls === 0);
    harness.dispatchWindowEvent("pagehide", { persisted });
    assert.equal(playingSource.immediateStopCalls, 1, `pagehide (persisted ${persisted}) must stop active sources`);
    assert.equal(harness.contexts[0].closeCalls, 0, `pagehide (persisted ${persisted}) must not close AudioContext`);
    assert.equal(audio.getSharedAudioEngine(), engine1, `pagehide (persisted ${persisted}) keeps shared instance`);
  }
  assert.equal(harness.contexts.length, 1);

  // Re-acquiring after disposal yields a clean new instance and AudioContext.
  audio.disposeSharedAudioEngine();
  assert.equal(harness.contexts[0].closeCalls, 1, "disposeSharedAudioEngine must close AudioContext");
  const engine2 = audio.getSharedAudioEngine();
  assert.notEqual(engine2, engine1);
  assert.equal(harness.listenerCount("pagehide"), 1, "pagehide listener must still be registered only once");
  await engine2.preload();
  assert.equal(harness.contexts.length, 2);
  assert.equal(harness.contexts[1].closeCalls, 0);

  // Explicit disposeSharedAudioEngine closes once and is idempotent.
  audio.disposeSharedAudioEngine();
  audio.disposeSharedAudioEngine();
  assert.equal(harness.contexts[1].closeCalls, 1, "explicit dispose closes AudioContext exactly once");

  // SSR / no window.addEventListener environment must not throw.
  const ssrHarness = createAudioHarness({ omitWindowListeners: true });
  const ssrAudio = await loadAudioModule(ssrHarness);
  const ssrEngine = ssrAudio.getSharedAudioEngine();
  await ssrEngine.preload();
  ssrAudio.disposeSharedAudioEngine();
  assert.equal(ssrHarness.contexts[0].closeCalls, 1);
});

test("AbortError, cancelUnusedPreloads, and transient network/HTTP errors recover on retry", async () => {
  // Part A: cancelUnusedPreloads aborts an in-flight accompaniment bank on unmount,
  // and a later song using that bank downloads and decodes cleanly.
  let releaseFlute = null;
  let fluteAttempts = 0;
  const abortHarness = createAudioHarness({
    fetchImpl(url, init) {
      if (url === "/audio/instruments/flute.m4a") {
        fluteAttempts += 1;
        if (fluteAttempts === 1) {
          return new Promise((resolve, reject) => {
            releaseFlute = resolve;
            init.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            }, { once: true });
          });
        }
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        async arrayBuffer() { return new ArrayBuffer(16); },
      });
    },
  });
  const abortAudio = await loadAudioModule(abortHarness);
  const abortSession = await createPlayerSession(abortHarness, abortAudio);

  const fluteSong = makeSongData("flute-1", [fluteEvent]);
  const mounted1 = abortSession.mount({ data: fluteSong });
  await flushMicrotasks();
  assert.equal(fluteAttempts, 1);
  assert.ok(releaseFlute, "flute fetch should be in flight");

  // User leaves song before flute finishes downloading.
  mounted1.unmount();
  await flushMicrotasks();
  const fluteCall1 = abortHarness.fetchCalls.find((c) => c.url === "/audio/instruments/flute.m4a");
  assert.equal(fluteCall1.aborted, true, "unmounting must abort unused accompaniment fetch");
  assert.equal(
    abortAudio.getSharedAudioEngine().isPrepared([...fluteSong.partEvents, ...fluteSong.backgroundEvents]),
    false,
    "aborted bank must not report prepared",
  );
  assert.equal(
    abortAudio.getSharedAudioEngine().isPrepared(fluteSong.partEvents),
    true,
    "clarinet stays prepared across accompaniment abort",
  );

  // Opening a flute song again retries flute and finishes cleanly.
  const mounted2 = abortSession.mount({ data: makeSongData("flute-2", [fluteEvent]) });
  await flushMicrotasks();
  const readyFluteTree = mounted2.rerender();
  assert.equal(fluteAttempts, 2, "aborted accompaniment bank must be retried on next open");
  assert.ok(
    findElement(readyFluteTree, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜"),
    "player recovers from prior abort without getting stuck loading",
  );
  assert.equal(
    abortAudio.getSharedAudioEngine().isPrepared([...fluteSong.partEvents, ...fluteSong.backgroundEvents]),
    true,
  );
  mounted2.unmount();

  // Part B: Direct AbortError + Network error + HTTP 503 on clarinet never permanently lock failedBanks.
  let clarinetAttempt = 0;
  const retryHarness = createAudioHarness({
    fetchImpl(url) {
      if (url === "/audio/instruments/clarinet-recorded.m4a") {
        clarinetAttempt += 1;
        if (clarinetAttempt === 1) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          return Promise.reject(err);
        }
        if (clarinetAttempt === 2) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (clarinetAttempt === 3) {
          return Promise.resolve({ ok: false, status: 503, async arrayBuffer() { return new ArrayBuffer(0); } });
        }
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        async arrayBuffer() { return new ArrayBuffer(16); },
      });
    },
  });
  const retryAudio = await loadAudioModule(retryHarness);
  const retrySession = await createPlayerSession(retryHarness, retryAudio);
  // A Clarinet 3 part: the bank these attempts fetch is the one its notes need.
  const clarinetPart = makeSongData("retry").partEvents;

  // Attempt 1 (AbortError) via PracticePlayer mount: audioLoading must settle back to false.
  const m1 = retrySession.mount({ data: makeSongData("retry-1") });
  await flushMicrotasks();
  const t1 = m1.rerender();
  assert.ok(
    findElement(t1, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜"),
    "AbortError must not leave audioLoading stuck",
  );
  assert.equal(retryAudio.getSharedAudioEngine().isPrepared(clarinetPart), false);
  m1.unmount();

  // Attempt 2 (Network TypeError) via next song mount: audioLoading settles back to false.
  const m2 = retrySession.mount({ data: makeSongData("retry-2") });
  await flushMicrotasks();
  const t2 = m2.rerender();
  assert.ok(
    findElement(t2, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜"),
    "Network error must not leave audioLoading stuck",
  );
  assert.equal(retryAudio.getSharedAudioEngine().isPrepared(clarinetPart), false);
  m2.unmount();

  // Attempt 3 (HTTP 503) via preload(), followed by Attempt 4 (HTTP 200) via prepare().
  const engine = retryAudio.getSharedAudioEngine();
  await engine.preload(clarinetPart);
  assert.equal(engine.isPrepared(clarinetPart), false);
  await engine.prepare(clarinetPart);
  assert.equal(clarinetAttempt, 4);
  assert.equal(engine.isPrepared(clarinetPart), true, "bank must succeed once network recovers");
});

test("decodeAudioData timeout prevents hanging spinner and falls back to synth playback", async () => {
  // Part A: Direct PracticeAudioEngine with short decodeTimeoutMs (50ms).
  let hangDecode = true;
  const directHarness = createAudioHarness({
    decodeImpl() {
      if (hangDecode) return new Promise(() => {});
      return Promise.resolve({ duration: 10, length: 44100, sampleRate: 44100 });
    },
  });
  const directAudio = await loadAudioModule(directHarness);
  const engine = new directAudio.PracticeAudioEngine({ decodeTimeoutMs: 50 });

  const startMs = Date.now();
  await engine.preload([makeSongData("timeout-direct").partEvents[0]]);
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 1000, `preload should resolve quickly after 50ms timeout (took ${elapsedMs}ms)`);
  assert.equal(engine.isPrepared(makeSongData("timeout-direct").partEvents), false, "timed-out bank is not marked prepared");
  assert.equal(directHarness.decodeCalls.length, 2, "the other clarinet sound is tried too");

  // Playing right after decode timeout must immediately fall back to synth without re-stalling on decodeAudioData.
  await engine.play({
    bpm: 100,
    speed: 1,
    startBeat: 0,
    stopBeat: 4,
    events: [makeSongData("timeout-direct").partEvents[0]],
  });
  assert.equal(directHarness.decodeCalls.length, 2, "play immediately after failed preload uses synth fallback without stalling again");
  assert.equal(directHarness.contexts[0].oscillators.length, 1, "synth fallback must schedule oscillator note");
  assert.ok(directHarness.contexts[0].oscillators[0].periodicWave, "clarinet fallback uses periodicWave");
  assert.equal(directHarness.contexts[0].bufferSources.length, 0);
  engine.stop();

  // Once decodeAudioData recovers, prepare() retries and switches back to sampled playback.
  hangDecode = false;
  await engine.prepare([makeSongData("timeout-direct").partEvents[0]]);
  assert.equal(engine.isPrepared(makeSongData("timeout-direct").partEvents), true);
  assert.equal(directHarness.decodeCalls.length, 3);
  await engine.play({
    bpm: 100,
    speed: 1,
    startBeat: 0,
    stopBeat: 4,
    events: [makeSongData("timeout-direct").partEvents[0]],
  });
  assert.equal(directHarness.contexts[0].bufferSources.length, 1, "recovered bank schedules AudioBufferSourceNode");
  engine.dispose();

  // Part B: PracticePlayer UI spinner recovers when default 15s decode timeout fires.
  const uiHarness = createAudioHarness({
    capTimeoutMs: 30,
    decodeImpl() { return new Promise(() => {}); },
  });
  const uiAudio = await loadAudioModule(uiHarness);
  const uiSession = await createPlayerSession(uiHarness, uiAudio);
  const mounted = uiSession.mount({ data: makeSongData("timeout-ui") });

  assert.ok(
    findElement(mounted.tree, (node) => node.type === "button" && node.props["aria-label"] === "載入完成後開始播放"),
    "spinner shows while decode is pending",
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const afterTimeoutTree = mounted.rerender();
  assert.ok(uiHarness.recordedTimeoutDelays.includes(15_000), "default decode timeout should be 15000ms");
  const playBtn = findElement(afterTimeoutTree, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
  assert.ok(playBtn && playBtn.props["aria-busy"] === false, "audioLoading must return to false after decode timeout");
  mounted.unmount();
});

test("the own part plays its instrument's samples, and only Clarinet 3's own part takes the clarinet colour", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  // songParser gives the own part its instrument's GM program: 43 for 大提琴, 72 for Clarinet 3.
  const celloPart = { startBeat: 0, durationBeats: 1, midi: 48, velocity: .8, track: "part", midiProgram: 43, instrumentFamily: "strings" };
  const celloInBackground = { ...celloPart, track: "background", partId: "P5", partName: "Violoncello" };
  const clarinetPart = makeSongData("colour").partEvents[0];
  const clarinetInBackground = { ...clarinetPart, track: "background", partId: "P4", partName: "Clarinet 1" };

  await engine.prepare([celloInBackground]);
  assert.deepEqual(harness.fetchCalls, [], "a cello in the background downloads nothing");
  await engine.prepare([celloPart, celloInBackground]);
  assert.deepEqual(harness.fetchCalls.map((call) => call.url), ["/audio/instruments/cello-solo.m4a"], "a cello part needs only the cello samples");
  assert.equal(engine.isPrepared([celloPart]), true);
  assert.equal(engine.isPrepared([clarinetPart]), false, "the clarinet samples are not loaded for a cello song");

  const context = harness.contexts[0];
  const presence = context.filters.find((filter) => filter.type === "peaking");
  const [partGain, backgroundGain] = [context.gainNodes[1], context.gainNodes[2]];
  assert.deepEqual(presence.targets, [partGain], "the clarinet colour feeds the part's volume");
  const routesOf = async (event) => {
    const before = context.gainNodes.length;
    await engine.play({ bpm: 120, speed: 1, startBeat: 0, stopBeat: 4, events: [event] });
    engine.stop();
    return context.gainNodes.slice(before).flatMap((node) => node.targets)
      .flatMap((target) => (target.pan ? target.targets : [target]));
  };
  assert.deepEqual(await routesOf(celloPart), [partGain], "大提琴 goes to the part's volume without the clarinet colour");
  assert.deepEqual(await routesOf(clarinetPart), [presence], "Clarinet 3 goes through its colour");
  assert.ok(harness.fetchCalls.some((call) => call.url === "/audio/instruments/clarinet-recorded.m4a"));
  assert.deepEqual(await routesOf(clarinetInBackground), [backgroundGain], "a clarinet in the background has no solo colour");
  // The other strings of a full score have no samples; a sampled cello would be far quieter than they are.
  assert.deepEqual(await routesOf(celloInBackground), [backgroundGain], "a cello in the background goes to the background");
  assert.equal(context.bufferSources.length, 3, "all but the background cello, a synthesized string like its neighbours, play samples");
  audio.disposeSharedAudioEngine();
});

test("Safari interrupted state resumes in place and closed state rebuilds AudioContext", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const songEvents = makeSongData("safari-state").partEvents;

  await engine.preload(songEvents);
  engine.setVolumes(0.75, 0.5, 1);
  assert.equal(harness.contexts.length, 1);
  assert.equal(harness.fetchCalls.length, 1);
  assert.equal(engine.isPrepared(songEvents), true);

  // Safari 'interrupted': resume existing context without rebuilding or refetching.
  harness.contexts[0].state = "interrupted";
  assert.equal(engine.isPrepared(songEvents), true, "interrupted context still retains decoded buffers");
  await engine.prepare(songEvents);
  assert.equal(harness.contexts.length, 1, "interrupted state must not create a new AudioContext");
  assert.equal(harness.contexts[0].resumeCalls, 1, "interrupted state must call resume()");
  assert.equal(harness.contexts[0].state, "running");
  assert.equal(harness.fetchCalls.length, 1, "interrupted state must reuse decoded buffers without refetching");

  // Safari 'closed': isPrepared becomes false, prepare() rebuilds context, preserves volumes, resumes and reloads.
  harness.contexts[0].state = "closed";
  assert.equal(engine.isPrepared(songEvents), false, "closed AudioContext must report not prepared");
  await engine.prepare(songEvents);
  assert.equal(harness.contexts.length, 2, "closed AudioContext must be rebuilt cleanly");
  assert.equal(harness.contexts[1].resumeCalls, 1, "rebuilt AudioContext must be resumed in prepare()");
  assert.equal(harness.contexts[1].state, "running");
  assert.equal(harness.fetchCalls.length, 2, "rebuilt AudioContext must reload sample buffers");
  assert.equal(engine.isPrepared(songEvents), true);
  // Check preserved gain values on rebuilt AudioContext (index 0 is masterGain, 1..3 are part/background/metronome).
  assert.ok(Math.abs(harness.contexts[1].gainNodes[1].gain.value - 0.75 * 1.06) < 1e-6, "part volume preserved on rebuild");
  assert.ok(Math.abs(harness.contexts[1].gainNodes[2].gain.value - 0.5 * 0.43) < 1e-6, "background volume preserved on rebuild");
  assert.ok(Math.abs(harness.contexts[1].gainNodes[3].gain.value - 1 * 0.34) < 1e-6, "metronome volume preserved on rebuild");
  audio.disposeSharedAudioEngine();
});

/** No note may stand out, least of all from the one beside it. */
function assertEquallyLoud(loudness, lowest) {
  const steps = loudness.slice(1).map((value, index) => Math.abs(value - loudness[index]));
  const step = Math.max(...steps);
  const at = lowest + steps.indexOf(step);
  assert.ok(step < 2.5, `MIDI ${at} and ${at + 1} are ${step.toFixed(1)} phon apart`);
  const range = Math.max(...loudness) - Math.min(...loudness);
  assert.ok(range < 5, `the loudest and the softest note are ${range.toFixed(1)} phon apart`);
}

function decodeM4aPcm(url, sampleRate = 22050) {
  const pcm = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", fileURLToPath(url), "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", String(sampleRate), "pipe:1"],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  const read = (from, seconds) => {
    const first = Math.round(from * sampleRate);
    return Array.from({ length: Math.round(seconds * sampleRate) }, (_, index) => pcm.readInt16LE((first + index) * 2) / 32768);
  };
  return { sampleRate, read, totalSeconds: pcm.length / 2 / sampleRate };
}

for (const { name, file, part, lowest, highest, expectedSeconds } of [
  // From the open C string to a little above the highest sample.
  { name: "cello", file: "cello-solo", part: { midiProgram: 43, instrumentFamily: "strings" }, lowest: 36, highest: 88, expectedSeconds: 49 * 3.7 },
  { name: "recorded clarinet", file: "clarinet-recorded", part: { midiProgram: 72, instrumentFamily: "woodwind" }, lowest: 48, highest: 93, expectedSeconds: 42 * 3.7 },
]) test(`${name} notes: short ones are heard, all are equally loud to the ear and in tune, and a held one loops without a seam`, async () => {
  const { sampleRate, read, totalSeconds } = decodeM4aPcm(new URL(`../public/audio/instruments/${file}.m4a`, import.meta.url));
  assert.ok(Math.abs(totalSeconds - expectedSeconds) < 0.001, `${file}.m4a decoded duration ${totalSeconds}s differs from expected ${expectedSeconds}s`);
  const power = (samples) => samples.reduce((sum, value) => sum + value * value, 0) / samples.length;
  const level = (samples) => 10 * Math.log10(power(samples));
  const similarity = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0) / a.length / Math.sqrt(power(a) * power(b));
  /** The mean pitch, in cents from the frequency: how fast the phase against it turns, 100 ms at a time. */
  const centsFrom = (samples, frequency) => {
    const block = Math.round(sampleRate / 10);
    let turned = 0;
    let previous = null;
    let blocks = 0;
    for (let start = 0; start + block <= samples.length; start += block) {
      let re = 0;
      let im = 0;
      for (let index = start; index < start + block; index += 1) {
        const angle = 2 * Math.PI * frequency * index / sampleRate;
        // A Hann window keeps the overtones out: the low strings' fundamental is weak.
        const windowed = samples[index] * Math.sin(Math.PI * (index - start) / block) ** 2;
        re += windowed * Math.cos(angle);
        im -= windowed * Math.sin(angle);
      }
      const phase = Math.atan2(im, re);
      if (previous !== null) {
        turned += Math.atan2(Math.sin(phase - previous), Math.cos(phase - previous));
        blocks += 1;
      }
      previous = phase;
    }
    const drift = turned / (2 * Math.PI) / (blocks * block / sampleRate);
    return 1200 * Math.log2((frequency + drift) / frequency);
  };

  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const play = async (midi, durationBeats) => {
    const note = { startBeat: 0, durationBeats, midi, velocity: .8, track: "part", ...part };
    await engine.prepare([note]);
    const before = harness.contexts[0].bufferSources.length;
    await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: durationBeats, events: [note] });
    engine.stop();
    return harness.contexts[0].bufferSources[before];
  };

  const beginnings = [];
  const loudness = [];
  for (let midi = lowest; midi <= highest; midi += 1) {
    const short = await play(midi, .125);
    const sampleStart = short.startOffset;
    assert.equal(short.loop, false);
    const heldLevel = level(read(sampleStart + 1, 1.5));
    const difference = level(read(short.startOffset, .125)) - heldLevel;
    assert.ok(difference > -3, `MIDI ${midi}: a .125 s note starts ${difference.toFixed(1)} dB from the held level`);

    const held = await play(midi, 12);
    const rate = held.playbackRate.value;
    const cents = centsFrom(read(sampleStart + .5, 2), 440 * 2 ** ((midi - 69) / 12) / rate);
    // A vibrato that is cut off at both ends has a mean a few cents beside its middle.
    assert.ok(Math.abs(cents) < 8, `MIDI ${midi} sounds ${cents.toFixed(1)} cents off`);
    // Most notes are over in half a second, so how a note begins counts as much as how it is held.
    beginnings.push(phon(read(sampleStart + .03, 8192 / sampleRate), sampleRate, rate));
    const parts = [1, 1.35, 1.7, 2.05].map((from) => phon(read(sampleStart + from, 8192 / sampleRate), sampleRate, rate));
    loudness.push(parts.reduce((sum, value) => sum + value, 0) / parts.length);

    assert.equal(held.loop, true);
    assert.equal(held.startOffset, short.startOffset);
    assert.ok(held.loopStart > held.startOffset && held.loopEnd < sampleStart + 4, `MIDI ${midi} loops inside its sample`);
    assert.ok(held.loopEnd - held.loopStart > 1.5, `MIDI ${midi}: a long loop is not heard as a pulse`);
    const seam = similarity(read(held.loopStart - .02, .04), read(held.loopEnd - .02, .04));
    assert.ok(seam > .98, `MIDI ${midi}: the loop's two ends match only ${seam.toFixed(2)}`);
  }
  assertEquallyLoud(beginnings, lowest);
  assertEquallyLoud(loudness, lowest);
  audio.disposeSharedAudioEngine();
});

test("the recorded clarinet: only for clarinets, the old one plays on until it is there and when it cannot be had", async () => {
  let arrive = null;
  let broken = false;
  const harness = createAudioHarness({
    fetchImpl: async (url) => {
      if (url.endsWith("clarinet-recorded.m4a")) {
        if (broken) return { ok: false, status: 404 };
        await new Promise((resolve) => { arrive = resolve; });
      }
      return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(url).buffer };
    },
  });
  const audio = await loadAudioModule(harness);
  const clarinet = makeSongData("voice").partEvents[0];
  const inBackground = { ...clarinet, track: "background", partId: "P4", partName: "Clarinet 1" };
  const cello = { ...clarinet, midi: 48, midiProgram: 43, instrumentFamily: "strings" };
  const soundsOf = async (engine, events) => {
    const context = harness.contexts.at(-1);
    const before = context.bufferSources.length;
    await engine.play({ bpm: 120, speed: 1, startBeat: 0, stopBeat: 4, events });
    engine.stop();
    return context.bufferSources.slice(before).map(({ buffer }) => new TextDecoder().decode(buffer.encoded).split("/").at(-1));
  };

  const engine = audio.getSharedAudioEngine();
  engine.setClarinetVoice("standard");
  await engine.prepare([clarinet]);
  assert.equal(harness.fetchCalls.length, 1, "the recorded one is not downloaded for who chose the old one");
  engine.setClarinetVoice("recorded");
  assert.equal(engine.isPrepared([clarinet]), false);
  await engine.play({ bpm: 120, speed: 1, startBeat: 0, stopBeat: 4, events: beatEvents(1) });
  const loading = engine.prepare([clarinet]);
  await flushMicrotasks();
  engine.scheduleNote(clarinet, 1, 1);
  assert.match(new TextDecoder().decode(harness.contexts[0].bufferSources.at(-1).buffer.encoded), /clarinet-sprite/, "the old one plays while the new one loads");
  arrive();
  await loading;
  assert.deepEqual(await soundsOf(engine, [clarinet, inBackground, cello]), ["clarinet-recorded.m4a", "clarinet-recorded.m4a", "cello-solo.m4a"]);
  engine.setClarinetVoice("standard");
  assert.deepEqual(await soundsOf(engine, [clarinet, inBackground]), ["clarinet-sprite.m4a", "clarinet-sprite.m4a"]);
  audio.disposeSharedAudioEngine();

  broken = true;
  const offline = audio.getSharedAudioEngine();
  offline.setClarinetVoice("standard");
  await offline.prepare([clarinet]);
  offline.setClarinetVoice("recorded");
  await offline.prepare([clarinet]);
  assert.deepEqual(await soundsOf(offline, [clarinet]), ["clarinet-sprite.m4a"], "not a synthesizer");
  audio.disposeSharedAudioEngine();

  const fresh = audio.getSharedAudioEngine();
  await fresh.preload([clarinet]);
  assert.deepEqual(await soundsOf(fresh, [clarinet]), ["clarinet-sprite.m4a"], "the old one is fetched when the recorded one fails at the first visit");
  audio.disposeSharedAudioEngine();
});

test("the metronome turned on while the other clarinet sound loads stays on when it arrives", async () => {
  let arrive = null;
  const harness = createAudioHarness({
    fetchImpl: async (url) => {
      if (url.endsWith("clarinet-sprite.m4a")) await new Promise((resolve) => { arrive = resolve; });
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(16) };
    },
  });
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const player = session.mount({ data: makeSongData("switch-volumes") });
  await flushMicrotasks();
  const press = (matches) => findElement(player.rerender(), (node) => node.type === "button" && matches(node)).props.onClick();
  const labelled = (text) => (node) => node.props["aria-pressed"] !== undefined
    && findElement(node, (inside) => inside.type === "span" && inside.props.children === text);
  press((node) => node.props["aria-label"] === "播放樂譜");
  await flushMicrotasks();
  const engine = audio.getSharedAudioEngine();
  const set = [];
  const setVolumes = engine.setVolumes.bind(engine);
  engine.setVolumes = (...volumes) => { set.push(volumes); setVolumes(...volumes); };
  press(labelled("真人錄音音色"));
  await flushMicrotasks();
  press(labelled("跟譜打拍"));
  player.rerender();
  assert.equal(set.at(-1)[2], 1);
  const before = set.length;
  arrive();
  await flushMicrotasks();
  assert.ok(set.length > before, "the loaded sound has started");
  assert.equal(set.at(-1)[2], 1, "the metronome is still on");
  player.unmount();
  audio.disposeSharedAudioEngine();
});

test("the switch for the recorded clarinet: on at first, turned off for every song, not there for a cello", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const switchIn = (tree) => findElement(tree, (node) => node.type === "button" && node.props["aria-pressed"] !== undefined
    && findElement(node, (inside) => inside.type === "span" && inside.props.children === "真人錄音音色"));
  const asked = () => harness.fetchCalls.map(({ url }) => url.split("/").at(-1));

  const first = session.mount({ data: makeSongData("switch-one") });
  await flushMicrotasks();
  assert.equal(switchIn(first.rerender()).props["aria-pressed"], true);
  assert.deepEqual(asked(), ["clarinet-recorded.m4a"]);
  switchIn(first.rerender()).props.onClick();
  assert.equal(switchIn(first.rerender()).props["aria-pressed"], false);
  await flushMicrotasks();
  assert.deepEqual(asked(), ["clarinet-recorded.m4a", "clarinet-sprite.m4a"]);
  first.unmount();

  const second = session.mount({ data: makeSongData("switch-two") });
  assert.equal(switchIn(second.rerender()).props["aria-pressed"], false, "the next song plays the old one too");
  second.unmount();

  const celloSong = makeSongData("switch-cello");
  celloSong.song.instrument = "cello";
  const third = session.mount({ data: celloSong });
  assert.ok(!switchIn(third.rerender()));
  third.unmount();
  audio.disposeSharedAudioEngine();
});

test("switching while playing goes on from where the music is, with the other sound", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);
  const songData = makeSongData("switch-playing");
  songData.partEvents = [0, 1, 2, 3].map((startBeat) => ({ ...songData.partEvents[0], startBeat }));
  const player = session.mount({ data: songData });
  await flushMicrotasks();
  const button = (label) => findElement(player.rerender(), (node) => node.type === "button" && node.props["aria-label"] === label);
  button("播放樂譜").props.onClick();
  await flushMicrotasks();
  const [context] = harness.contexts;
  const before = context.bufferSources.length;
  assert.ok(before > 0);
  context.currentTime = .045 + 2 * 60 / 96; // the third beat begins
  findElement(player.rerender(), (node) => node.type === "button" && findElement(node, (inside) => inside.type === "span" && inside.props.children === "真人錄音音色")).props.onClick();
  await flushMicrotasks();
  const again = context.bufferSources.slice(before);
  assert.equal(again.length, 2, "the third and the fourth note");
  assert.ok(again.every((source) => source.startTime >= context.currentTime));
  assert.equal(again[0].startOffset, 30, "MIDI 60 in the old samples, ten seconds apart; in the recorded ones it is at 15");
  assert.ok(button("暫停樂譜"), "it is still playing");
  player.unmount();
  audio.disposeSharedAudioEngine();
});

test("plucked cello notes: in tune, equally loud to the ear, and they die away instead of being held", async () => {
  const { sampleRate, read, totalSeconds } = decodeM4aPcm(new URL("../public/audio/instruments/cello-pizz.m4a", import.meta.url));
  assert.ok(Math.abs(totalSeconds - 13 * 3) < 0.001, `cello-pizz.m4a decoded duration ${totalSeconds}s differs from expected 39s`);
  const level = (samples) => 10 * Math.log10(samples.reduce((sum, value) => sum + value * value, 0) / samples.length + 1e-12);
  /** How strongly the samples hold this frequency. */
  const strength = (samples, frequency) => {
    let [re, im] = [0, 0];
    samples.forEach((value, index) => {
      const angle = 2 * Math.PI * frequency * index / sampleRate;
      const windowed = value * Math.sin(Math.PI * index / samples.length) ** 2;
      re += windowed * Math.cos(angle);
      im += windowed * Math.sin(angle);
    });
    return Math.hypot(re, im);
  };

  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const noteOf = (midi, durationBeats, more) => (
    { startBeat: 0, durationBeats, midi, velocity: .8, track: "part", midiProgram: 43, instrumentFamily: "strings", ...more }
  );
  const play = async (note) => {
    await engine.prepare([note]);
    const before = harness.contexts[0].bufferSources.length;
    await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: note.durationBeats, events: [note] });
    engine.stop();
    return harness.contexts[0].bufferSources[before];
  };

  const loudness = [];
  for (let midi = 36; midi <= 81; midi += 1) {
    const held = await play(noteOf(midi, 12, { plucked: true }));
    assert.equal(held.loop, false, `MIDI ${midi}: a plucked note is never held`);
    const rate = held.playbackRate.value;
    // It must end inside its own slot: the next one is another note.
    assert.ok(held.stopTime - held.startTime < 3 / rate, `MIDI ${midi} stops before the next sample`);
    const [pluck, ringing] = [read(held.startOffset, .2), read(held.startOffset + .05, .5)];
    loudness.push(phon(read(held.startOffset, 2048 / sampleRate), sampleRate, rate));
    assert.ok(level(read(held.startOffset, .03)) > level(pluck) - 6, `MIDI ${midi} starts with the pluck`);
    assert.ok(level(read(held.startOffset + 2.79, .2)) < -70, `MIDI ${midi} has died away`);
    const frequency = 440 * 2 ** ((midi - 69) / 12) / rate;
    const inTune = [1, 2, 3].reduce((sum, harmonic) => sum + strength(ringing, frequency * harmonic), 0);
    for (const cents of [-50, 50]) {
      const off = [1, 2, 3].reduce((sum, harmonic) => sum + strength(ringing, frequency * harmonic * 2 ** (cents / 1200)), 0);
      assert.ok(inTune > off, `MIDI ${midi} is nearer to its own pitch than to one ${cents} cents away`);
    }
  }
  assertEquallyLoud(loudness, 36);

  const urls = harness.fetchCalls.map((call) => call.url);
  assert.deepEqual(urls, ["/audio/instruments/cello-pizz.m4a"], "only plucked notes: the bowed samples are not loaded");
  assert.equal((await play(noteOf(48, 12))).loop, true, "a bowed note is still held");
  assert.equal(harness.fetchCalls.length, 2);
  audio.disposeSharedAudioEngine();
});

/** Clicks, one per beat, each with its own pitch: synthesized, so no samples are needed. */
const beatEvents = (count) => Array.from({ length: count }, (_, beat) => ({
  startBeat: beat, durationBeats: .5, midi: 60 + beat, velocity: .5, track: "metronome", instrumentFamily: "percussion",
}));
const scheduledBeats = (harness) => harness.contexts[0].oscillators.map((oscillator) => ({
  beat: Math.round(69 + 12 * Math.log2(oscillator.frequency.value / 440)) - 60,
  at: oscillator.startTime,
}));

test("an A-B loop goes round without a gap, with nobody drawing the screen", async () => {
  for (const [name, options, lap] of [
    ["one tempo", { bpm: 60, speed: 1 }, 4],
    ["slower practice", { bpm: 60, speed: .5 }, 8],
    // Beats 2 and 3 at 60, beats 4 and 5 at 120.
    ["a tempo change inside", { bpm: 60, speed: 1, tempoMap: [{ beat: 0, bpm: 60 }, { beat: 4, bpm: 120 }] }, 3],
  ]) {
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const engine = audio.getSharedAudioEngine();
    await engine.play({ ...options, startBeat: 3, stopBeat: 6, loop: { startBeat: 2, endBeat: 6 }, events: beatEvents(8) });
    harness.runClock(lap * 5);
    const heard = scheduledBeats(harness);
    assert.deepEqual(heard.slice(0, 11).map(({ beat }) => beat), [3, 4, 5, 2, 3, 4, 5, 2, 3, 4, 5], name);
    // The same beat of each lap comes exactly one lap after the last one.
    for (const beat of [2, 3, 4, 5]) {
      const times = heard.filter((item) => item.beat === beat).map(({ at }) => at);
      assert.ok(times.length >= 5, `${name}: beat ${beat} is played every lap`);
      for (let index = 1; index < times.length; index += 1) {
        assert.ok(Math.abs(times[index] - times[index - 1] - lap) < 1e-6, `${name}: lap ${index} of beat ${beat}`);
      }
    }
    audio.disposeSharedAudioEngine();
  }
});

test("the position goes round with the loop and never leaves it", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  await engine.play({ bpm: 60, speed: 1, startBeat: 2, stopBeat: 6, loop: { startBeat: 2, endBeat: 6 }, events: beatEvents(8) });
  const [context] = harness.contexts;
  const startsAt = scheduledBeats(harness)[0].at;
  for (const [seconds, beat] of [[0, 2], [3.5, 5.5], [4.5, 2.5], [8, 2], [403.25, 5.25]]) {
    context.currentTime = startsAt + seconds;
    assert.ok(Math.abs(engine.currentBeat() - beat) < 1e-6, `${seconds} s: ${engine.currentBeat()}`);
  }
  for (let seconds = 0; seconds < 40; seconds += .01) {
    context.currentTime = startsAt + seconds;
    const beat = engine.currentBeat();
    assert.ok(beat >= 2 && beat < 6, `${seconds} s: ${beat}`);
  }
  audio.disposeSharedAudioEngine();
});

test("stopping ends the loop, and playing without one ends at the last beat", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 4, loop: { startBeat: 0, endBeat: 4 }, events: beatEvents(4) });
  engine.stop();
  const afterStop = scheduledBeats(harness).length;
  harness.runClock(30);
  assert.equal(scheduledBeats(harness).length, afterStop);
  await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 4, events: beatEvents(4) });
  harness.runClock(60);
  assert.deepEqual(scheduledBeats(harness).slice(afterStop).map(({ beat }) => beat), [0, 1, 2, 3]);
  audio.disposeSharedAudioEngine();
});

test("a grace note belongs to its note: a loop or a start on that note plays it, one that ends there does not", async () => {
  // Bar 2 (beats 4 to 8) opens with a grace note, and so does bar 3. The first one is slurred, so it overlaps a little.
  const click = (midi, startBeat, durationBeats, leadsTo) => ({
    startBeat, durationBeats, midi, velocity: .5, track: "metronome", instrumentFamily: "percussion", ...(leadsTo ? { leadsTo } : {}),
  });
  const events = [click(60, 0, 3.84), click(69, 3.84, .19, 4), click(67, 4, 3.84), click(63, 7.84, .16, 8), click(64, 8, 4)];
  const heard = (harness) => harness.contexts[0].oscillators.map((oscillator) => [
    Math.round(69 + 12 * Math.log2(oscillator.frequency.value / 440)), oscillator.startTime,
  ]).sort((a, b) => a[1] - b[1]);
  for (const speed of [1, .5]) {
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const engine = audio.getSharedAudioEngine();
    await engine.play({ bpm: 60, speed, startBeat: 4, stopBeat: 12, loop: { startBeat: 4, endBeat: 8 }, events });
    assert.ok(heard(harness)[0][1] > .012, "the first one is not cut short");
    assert.equal(engine.currentBeat(), 4);
    harness.runClock(12 / speed);
    const laps = heard(harness).slice(0, 6);
    assert.deepEqual(laps.map(([midi]) => midi), [69, 67, 69, 67, 69, 67]);
    for (let index = 0; index < 6; index += 2) {
      assert.ok(Math.abs(laps[index + 1][1] - laps[index][1] - .16 / speed) < 1e-6, "just before its note");
      if (index) assert.ok(Math.abs(laps[index + 1][1] - laps[index - 1][1] - 4 / speed) < 1e-6, "the lap keeps its length");
    }
    audio.disposeSharedAudioEngine();
  }
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  await audio.getSharedAudioEngine().play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 12, events });
  harness.runClock(13);
  assert.deepEqual(heard(harness).map(([midi]) => midi), [60, 69, 67, 63, 64], "played through, each sounds once");
  audio.disposeSharedAudioEngine();
});

test("starting so close to the end of a loop that its grace note is partly past still plays the rest of it", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const click = { velocity: .5, track: "metronome", instrumentFamily: "percussion" };
  await audio.getSharedAudioEngine().play({
    bpm: 60, speed: 1, startBeat: 7.9, stopBeat: 8, loop: { startBeat: 4, endBeat: 8 },
    events: [{ ...click, midi: 69, startBeat: 3.84, durationBeats: .16, leadsTo: 4 }, { ...click, midi: 67, startBeat: 4, durationBeats: 3.8 }],
  });
  const [small, main] = harness.contexts[0].oscillators;
  assert.equal(Math.round(small.frequency.value), 440);
  assert.ok(small.startTime >= 0 && small.startTime < main.startTime);
  audio.disposeSharedAudioEngine();
});

test("starting a hair before the end of a loop goes on with its first beat", async () => {
  const endBeat = Array.from({ length: 20 }, () => .2).reduce((sum, length) => sum + length, 0);
  assert.ok(endBeat > 4, "the bar line is a rounding error past beat 4");
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  await engine.prepare(beatEvents(4));
  harness.contexts[0].currentTime = 100; // late enough for that error to vanish in the clock's own rounding
  await engine.play({ bpm: 60, speed: 1, startBeat: 4, stopBeat: 8, loop: { startBeat: 0, endBeat }, events: beatEvents(4) });
  harness.runClock(112);
  assert.deepEqual(scheduledBeats(harness).slice(0, 8).map(({ beat }) => beat), [0, 1, 2, 3, 0, 1, 2, 3]);
  audio.disposeSharedAudioEngine();
});

/** Eight beats that get louder, stay so for two and get softer again, on the synthesizer and on the sampled clarinet. */
const swelling = {
  startBeat: 0, durationBeats: 8, midi: 60, velocity: .2,
  swell: [{ beat: 4, velocity: .8 }, { beat: 6, velocity: .8 }, { beat: 8, velocity: .4 }],
};
const swellingNotes = [
  ["synthesizer", { ...swelling, track: "background", instrumentFamily: "percussion" }],
  ["clarinet", { ...swelling, track: "part", midiProgram: 72, instrumentFamily: "woodwind" }],
];
const loudnessAtBeat = (beat) => (beat < 4 ? .2 + .15 * beat : beat < 6 ? .8 : .8 - .2 * (beat - 6));

/** Plays the note and gives back the loudness it was asked to have, one function per time it is started. */
async function playedLoudness(note, options, seconds = 0) {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  await engine.prepare([note]);
  const mixer = harness.contexts[0].gainNodes.length;
  await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 8, events: [note], ...options });
  harness.runClock(seconds);
  const notes = harness.contexts[0].gainNodes.slice(mixer).map(({ gain }) => gain)
    .filter(({ asked }) => asked.length > 3)
    .map((gain) => ({ from: gain.asked[0][2], to: gain.asked.at(-1)[2], at: (time) => valueAt(gain, time) }));
  audio.disposeSharedAudioEngine();
  return notes;
}

test("a note that swells follows its loudness in time", async () => {
  for (const [name, note] of swellingNotes) {
    const [{ from, at }] = await playedLoudness(note, {});
    const one = at(from + 5) / .8;
    for (const beat of [.5, 1, 2.5, 3.9, 4.5, 6.5, 7.5]) {
      assert.ok(Math.abs(at(from + beat) / one - loudnessAtBeat(beat)) < 1e-6, `${name}, beat ${beat}: ${at(from + beat) / one}`);
    }
  }
});

test("a swelling note is as loud as it should be from the middle, at half speed, across a tempo change and in a loop", async () => {
  for (const [name, note] of swellingNotes) {
    const [whole] = await playedLoudness(note, {});
    const one = whole.at(whole.from + 5) / .8;
    const matches = (heard, moments, how) => {
      for (const [seconds, beat] of moments) {
        const loudness = heard.at(heard.from + seconds) / one;
        assert.ok(Math.abs(loudness - loudnessAtBeat(beat)) < 1e-6, `${name}, ${how}, beat ${beat}: ${loudness}`);
      }
    };
    matches((await playedLoudness(note, { startBeat: 2 }))[0], [[.5, 2.5], [1, 3], [3, 5], [5, 7]], "from the middle");
    matches((await playedLoudness(note, { speed: .5 }))[0], [[1, .5], [4, 2], [10, 5], [14, 7]], "half speed");
    // Beats 0 and 1 at 60, the rest at 120.
    matches((await playedLoudness(note, { tempoMap: [{ beat: 0, bpm: 60 }, { beat: 2, bpm: 120 }] }))[0], [[1, 1], [2.5, 3], [4.5, 7]], "tempo change");
    const laps = await playedLoudness(note, { startBeat: 3, stopBeat: 5, loop: { startBeat: 1, endBeat: 5 } }, 12);
    assert.ok(laps.length >= 3, name);
    matches(laps[0], [[.5, 3.5], [1.5, 4.5]], "the first lap");
    for (const lap of laps.slice(1, 3)) matches(lap, [[.5, 1.5], [2, 3], [3.5, 4.5]], "a lap of the loop");
  }
});

test("a note that does not swell is asked for exactly what it always was", async () => {
  const expected = {
    synthesizer: [
      "setValueAtTime 0.0001 0.0450", "exponentialRampToValueAtTime 0.2000 0.0630",
      "setValueAtTime 0.1640 7.8450", "exponentialRampToValueAtTime 0.0001 8.0450",
    ],
    clarinet: [
      "setValueAtTime 0.0001 0.0450", "exponentialRampToValueAtTime 0.6500 0.0590",
      "setValueAtTime 0.6110 7.9050", "exponentialRampToValueAtTime 0.0001 8.0450",
    ],
  };
  for (const [name, swellingNote] of swellingNotes) {
    const note = { ...swellingNote, swell: undefined };
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const engine = audio.getSharedAudioEngine();
    await engine.prepare([note]);
    const mixer = harness.contexts[0].gainNodes.length;
    await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 8, events: [note] });
    const asked = harness.contexts[0].gainNodes.slice(mixer).flatMap(({ gain }) => gain.asked);
    assert.deepEqual(asked.map(([what, value, time]) => `${what} ${value.toFixed(4)} ${time.toFixed(4)}`), expected[name], name);
    audio.disposeSharedAudioEngine();
  }
});

test("an air note is noise with the envelope of a clarinet note, the same noise every time", async () => {
  const tone = { startBeat: 0, durationBeats: 1, midi: 60, velocity: .5, track: "part", midiProgram: 72, instrumentFamily: "woodwind" };
  const swell = [{ beat: 1, velocity: .8 }];
  const play = async (events) => {
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const engine = audio.getSharedAudioEngine();
    await engine.prepare(events);
    const [context] = harness.contexts;
    const mixer = context.gainNodes.length;
    await engine.play({ bpm: 60, speed: 1, startBeat: 0, stopBeat: 4, events });
    audio.disposeSharedAudioEngine();
    return { noises: context.buffers, sources: context.bufferSources, envelopes: context.gainNodes.slice(mixer).map(({ gain }) => gain.asked) };
  };
  const { noises: none } = await play([tone]);
  assert.equal(none.length, 0, "a song without such notes makes no noise");
  for (const note of [tone, { ...tone, swell }]) {
    const { noises, sources, envelopes: [clarinet, air] } = await play([note, { ...note, air: true }]);
    assert.equal(sources[0].buffer.getChannelData, undefined, "the clarinet note plays its sample");
    assert.equal(sources[1].buffer, noises[0]);
    const share = air[1][1] / clarinet[1][1];
    assert.deepEqual(
      air.map(([what, value, time]) => [what, value.toFixed(6), time]),
      clarinet.map(([what, value, time]) => [what, (value > .001 ? value * share : value).toFixed(6), time]),
    );
  }
  const samplesOf = async () => {
    const { noises } = await play([{ ...tone, air: true }, { ...tone, startBeat: 1, air: true }]);
    assert.equal(noises.length, 1);
    return Array.from(noises[0].getChannelData());
  };
  const samples = await samplesOf();
  assert.deepEqual(samples, await samplesOf());
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  assert.ok(Math.abs(mean) < .01 && Math.max(...samples.slice(0, 1000)) > .9 && Math.min(...samples.slice(0, 1000)) < -.9);
});

test("late accompaniment joins running playback in place without stopping solo notes, shifting beats, or breaking an A-B loop", async () => {
  const harness = createAudioHarness();
  const audio = await loadAudioModule(harness);
  const engine = audio.getSharedAudioEngine();
  const part = [0, 1, 2, 3].map((startBeat) => ({
    startBeat, durationBeats: 1, midi: 60 + startBeat, velocity: .8,
    track: "part", midiProgram: 72, instrumentFamily: "woodwind",
  }));
  const background = [
    // A 4-beat held chord spanning across beat 1.5, plus quarter notes on every beat.
    { startBeat: 0, durationBeats: 4, midi: 55, velocity: .6, track: "background", instrumentFamily: "strings", partId: "P2", partName: "Cello" },
    ...[0, 1, 2, 3].map((startBeat) => ({
      startBeat, durationBeats: 1, midi: 72, velocity: .7,
      track: "background", instrumentFamily: "strings", partId: "P3", partName: "Violin I",
    })),
  ];
  await engine.prepare(part);
  await engine.play({
    bpm: 60, speed: 1, startBeat: 0, stopBeat: 8, loop: { startBeat: 0, endBeat: 4 }, events: part,
  });
  const [context] = harness.contexts;
  const soloNodesBeforeJoin = [...context.bufferSources];
  assert.equal(soloNodesBeforeJoin.length, 8, "two laps of solo notes are pre-scheduled");

  // Join halfway through beat 1 of lap 0 (anchorTime is 0.045, so beat 1.5 is at 1.545).
  context.currentTime = 1.545;
  engine.addBackgroundEvents(background);

  assert.ok(
    soloNodesBeforeJoin.every((node) => node.immediateStopCalls === 0),
    "existing solo notes must never be stopped when background joins",
  );
  assert.ok(Math.abs(engine.currentBeat() - 1.5) < 1e-6, "playback beat position must not jump");

  // Lap 0 (0.045..4.045): only upcoming onsets (beats 2 and 3) join — beats 0, 1, and the mid-note chord [0..4] do not cut in.
  const lap0Bg = context.oscillators.filter((osc) => osc.startTime < 4.045 - 1e-6).map((osc) => Number(osc.startTime.toFixed(3))).sort((a, b) => a - b);
  assert.deepEqual(lap0Bg, [2.045, 3.045], "lap 0 schedules only upcoming background onsets");

  // Already-scheduled lap 1 (4.045..8.045): receives the full bar including beat 0 and the held chord.
  const lap1Bg = context.oscillators
    .filter((osc) => osc.startTime >= 4.045 - 1e-6 && osc.startTime < 8.045 - 1e-6)
    .map((osc) => Number(osc.startTime.toFixed(3)))
    .sort((a, b) => a - b);
  assert.deepEqual(lap1Bg, [4.045, 4.045, 5.045, 6.045, 7.045], "pre-scheduled loop lap 1 gets all background events");

  // Advance into lap 2 and confirm both solo and background continue looping cleanly without duplicates.
  harness.runClock(10);
  const lap2Bg = context.oscillators
    .filter((osc) => osc.startTime >= 8.045 - 1e-6 && osc.startTime < 12.045 - 1e-6)
    .map((osc) => Number(osc.startTime.toFixed(3)))
    .sort((a, b) => a - b);
  assert.deepEqual(lap2Bg, [8.045, 8.045, 9.045, 10.045, 11.045], "lap 2 loops with all background events");
  audio.disposeSharedAudioEngine();
});

test("PracticePlayer joins delayed background without interrupting solo, including when background arrives while play() is awaiting", async () => {
  // Case A: background arrives mid-playback after solo has already started.
  {
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const session = await createPlayerSession(harness, audio);
    const baseSong = {
      ...makeSongData("late-bg-playing", []),
      song: { ...makeSongData("late-bg-playing", []).song, bpm: 60, totalBeats: 8, hasBackground: true, backgroundLoading: true },
      partEvents: [0, 1, 2, 3].map((startBeat) => ({
        startBeat, durationBeats: 1, midi: 60, velocity: .8, track: "part", midiProgram: 72, instrumentFamily: "woodwind",
      })),
    };
    const mounted = session.mount({ data: baseSong });
    await flushMicrotasks();
    const playBtn = findElement(mounted.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
    playBtn.props.onClick();
    await flushMicrotasks();

    const [context] = harness.contexts;
    const initialSolo = [...context.bufferSources];
    assert.equal(initialSolo.length, 4);
    context.currentTime = 1.545;

    const lateBg = [0, 1, 2, 3].map((startBeat) => ({
      startBeat, durationBeats: 1, midi: 72, velocity: .7,
      track: "background", instrumentFamily: "strings", partId: "P2", partName: "Violin I",
    }));
    mounted.rerender({
      data: {
        ...baseSong,
        song: { ...baseSong.song, backgroundLoading: false },
        backgroundEvents: lateBg,
      },
    });
    await flushMicrotasks();

    assert.ok(initialSolo.every((node) => node.immediateStopCalls === 0), "solo nodes stay uninterrupted");
    const joinedStarts = context.oscillators.map((osc) => Number(osc.startTime.toFixed(3))).sort((a, b) => a - b);
    assert.deepEqual(joinedStarts, [2.045, 3.045], "upcoming accompaniment notes join without pausing");
    mounted.unmount();
    audio.disposeSharedAudioEngine();
  }

  // Case B: background finishes loading while startEngineAt is still awaiting context.resume().
  {
    let releaseResume = () => {};
    const resumeGate = new Promise((resolve) => { releaseResume = resolve; });
    const harness = createAudioHarness();
    const audio = await loadAudioModule(harness);
    const session = await createPlayerSession(harness, audio);
    const baseSong = {
      ...makeSongData("late-bg-race", []),
      song: { ...makeSongData("late-bg-race", []).song, bpm: 60, totalBeats: 4, hasBackground: true, backgroundLoading: true },
    };
    const mounted = session.mount({ data: baseSong });
    await flushMicrotasks();
    const [context] = harness.contexts;
    const originalResume = context.resume.bind(context);
    context.resume = async () => {
      await resumeGate;
      await originalResume();
    };

    const playBtn = findElement(mounted.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
    const playPromise = playBtn.props.onClick();
    await flushMicrotasks();

    const lateBg = [
      { startBeat: 0, durationBeats: 1, midi: 72, velocity: .7, track: "background", instrumentFamily: "strings", partId: "P2", partName: "Violin I" },
    ];
    mounted.rerender({
      data: {
        ...baseSong,
        song: { ...baseSong.song, backgroundLoading: false },
        backgroundEvents: lateBg,
      },
    });
    await flushMicrotasks();
    assert.equal(context.oscillators.length, 0, "playback has not started until resume finishes");

    releaseResume();
    await playPromise;
    await flushMicrotasks();
    assert.equal(context.oscillators.length, 1, "background arrived during resume await still joins beat 0");
    assert.equal(Number(context.oscillators[0].startTime.toFixed(3)), 0.045);
    mounted.unmount();
    audio.disposeSharedAudioEngine();
  }
});

test("volumes snap immediately before playback starts and across song switches, while mid-playback changes ramp smoothly", async () => {
  const harness = createAudioHarness();
  harness.context.localStorage.setItem(
    "practice-settings:muted-song",
    JSON.stringify({ version: 6, partVolume: 0, backgroundVolume: 0, metronomeOn: false }),
  );
  harness.context.localStorage.setItem(
    "practice-settings:loud-song",
    JSON.stringify({ version: 6, partVolume: 1, backgroundVolume: .8, metronomeOn: true }),
  );
  const audio = await loadAudioModule(harness);
  const session = await createPlayerSession(harness, audio);

  // 1. Fresh load with part=0, background=0, metronome=off: pressing play without touching sliders never ramps from 1.
  const mutedSong = makeSongData("muted-song", [fluteEvent]);
  const firstMount = session.mount({ data: mutedSong });
  await flushMicrotasks();
  findElement(firstMount.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜").props.onClick();
  await flushMicrotasks();

  const [context] = harness.contexts;
  const [, partGain, backgroundGain, metronomeGain] = context.gainNodes;
  assert.equal(partGain.gain.value, 0, "muted part gain is 0 at first beat");
  assert.equal(backgroundGain.gain.value, 0, "muted background gain is 0 at first beat");
  assert.equal(metronomeGain.gain.value, 0, "disabled metronome gain is 0 at first beat");
  for (const [label, node] of [["part", partGain], ["background", backgroundGain], ["metronome", metronomeGain]]) {
    assert.equal(
      node.gain.asked.some(([what]) => what === "setTargetAtTime"),
      false,
      `${label} gain must snap without setTargetAtTime before playback starts`,
    );
  }

  // 2. Mid-playback volume adjustment still uses setTargetAtTime for smooth click-free transitions.
  const engine = audio.getSharedAudioEngine();
  engine.setVolumes(.5, .4, 1);
  assert.equal(partGain.gain.asked.at(-1)[0], "setTargetAtTime", "mid-playback part volume ramps smoothly");
  assert.equal(backgroundGain.gain.asked.at(-1)[0], "setTargetAtTime", "mid-playback background volume ramps smoothly");
  assert.equal(metronomeGain.gain.asked.at(-1)[0], "setTargetAtTime", "mid-playback metronome ramps smoothly");
  firstMount.unmount();

  // 3. Play a loud song, then switch to the muted song and play immediately: gains snap to 0 without leaking.
  const loudMount = session.mount({ data: makeSongData("loud-song", [fluteEvent]) });
  await flushMicrotasks();
  findElement(loudMount.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜").props.onClick();
  await flushMicrotasks();
  assert.ok(partGain.gain.value > 1, "loud song plays with full part gain");
  assert.ok(metronomeGain.gain.value > .3, "loud song plays with metronome on");
  loudMount.unmount();

  const beforeSwitchCounts = [partGain, backgroundGain, metronomeGain].map((node) => node.gain.asked.length);
  const secondMutedMount = session.mount({ data: mutedSong });
  await flushMicrotasks();
  findElement(secondMutedMount.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜").props.onClick();
  await flushMicrotasks();

  for (const [index, [label, node]] of [["part", partGain], ["background", backgroundGain], ["metronome", metronomeGain]].entries()) {
    const newCalls = node.gain.asked.slice(beforeSwitchCounts[index]);
    assert.equal(node.gain.value, 0, `${label} gain snaps back to 0 on muted song`);
    assert.ok(newCalls.some(([what]) => what === "cancelScheduledValues"), `${label} cancels prior automation`);
    assert.ok(newCalls.some(([what, value]) => what === "setValueAtTime" && value === 0), `${label} sets 0 immediately`);
    assert.equal(newCalls.some(([what]) => what === "setTargetAtTime"), false, `${label} must not ramp from previous song's volume`);
  }
  secondMutedMount.unmount();
  audio.disposeSharedAudioEngine();
});
