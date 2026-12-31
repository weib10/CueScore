import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findElement, findElements, jsxRuntime } from "./hookRuntime.mjs";
import { compilePageTurn, linkPlayerParts } from "./playerParts.mjs";

const playerSourceUrl = new URL("../app/PracticePlayer.tsx", import.meta.url);
const practiceStatusSourceUrl = new URL("../app/practiceStatus.ts", import.meta.url);

async function compilePracticeStatusModule(context) {
  const source = await readFile(practiceStatusSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "practiceStatus.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, {
    context,
    identifier: practiceStatusSourceUrl.href,
  });
  await mod.link(() => { throw new Error("Unexpected import in practiceStatus.ts"); });
  await mod.evaluate();
  return mod;
}

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

async function renderPracticePlayer(props, { deferPrepare = false, deferMetronome = false } = {}) {
  const source = await readFile(playerSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "PracticePlayer.tsx",
  }).outputText;
  const storedValues = new Map();
  const listeners = new Map();
  const clock = { now: 0, nextFrame: null };
  let nextTimeoutId = 1;
  const pendingTimeouts = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    if (delay >= 1000) {
      const id = nextTimeoutId;
      nextTimeoutId += 1;
      pendingTimeouts.set(id, { delay, fn });
      return id;
    }
    return setTimeout(fn, delay);
  };
  const fakeClearTimeout = (id) => {
    if (pendingTimeouts.has(id)) {
      pendingTimeouts.delete(id);
      return;
    }
    clearTimeout(id);
  };
  const fakeWindow = {
    location: { origin: "http://192.168.0.10:3000" },
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 1,
    clearInterval: () => undefined,
  };
  const context = vm.createContext({
    cancelAnimationFrame: () => undefined,
    console,
    document: { addEventListener() {}, removeEventListener() {} },
    window: undefined,
    localStorage: {
      getItem: (key) => storedValues.get(key) ?? null,
      setItem: (key, value) => storedValues.set(key, value),
    },
    performance: { now: () => clock.now },
    requestAnimationFrame: (draw) => { clock.nextFrame = draw; return 1; },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  context.window = fakeWindow;
  fakeWindow.localStorage = context.localStorage;
  const audioEngines = [];
  let sharedAudioEngine = null;
  const metronomeEngines = [];
  let releasePrepare = () => {};
  let releaseMetronome = () => {};
  class FakePracticeAudioEngine {
    constructor() {
      this.stopCalls = 0;
      this.playCalls = 0;
      this.prepareCalls = 0;
      this.prepared = false;
      audioEngines.push(this);
    }

    isPrepared() { return this.prepared; }
    setClarinetVoice() {}
    cancelUnusedPreloads() {}

    async preload() {
      this.preloadCalls = (this.preloadCalls ?? 0) + 1;
      await this.download();
    }

    async prepare() {
      this.prepareCalls += 1;
      await this.download();
    }

    async download() {
      if (deferPrepare && !this.prepared) {
        await new Promise((resolve) => { releasePrepare = resolve; });
      }
      this.prepared = true;
    }

    setVolumes() {}
    async play() { this.playCalls += 1; }
    currentBeat() { return this.beat ?? 0; }
    stop() { this.stopCalls += 1; }
    dispose() { this.stop(); }
  }
  const { hooks, render } = createHookRuntime();
  const youtubePlayerType = function FakeYouTubePlayer() {};
  const pdfScoreType = function FakePdfScore() {};
  const recognizedScoreType = function FakeRecognizedScore() {};
  const metronomeType = function FakeIndependentMetronome() {};
  class FakeIndependentMetronomeAudio {
    constructor() {
      this.starts = [];
      this.stops = 0;
      metronomeEngines.push(this);
    }
    async prepare() {
      if (deferMetronome) await new Promise((resolve) => { releaseMetronome = resolve; });
    }
    start(settings) { this.starts.push(settings); }
    configure() {}
    stop() { this.stops++; }
    dispose() { this.stop(); }
  }
  const metronomeSource = await readFile(new URL("../app/metronome.ts", import.meta.url), "utf8");
  const metronomeModule = new vm.SourceTextModule(ts.transpileModule(metronomeSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText, { context });
  await metronomeModule.link(() => { throw new Error("Unexpected metronome import"); });
  await metronomeModule.evaluate();
  const practiceStatusModule = await compilePracticeStatusModule(context);
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(context, { ...hooks, useId: () => "test-id" })],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime(inlineParts))],
    ["./ThemeSwitch", syntheticModule(context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["./audioEngine", syntheticModule(context, {
      PracticeAudioEngine: FakePracticeAudioEngine,
      getSharedAudioEngine: () => (sharedAudioEngine ??= new FakePracticeAudioEngine()),
      disposeSharedAudioEngine: () => {
        sharedAudioEngine?.dispose();
        sharedAudioEngine = null;
      },
    })],
    ["./IndependentMetronome", syntheticModule(context, { IndependentMetronome: metronomeType })],
    ["./metronome", syntheticModule(context, {
      IndependentMetronomeAudio: FakeIndependentMetronomeAudio,
      scoreMetronomePattern: metronomeModule.namespace.scoreMetronomePattern,
    })],
    ["./PdfScore", syntheticModule(context, { PdfScore: pdfScoreType })],
    ["./pageTurn", await compilePageTurn(context)],
    ["./RecognizedScore", syntheticModule(context, { RecognizedScore: recognizedScoreType })],
    ["./practiceStatus", practiceStatusModule],
    ["./TotalScoreReview", syntheticModule(context, { TotalScoreReview: function FakeTotalScoreReview() {} })],
    ["./scoreSync", syntheticModule(context, {
      beatToVideoTime: () => 0,
      occurrenceBounds: () => ({ startBeat: 0, endBeat: 4 }),
      scoreSecondsAtBeat: () => 0,
      videoTimeToBeat: () => 0,
    })],
    ["./testSong", syntheticModule(context, {
      backgroundEvents: [],
      partEvents: [],
      measureRects: [],
      metronomeEvents: [],
      testSong: {},
      timeline: [],
    })],
    ["./useScreenAwake", syntheticModule(context, { useScreenAwake: () => ({ state: "off", showTip: false, arm() {}, dismissTip() {} }) })],
    ["./YouTubePlayer", syntheticModule(context, { YouTubePlayer: youtubePlayerType })],
  ]);
  await linkPlayerParts(context, modules, inlineParts);
  const playerModule = new vm.SourceTextModule(javascript, {
    context,
    identifier: playerSourceUrl.href,
  });
  await playerModule.link((specifier) => {
    const dependency = modules.get(specifier);
    if (!dependency) throw new Error(`Unexpected import: ${specifier}`);
    return dependency;
  });
  await playerModule.evaluate();
  let currentProps = props;
  const rerender = (nextProps = currentProps) => {
    currentProps = nextProps;
    return render(playerModule.namespace.PracticePlayer, currentProps);
  };
  return {
    audioEngines,
    /** The score sounds on to `beat`, `seconds` later, and the page draws a frame. */
    playOn: (beat, seconds) => {
      sharedAudioEngine.beat = beat;
      clock.now += seconds * 1000;
      clock.nextFrame();
    },
    wait: (seconds) => { clock.now += seconds * 1000; },
    metronomeEngines,
    metronomeType,
    releaseMetronome: () => releaseMetronome(),
    tree: rerender(),
    rerender,
    releasePrepare: () => releasePrepare(),
    pendingTimeouts,
    flushTimeouts: () => {
      const entries = Array.from(pendingTimeouts.entries());
      pendingTimeouts.clear();
      for (const [, entry] of entries) entry.fn();
    },
    youtubePlayerType,
    pdfScoreType,
    recognizedScoreType,
  };
}

test("score tempo can be fine-tuned in one BPM steps", async () => {
  const rendered = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "Test", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
  });

  const bpmSlider = findElement(rendered.tree, (node) => (
    node.type === "input" && node.props["aria-label"] === "樂譜 BPM"
  ));
  assert.ok(bpmSlider, "the score player should expose a BPM control");
  assert.equal(bpmSlider.props.step, "1");
  assert.equal(bpmSlider.props.value, 80);

  bpmSlider.props.onChange({ target: { value: "81" } });
  const updated = rendered.rerender();
  const bpmOutput = findElement(updated, (node) => node.type === "output" && node.props.children === "81 BPM");
  assert.ok(bpmOutput, "the exact selected BPM should be visible");
});

test("unpaired playlist videos are not offered as audio for the open score", async () => {
  const youtubeLibrary = {
    playlist: { playlistId: "playlist", url: "https://www.youtube.com/playlist?list=playlist" },
    playlistVideoIds: ["bandwagon", "different-march"],
    standaloneVideoIds: [],
    videos: {
      bandwagon: { videoId: "bandwagon", songId: "song", title: "The Bandwagon", segments: [] },
      "different-march": { videoId: "different-march", songId: null, title: "Entry March of the Boyars", segments: [] },
    },
  };
  const { tree } = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "The Bandwagon", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    youtubeLibrary,
  });

  const picker = findElement(tree, (node) => node.type === "select");
  assert.ok(picker, "the paired score audio picker should render");
  const labels = findElements(picker, (node) => node.type === "option")
    .map((option) => option.props.children);
  assert.deepEqual(labels, ["請選擇影片", "The Bandwagon"]);
});

test("the YouTube section says when the settings could not be read, not that nothing is paired", async () => {
  const rendered = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "合成曲", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    youtubeLibraryError: "YouTube 設定檔損壞",
  });
  const section = () => findElement(rendered.rerender(), (node) => node.type === "section" && String(node.props?.className).includes("youtube-section"));
  const pill = () => findElement(section(), (node) => String(node.props?.className).startsWith("youtube-status-pill")).props.children;
  const lasting = () => findElement(section(), (node) => node.props?.role === "alert");
  assert.equal(lasting()?.props.children, "YouTube 設定檔損壞");
  // It stays, so it is part of the section: .youtube-messages lies over the controls and is for messages that leave.
  assert.equal(findElement(section(), (node) => node.props?.className === "youtube-messages"), null);
  assert.equal(pill(), "讀不到設定");
  findElement(section(), (node) => node.props?.className === "youtube-section-toggle").props.onClick();
  assert.equal(lasting()?.props.children, "YouTube 設定檔損壞", "also when the section is open");
  assert.equal(findElement(section(), (node) => node.props?.children === "這份樂譜尚未配對 YouTube 影片。"), null, "nobody knows whether it is");
});

test("an unpaired video is attached only after explicit confirmation", async () => {
  const actions = [];
  const selections = [];
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["bandwagon"],
    videos: {
      bandwagon: { videoId: "bandwagon", songId: null, title: "The Bandwagon", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "The Bandwagon", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    canManageLibrary: true,
    youtubeLibrary,
    onSelectVideo: (videoId) => selections.push(videoId),
    onYouTubeAction: async (action, payload) => {
      actions.push({ action, payload });
      return youtubeLibrary;
    },
  });

  const pairingSelect = findElement(rendered.tree, (node) => (
    node.type === "select" && node.props["aria-label"] === "選擇要配對的 YouTube 影片"
  ));
  assert.ok(pairingSelect, "the library manager should expose an explicit pairing choice");
  pairingSelect.props.onChange({ target: { value: "bandwagon" } });

  const updated = rendered.rerender();
  const pairButton = findElement(updated, (node) => (
    node.type === "button" && node.props.children === "配對到這份樂譜"
  ));
  assert.ok(pairButton && !pairButton.props.disabled, "the pairing must require the explicit submit button");
  const pairingForm = findElement(updated, (node) => (
    node.type === "form" && node.props.className === "youtube-source-form"
  ));
  pairingForm.props.onSubmit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{
    action: "bind",
    payload: { videoId: "bandwagon", songId: "song", title: "The Bandwagon" },
  }]);
  assert.deepEqual(Array.from(selections), ["bandwagon"]);
});

test("only an explicit list choice changes the selected YouTube video", async () => {
  const selections = [];
  const selectedVideoId = "video-a";
  const youtubeLibrary = {
    playlist: { playlistId: "playlist", url: "https://www.youtube.com/playlist?list=playlist" },
    playlistVideoIds: ["video-a", "video-b"],
    standaloneVideoIds: [],
    videos: {
      "video-a": {
        videoId: "video-a",
        songId: "song",
        title: "A",
        segments: [{
          id: "whole",
          name: "Whole",
          startSeconds: 0,
          endSeconds: 120,
          scoreStartOccurrenceId: "m1",
          scoreEndOccurrenceId: "m1",
          confirmed: true,
        }],
      },
      "video-b": { videoId: "video-b", songId: "song", title: "B", segments: [] },
    },
  };
  const { tree, youtubePlayerType } = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "Test", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    canManageLibrary: true,
    youtubeLibrary,
    selectedVideoId,
    onSelectVideo: (videoId) => selections.push(videoId),
  });

  const picker = findElement(tree, (node) => node.type === "select" && node.props.value === selectedVideoId);
  assert.ok(picker, "the YouTube list picker should render");
  picker.props.onChange({ target: { value: "video-b" } });
  assert.deepEqual(selections, ["video-b"], "a deliberate list choice changes the selection");

  const player = findElement(tree, (node) => node.type === youtubePlayerType);
  assert.ok(player, "the selected YouTube video should render in the player");
  player.props.onReady({ duration: 120, rates: [1], videoId: "video-b", title: "B" });
  player.props.onVideo("video-b", "B");
  assert.deepEqual(
    selections,
    ["video-b"],
    "player lifecycle callbacks must not make the list jump to another video",
  );
});

test("YouTube and score playback can run at the same time", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "A", segments: [] },
    },
  };
  const { audioEngines, tree, rerender, youtubePlayerType } = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "Test", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    youtubeLibrary,
    selectedVideoId: "video-a",
  });
  const player = findElement(tree, (node) => node.type === youtubePlayerType);
  const youtubeHandle = {
    currentTime: () => 0,
    duration: () => 120,
    pauseCalls: 0,
    playCalls: 0,
    pause() { this.pauseCalls += 1; },
    play() { this.playCalls += 1; },
    seek() {},
    setRate() {},
  };
  player.props.ref.current = youtubeHandle;

  // Both sources have to finish loading before either transport is live.
  player.props.onReady({ duration: 120, rates: [1], videoId: "video-a", title: "A" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const ready = rerender();

  const scorePlay = findElement(ready, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
  const youtubePlay = findElement(ready, (node) => node.type === "button" && node.props["aria-label"] === "播放 YouTube");
  assert.ok(scorePlay && youtubePlay, "both independent playback buttons should render");

  await scorePlay.props.onClick();
  assert.equal(youtubeHandle.pauseCalls, 0, "starting the score must not pause YouTube");
  assert.equal(audioEngines.length, 1, "score playback should start its audio engine");

  youtubePlay.props.onClick();
  player.props.onState(1);
  assert.equal(youtubeHandle.playCalls, 1, "the YouTube playback button should start the video");
  assert.equal(audioEngines[0].stopCalls, 0, "starting YouTube must not stop score playback");
});

test("the YouTube list can be searched without losing the current selection", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a", "video-b", "video-c"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "Alpha", segments: [] },
      "video-b": { videoId: "video-b", songId: "song", title: "Beta Tune", segments: [] },
      "video-c": { videoId: "video-c", songId: "song", title: "Gamma", segments: [] },
    },
  };
  const { tree, rerender } = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "Test", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
      timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
      measureRects: [],
      partEvents: [],
      backgroundEvents: [],
      metronomeEvents: [],
    },
    youtubeLibrary,
    selectedVideoId: "video-a",
  });

  const search = findElement(tree, (node) => node.type === "input" && node.props.type === "search");
  assert.ok(search, "the YouTube list should have a search field");
  search.props.onChange({ target: { value: "beta" } });

  const filteredTree = rerender();
  const picker = findElement(filteredTree, (node) => node.type === "select" && node.props.value === "video-a");
  const optionValues = findElements(picker, (node) => node.type === "option").map((option) => option.props.value);
  assert.deepEqual(
    optionValues,
    ["video-a", "video-b"],
    "search should retain the current video and show only matching alternatives",
  );
});

const soloScore = {
  song: { songId: "song", title: "Test", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 4, pdfUrl: "/score.pdf" },
  timeline: [{ occurrenceId: "m1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 }],
  measureRects: [],
  partEvents: [],
  backgroundEvents: [],
  metronomeEvents: [],
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("independent metronome seeds from the selected measure and keeps changes only within the song", async () => {
  const data = {
    ...soloScore,
    song: { ...soloScore.song, totalBeats: 7, tempoMap: [{ beat: 0, bpm: 80 }, { beat: 4, bpm: 120 }] },
    timeline: [
      soloScore.timeline[0],
      { occurrenceId: "m2", printedMeasureId: "m2", printedNumber: 2, startBeat: 4, endBeat: 7, pass: 1,
        timeSignature: { beats: 6, beatType: 8 } },
    ],
  };
  const rendered = await renderPracticePlayer({ data });
  const panel = () => findElement(rendered.rerender(), (node) => node.type === rendered.metronomeType);
  const open = (tree = rendered.rerender()) => findElement(tree, (node) => node.props?.children === "獨立節拍器").props.onClick();
  findElement(rendered.tree, (node) => node.props?.name === "scoreBeat").props.onChange({ target: { value: "4" } });
  findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "BPM 加一").props.onClick();
  open();
  assert.equal(panel().props.settings.meter, "6/8");
  assert.equal(panel().props.settings.bpm, 81, "convert the current scaled quarter-note tempo to dotted quarters");
  panel().props.onChange({ bpm: 70, volume: 0 });
  panel().props.onClose();
  open();
  assert.equal(panel().props.settings.bpm, 70);
  const nextSong = { ...soloScore, song: { ...soloScore.song, songId: "next", bpm: 92 } };
  open(rendered.rerender({ data: nextSong }));
  assert.equal(panel().props.settings.bpm, 92);
  assert.equal(panel().props.settings.meter, "4");
  assert.equal(panel().props.settings.volume, 0, "sound preferences are browser-wide");

  const legacy = {
    ...soloScore,
    song: { ...soloScore.song, songId: "legacy", bpm: 76, scoreTempoAvailable: false, tempoMap: [{ beat: 0, bpm: 76 }] },
    timeline: [{ ...soloScore.timeline[0], timeSignature: { beats: 6, beatType: 8 } }],
  };
  open(rendered.rerender({ data: legacy }));
  assert.equal(panel().props.settings.meter, "6/8");
  assert.equal(panel().props.settings.bpm, 84, "missing score tempo falls back in the selected meter's beat unit");

  const fromWord = { ...legacy, song: { ...legacy.song, songId: "word", bpm: 216, printedTempo: "Vivace", tempoMap: [{ beat: 0, bpm: 216 }] } };
  open(rendered.rerender({ data: fromWord }));
  assert.equal(panel().props.settings.bpm, 144, "a tempo word gives the metronome its speed");
});

test("independent metronome cancels queued score play and ignores audio unlock after close", async () => {
  const rendered = await renderPracticePlayer({ data: soloScore }, { deferPrepare: true, deferMetronome: true });
  findElement(rendered.tree, (node) => node.type === rendered.pdfScoreType)?.props?.onInitialPageReady?.();
  const readyTree = rendered.rerender();
  const panel = () => findElement(rendered.rerender(), (node) => node.type === rendered.metronomeType);
  findElement(readyTree, (node) => node.props?.["aria-label"] === "載入完成後開始播放").props.onClick();
  findElement(rendered.rerender(), (node) => node.props?.children === "獨立節拍器").props.onClick();
  panel().props.onToggle();
  assert.equal(panel().props.status, "starting");
  rendered.releasePrepare();
  await settled();
  assert.equal(rendered.audioEngines[0].playCalls, 0);
  panel().props.onClose();
  rendered.releaseMetronome();
  await settled();
  assert.equal(rendered.metronomeEngines[0].starts.length, 0);
});

test("independent metronome waits for YouTube pause, then yields to native play", async () => {
  const videoId = "video-a";
  const rendered = await renderPracticePlayer({
    data: soloScore,
    selectedVideoId: videoId,
    youtubeLibrary: {
      playlist: null, playlistVideoIds: [], standaloneVideoIds: [videoId],
      videos: { [videoId]: { videoId, songId: "song", title: "Video A", segments: [] } },
    },
  }, { deferMetronome: true });
  const panel = () => findElement(rendered.rerender(), (node) => node.type === rendered.metronomeType);
  const video = findElement(rendered.tree, (node) => node.type === rendered.youtubePlayerType).props;
  let pauses = 0;
  video.ref.current = { pause: () => { pauses++; }, play() {} };
  video.onReady({ duration: 60, rates: [1], title: "" });
  video.onState(3);
  findElement(rendered.rerender(), (node) => node.props?.children === "獨立節拍器").props.onClick();
  assert.equal(pauses, 0, "opening the panel does not pause anything");
  panel().props.onToggle();
  video.onState(1);
  assert.equal(pauses, 2, "a late playing event reissues the pause");
  assert.equal(rendered.metronomeEngines[0].starts.length, 0);
  video.onState(2);
  rendered.releaseMetronome();
  await settled();
  assert.equal(panel().props.status, "playing");
  video.onState(1);
  assert.equal(panel().props.status, "stopped");
  panel().props.onToggle();
  rendered.flushTimeouts();
  await settled();
  assert.match(panel().props.error, /YouTube/);
  rendered.releaseMetronome();
  await settled();
  assert.equal(rendered.metronomeEngines[0].starts.length, 1, "pause timeout cannot start a click");

  video.onState(2);
  findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "播放 YouTube").props.onClick();
  video.onError("autoplay");
  panel().props.onToggle();
  rendered.releaseMetronome();
  await settled();
  assert.equal(panel().props.status, "playing", "autoplay rejection clears the pending video start");
  assert.equal(pauses, 3, "no pause is requested after autoplay is blocked");
});

test("the score play button reports the sample download instead of looking idle", async () => {
  const rendered = await renderPracticePlayer({ data: soloScore }, { deferPrepare: true });
  findElement(rendered.tree, (node) => node.type === rendered.pdfScoreType)?.props?.onInitialPageReady?.();
  const loadingTree = rendered.rerender();

  assert.equal(rendered.audioEngines.length, 1, "opening a score warms the samples once the first page is ready");
  assert.equal(rendered.audioEngines[0].preloadCalls, 1);

  const status = findElement(loadingTree, (node) => (
    typeof node.props?.className === "string" && node.props.className.includes("audio-status is-loading")
  ));
  assert.ok(status, "the wait for the instrument samples must be stated on screen");

  const play = findElement(loadingTree, (node) => (
    node.type === "button" && node.props["aria-label"] === "載入完成後開始播放"
  ));
  assert.ok(play, "the play button should say what a tap will do while loading");
  assert.equal(play.props["aria-busy"], true);

  rendered.releasePrepare();
  await settled();
  const readyTree = rendered.rerender();
  assert.ok(
    findElement(readyTree, (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜"),
    "the button returns to plain play once the samples are decoded",
  );
  assert.equal(rendered.audioEngines[0].playCalls, 0, "warming samples must not start playback on its own");
});

test("a tap during the sample download starts playback once, when it is ready", async () => {
  const rendered = await renderPracticePlayer({ data: soloScore }, { deferPrepare: true });
  findElement(rendered.tree, (node) => node.type === rendered.pdfScoreType)?.props?.onInitialPageReady?.();
  const loadingTree = rendered.rerender();

  findElement(loadingTree, (node) => (
    node.type === "button" && node.props["aria-label"] === "載入完成後開始播放"
  )).props.onClick();
  const queuedTree = rendered.rerender();

  const queued = findElement(queuedTree, (node) => (
    node.type === "button" && node.props["aria-label"] === "已排隊，載入完成後開始播放"
  ));
  assert.ok(queued, "the queued request must be visible, not silently held");

  // An impatient second tap must not cancel the first one.
  queued.props.onClick();
  await settled();
  rendered.rerender();

  rendered.releasePrepare();
  await settled();
  rendered.rerender();
  await settled();

  assert.equal(rendered.audioEngines.length, 1, "only one audio engine may exist");
  assert.equal(rendered.audioEngines[0].playCalls, 1, "playback starts exactly once");
  assert.ok(
    findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "暫停樂譜"),
    "playback should be running after the samples arrive",
  );
});

test("a chosen YouTube video reports loading until the iframe is ready", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a"],
    videos: { "video-a": { videoId: "video-a", songId: "song", title: "A", segments: [] } },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    youtubeLibrary,
    selectedVideoId: "video-a",
  });

  const loadingPlay = findElement(rendered.tree, (node) => (
    node.type === "button" && node.props["aria-label"] === "YouTube 影片載入中"
  ));
  assert.ok(loadingPlay, "a freshly chosen video must not look ready before the iframe is");
  assert.equal(loadingPlay.props.disabled, true, "the iframe ignores play() until it reports ready");

  const player = findElement(rendered.tree, (node) => node.type === rendered.youtubePlayerType);
  const handle = {
    playCalls: 0,
    currentTime: () => 0,
    duration: () => 120,
    pause() {},
    play() { this.playCalls += 1; },
    seek() {},
    setRate() {},
  };
  player.props.ref.current = handle;

  player.props.onReady({ duration: 120, rates: [1], videoId: "video-a", title: "A" });
  const readyTree = rendered.rerender();
  const readyPlay = findElement(readyTree, (node) => (
    node.type === "button" && node.props["aria-label"] === "播放 YouTube"
  ));
  assert.ok(readyPlay && !readyPlay.props.disabled, "the video becomes playable once ready");
  readyPlay.props.onClick();
  assert.equal(handle.playCalls, 1);
});

test("player without developer mode offers no score-source switch, even when MusicXML is present", async () => {
  const withXml = {
    ...soloScore,
    song: { ...soloScore.song, songId: "song-a", musicXml: "<score-partwise version=\"3.1\"/>" },
  };
  const rendered = await renderPracticePlayer({ data: withXml });

  assert.ok(findElement(rendered.tree, (node) => node.type === rendered.pdfScoreType), "shows the real PDF score");
  assert.equal(findElement(rendered.tree, (node) => node.type === rendered.recognizedScoreType), null);
  assert.equal(findElement(rendered.tree, (node) => node.props?.["aria-label"] === "樂譜來源切換"), null);
  assert.equal(
    findElement(rendered.tree, (node) => node.type === "button" && node.props.children === "辨識譜"),
    null,
  );
  assert.ok(findElement(rendered.tree, (node) => node.props?.["aria-label"] === "樂譜顯示模式"));
});

test("player in developer mode defaults to real score, switches to recognized notation, and resets on song change", async () => {
  const withXml = {
    ...soloScore,
    song: { ...soloScore.song, songId: "song-a", musicXml: "<score-partwise version=\"3.1\"/>" },
  };
  const rendered = await renderPracticePlayer({ data: withXml, devMode: true });

  assert.ok(findElement(rendered.tree, (node) => node.type === rendered.pdfScoreType), "defaults to real PDF score");
  assert.equal(findElement(rendered.tree, (node) => node.type === rendered.recognizedScoreType), null);
  assert.ok(findElement(rendered.tree, (node) => node.props?.["aria-label"] === "樂譜顯示模式"));

  const sourceSwitch = findElement(rendered.tree, (node) => node.props?.["aria-label"] === "樂譜來源切換");
  const recognizedButton = findElement(sourceSwitch, (node) => (
    node.type === "button" && node.props.children === "辨識譜"
  ));
  assert.ok(recognizedButton, "shows toggle when MusicXML is present");
  recognizedButton.props.onClick();
  const recognizedTree = rendered.rerender();

  assert.ok(
    findElement(recognizedTree, (node) => node.type === rendered.recognizedScoreType),
    "renders RecognizedScore after toggling",
  );
  assert.equal(findElement(recognizedTree, (node) => node.type === rendered.pdfScoreType), null);
  assert.equal(
    findElement(recognizedTree, (node) => node.props?.["aria-label"] === "樂譜顯示模式"),
    null,
    "hides page/continuous toggle in recognized notation view",
  );

  // Switching to a different song always resets back to the real score.
  const nextSong = {
    ...withXml,
    song: { ...withXml.song, songId: "song-b" },
  };
  const nextTree = rendered.rerender({ data: nextSong });
  assert.ok(findElement(nextTree, (node) => node.type === rendered.pdfScoreType));
  assert.equal(findElement(nextTree, (node) => node.type === rendered.recognizedScoreType), null);
});

test("the player shows the running build only in developer mode", async () => {
  const build = { version: "v-synthetic", commit: "abc1234+dirty" };
  const stampOf = (tree) => findElement(tree, (node) => node.props?.["data-dev-view"] === "build");

  const developer = await renderPracticePlayer({ data: soloScore, devMode: true, devBuild: build });
  const stamp = stampOf(developer.tree);
  assert.ok(stamp, "developer mode shows the build");
  assert.match(JSON.stringify(stamp.props.children), /abc1234\+dirty/);
  assert.match(JSON.stringify(stamp.props.children), /v-synthetic/);

  const normal = await renderPracticePlayer({ data: soloScore, devBuild: build });
  assert.equal(stampOf(normal.tree), null, "without developer mode there is no build stamp, whatever is passed");
});

test("developer mode can draw every measure box on the original score; a normal visit cannot", async () => {
  const boxed = {
    ...soloScore,
    song: { ...soloScore.song, totalBeats: 24 },
    timeline: [
      ...[1, 2, 3, 4, 5].map((number, index) => ({
        occurrenceId: `o${number}`, printedMeasureId: `measure-${index}`, printedNumber: number, startBeat: index * 4, endBeat: index * 4 + 4, pass: 1,
      })),
    ],
    measureRects: [
      { printedMeasureId: "measure-0", printedMeasureIds: ["measure-0"], printedNumber: 1, pageIndex: 0, rect: { x: .1, y: .1, width: .2, height: .05 } },
      { printedMeasureId: "measure-1", printedMeasureIds: ["measure-1", "measure-2", "measure-3"], printedNumber: 2, pageIndex: 0, rect: { x: .3, y: .1, width: .2, height: .05 } },
      { printedMeasureId: "measure-4", printedMeasureIds: ["measure-4"], printedNumber: 5, pageIndex: 1, rect: { x: .1, y: .2, width: .2, height: .05 } },
    ],
  };
  const toggles = (tree) => findElements(tree, (node) => node.type === "button" && node.props?.["data-dev-view"] === "boxes-toggle");
  const pdfOf = (tree, type) => findElement(tree, (node) => node.type === type);

  const developer = await renderPracticePlayer({ data: boxed, devMode: true });
  assert.equal(toggles(developer.tree).length, 2, "the desktop toolbar and the drawer each offer the toggle (the 譜面 menu is closed)");
  assert.equal(pdfOf(developer.tree, developer.pdfScoreType).props.devBoxes, undefined, "off at first");
  for (const toggle of toggles(developer.tree)) assert.equal(toggle.props["aria-pressed"], false);

  toggles(developer.tree)[0].props.onClick();
  const on = developer.rerender();
  for (const toggle of toggles(on)) assert.equal(toggle.props["aria-pressed"], true, "every copy of the toggle follows");
  const layers = pdfOf(on, developer.pdfScoreType).props.devBoxes;
  assert.equal(layers.length, 1);
  assert.deepEqual(layers[0].boxes.map((box) => [box.label, box.pageIndex]), [["1", 0], ["2–4", 0], ["5", 1]],
    "one box per rectangle; measures sharing one are labelled with the range");

  toggles(on)[1].props.onClick();
  assert.equal(pdfOf(developer.rerender(), developer.pdfScoreType).props.devBoxes, undefined, "the drawer's copy turns it off again");

  const normal = await renderPracticePlayer({ data: boxed });
  assert.equal(toggles(normal.tree).length, 0, "a normal visit has no toggle");
  assert.equal(findElement(normal.tree, (node) => typeof node.props?.children === "string" && node.props.children.includes("小節框")), null);
  assert.equal(pdfOf(normal.tree, normal.pdfScoreType).props.devBoxes, undefined);
});

test("developer mode compares the measure boxes and the MusicXML with the baseline the library read", async () => {
  const rect = (x, y = .1) => ({ x, y, width: .2, height: .05 });
  const occurrence = (number, index) => ({
    occurrenceId: `o${number}`, printedMeasureId: `measure-${index}`, printedNumber: number, startBeat: index * 4, endBeat: index * 4 + 4, pass: 1,
  });
  const xml = (...bodies) => `<score-partwise><part id="P1">${bodies.map((body, index) => `<measure number="${index + 1}">${body}</measure>`).join("")}</part></score-partwise>`;
  const scored = {
    ...soloScore,
    song: { ...soloScore.song, totalBeats: 16, musicXml: xml("<a/>", "<b/>", "<c/>", "<d/>") },
    timeline: [1, 2, 3, 4].map(occurrence),
    measureRects: [
      { printedMeasureId: "measure-0", printedNumber: 1, pageIndex: 0, rect: rect(.1) },
      { printedMeasureId: "measure-1", printedNumber: 2, pageIndex: 0, rect: rect(.3) },
      { printedMeasureId: "measure-2", printedNumber: 3, pageIndex: 1, rect: rect(.1) },
      { printedMeasureId: "measure-3", printedNumber: 4, pageIndex: 1, rect: rect(.3) },
    ],
  };
  const baseline = {
    state: "ready",
    // Measure 2 sat lower; measure 3 shared 2's rectangle on page 1.
    rects: [
      { printedMeasureId: "measure-0", printedNumber: 1, pageIndex: 0, rect: rect(.1) },
      { printedMeasureId: "measure-1", printedMeasureIds: ["measure-1", "measure-2"], printedNumber: 2, pageIndex: 0, rect: rect(.3, .2) },
      { printedMeasureId: "measure-3", printedNumber: 4, pageIndex: 1, rect: rect(.3) },
    ],
    timeline: [1, 2, 3, 4].map(occurrence),
    musicXml: xml("<a/>", "<b/>", "<c/>", "<x/>"),
  };
  const textOf = (node) => (node == null || typeof node === "boolean" ? "" : typeof node !== "object" ? String(node)
    : Array.isArray(node) ? node.map(textOf).join("") : textOf(node.props?.children));
  const strip = (tree) => findElement(tree, (node) => node.props?.["data-dev-view"] === "compare");
  const buttonNamed = (tree, name) => findElement(tree, (node) => node.type === "button" && node.props?.children === name);
  const group = (tree, label) => findElement(tree, (node) => node.props?.role === "group" && node.props?.["aria-label"] === label);
  const labels = (node) => findElements(node, (child) => child.type === "button").map((button) => button.props.children);
  const layersOf = (rendered, tree) => Array.from(findElement(tree, (node) => node.type === rendered.pdfScoreType).props.devBoxes ?? [],
    ({ side, boxes }) => [side, Array.from(boxes, (box) => `${box.label}${box.changed ? "*" : ""}`)]);

  const developer = await renderPracticePlayer({ data: scored, devMode: true, devBaseline: baseline });
  let tree = developer.tree;
  assert.ok(strip(tree), "the comparison strip is there from the start");
  assert.deepEqual(labels(group(tree, "框有變的小節")), ["2–3"], "measures 2 and 3 changed box, listed as one range");
  assert.match(textOf(group(tree, "框有變的小節")), /框有變 2/);
  assert.deepEqual(labels(group(tree, "內容有變的小節")), ["4"]);
  assert.equal(buttonNamed(tree, "改動後").props["aria-pressed"], true);

  buttonNamed(tree, "對照").props.onClick();
  tree = developer.rerender();
  assert.deepEqual(layersOf(developer, tree), [["before", ["1", "2–3*", "4"]], ["after", ["1", "2*", "3*", "4"]]],
    "choosing 對照 turns the boxes on and draws both sets, the changed ones marked");
  buttonNamed(tree, "改動前").props.onClick();
  tree = developer.rerender();
  assert.deepEqual(layersOf(developer, tree), [["before", ["1", "2–3*", "4"]]]);

  buttonNamed(group(tree, "內容有變的小節"), "4").props.onClick();
  tree = developer.rerender();
  assert.equal(findElement(tree, (node) => node.type === developer.pdfScoreType).props.currentMeasureId, "measure-3", "choosing a change goes to its measure");

  const without = await renderPracticePlayer({ data: scored, devMode: true, devBaseline: { state: "none" } });
  assert.match(textOf(strip(without.tree)), /沒有改動前的基準檔/);
  assert.equal(buttonNamed(without.tree, "對照"), null, "no baseline: nothing to choose");

  const normal = await renderPracticePlayer({ data: scored, devBaseline: baseline });
  assert.equal(strip(normal.tree), null, "a normal visit never compares");
});

test("player topbar lets managers switch practice status and surfaces save errors", async () => {
  const changes = [];
  const rendered = await renderPracticePlayer({
    data: soloScore,
    canManageLibrary: true,
    practiceStatus: "todo",
    onPracticeStatusChange: async (next) => {
      changes.push(next);
      if (next === "archived") throw new Error("無法更新練習狀態");
    },
  });

  const switcher = findElement(rendered.tree, (node) => node.props?.["aria-label"] === "練習狀態");
  assert.ok(switcher, "managers get topbar practice status switcher");
  const practicingButton = findElement(switcher, (node) => node.type === "button" && node.props.children === "練習中");
  practicingButton.props.onClick();
  await settled();
  assert.deepEqual(changes, ["practicing"]);

  const archivedButton = findElement(switcher, (node) => node.type === "button" && node.props.children === "不練了");
  archivedButton.props.onClick();
  await settled();
  const errored = rendered.rerender();
  assert.ok(
    findElement(errored, (node) => node.props?.className === "player-message error" && node.props.children === "無法更新練習狀態"),
    "surfaces failed status updates in the player",
  );
});

test("videoConfig title update does not stick YouTube loading and timeline/speed lock while loading", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a", "video-b"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "", segments: [] },
      "video-b": { videoId: "video-b", songId: "song", title: "Video B", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    youtubeLibrary,
    selectedVideoId: "video-a",
  });

  // While loading, timeline slider and speed buttons must be disabled.
  const loadingTimeline = findElement(rendered.tree, (node) => (
    node.type === "input" && node.props["aria-label"] === "YouTube 影片位置"
  ));
  assert.equal(loadingTimeline.props.disabled, true, "YouTube timeline is disabled while loading");
  const loadingRates = findElement(rendered.tree, (node) => (
    node.props?.className === "rate-options"
  ));
  assert.ok(
    findElements(loadingRates, (node) => node.type === "button").every((btn) => btn.props.disabled === true),
    "rate buttons are disabled while loading",
  );
  assert.equal(rendered.pendingTimeouts.size, 1, "arms 15s loading timeout while loading");

  const player = findElement(rendered.tree, (node) => node.type === rendered.youtubePlayerType);
  player.props.onReady({ duration: 120, rates: [0.5, 1, 1.5], videoId: "video-a", title: "" });
  const readyTree = rendered.rerender();
  assert.equal(rendered.pendingTimeouts.size, 0, "clears loading timeout once onReady fires");
  assert.equal(
    findElement(readyTree, (node) => node.type === "input" && node.props["aria-label"] === "YouTube 影片位置").props.disabled,
    false,
  );

  // Updating videoConfig.title via library sync must NOT reset youtubeLoading back to true.
  const syncedLibrary = {
    ...youtubeLibrary,
    videos: {
      ...youtubeLibrary.videos,
      "video-a": { videoId: "video-a", songId: "song", title: "Synced Title A", segments: [] },
    },
  };
  const syncedTree = rendered.rerender({
    data: soloScore,
    youtubeLibrary: syncedLibrary,
    selectedVideoId: "video-a",
  });
  assert.ok(
    findElement(syncedTree, (node) => node.type === "button" && node.props["aria-label"] === "播放 YouTube"),
    "updating videoConfig.title must keep player ready without sticking loading",
  );
  assert.equal(
    findElement(syncedTree, (node) => node.props?.className === "frame-loading"),
    null,
    "loading overlay must stay hidden after title sync",
  );
  assert.ok(
    findElement(syncedTree, (node) => node.type === "strong" && node.props.children === "Synced Title A"),
    "falls back to updated videoConfig.title when liveVideoTitle is empty",
  );

  // Switching to another video clears previous error and sets loading until onState(5) or timeout.
  const switchedTree = rendered.rerender({
    data: soloScore,
    youtubeLibrary: syncedLibrary,
    selectedVideoId: "video-b",
  });
  assert.ok(findElement(switchedTree, (node) => node.props?.className === "frame-loading"));
  const switchedPlayer = findElement(switchedTree, (node) => node.type === rendered.youtubePlayerType);
  switchedPlayer.props.onState(5);
  const cuedTree = rendered.rerender({
    data: soloScore,
    youtubeLibrary: syncedLibrary,
    selectedVideoId: "video-b",
  });
  assert.equal(
    findElement(cuedTree, (node) => node.props?.className === "frame-loading"),
    null,
    "defensive cued state (5) clears youtubeLoading",
  );
});

test("accordion collapse resets loading/playing, timeout surfaces friendly error, and hidden loader errors stay isolated", async () => {
  const youtubeLibrary = {
    playlist: { playlistId: "pl-1", url: "https://www.youtube.com/playlist?list=pl-1" },
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "Video A", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    canManageLibrary: true,
    youtubeLibrary,
    selectedVideoId: "video-a",
  });

  // Hidden playlist discovery loader should not pass onError that mutates visible youtubeError.
  const loader = findElement(rendered.tree, (node) => node.props?.className === "youtube-library-loader");
  const loaderPlayer = findElement(loader, (node) => node.type === rendered.youtubePlayerType);
  assert.equal(loaderPlayer.props.onError, undefined, "hidden discovery loader must isolate errors");

  // Collapsing accordion clears loading & timeout.
  const toggleBtn = findElement(rendered.tree, (node) => node.props?.className === "youtube-section-toggle");
  toggleBtn.props.onClick();
  const collapsedTree = rendered.rerender();
  assert.equal(toggleBtn.props["aria-expanded"], true);
  assert.equal(
    findElement(collapsedTree, (node) => node.props?.className === "youtube-section-toggle").props["aria-expanded"],
    false,
  );
  assert.equal(rendered.pendingTimeouts.size, 0, "collapsing accordion cancels loading timeout");

  // Re-expanding sets loading back to true and arms the 15s timeout.
  findElement(collapsedTree, (node) => node.props?.className === "youtube-section-toggle").props.onClick();
  const reopenedTree = rendered.rerender();
  assert.ok(findElement(reopenedTree, (node) => node.props?.className === "frame-loading"));
  assert.equal(rendered.pendingTimeouts.size, 1);

  // Triggering the 15s timeout clears loading and shows a friendly error.
  rendered.flushTimeouts();
  const timedOutTree = rendered.rerender();
  assert.equal(findElement(timedOutTree, (node) => node.props?.className === "frame-loading"), null);
  const errorBanner = findElement(timedOutTree, (node) => node.props?.className === "player-message error");
  assert.ok(errorBanner && String(errorBanner.props.children).includes("逾時"), "shows timeout error message");
});

test("pairingQuery stale selection guard prevents silently binding a filtered-out video", async () => {
  const actions = [];
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["v-alpha", "v-beta"],
    videos: {
      "v-alpha": { videoId: "v-alpha", songId: null, title: "Alpha Recording", segments: [] },
      "v-beta": { videoId: "v-beta", songId: null, title: "" , segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    canManageLibrary: true,
    youtubeLibrary,
    onYouTubeAction: async (action, payload) => {
      actions.push({ action, payload });
      return youtubeLibrary;
    },
  });

  const pairingSelect = findElement(rendered.tree, (node) => (
    node.type === "select" && node.props["aria-label"] === "選擇要配對的 YouTube 影片"
  ));
  pairingSelect.props.onChange({ target: { value: "v-alpha" } });
  const selectedTree = rendered.rerender();
  const pairBtn = findElement(selectedTree, (node) => node.type === "button" && node.props.children === "配對到這份樂譜");
  assert.equal(pairBtn.props.disabled, false);

  // Typing a filter that hides v-alpha must clear effective selection and disable submit.
  const pairingSearch = findElement(selectedTree, (node) => (
    node.type === "input" && node.props["aria-label"] === "搜尋要配對的 YouTube 影片"
  ));
  pairingSearch.props.onChange({ target: { value: "v-beta" } });
  const filteredTree = rendered.rerender();
  const filteredSelect = findElement(filteredTree, (node) => (
    node.type === "select" && node.props["aria-label"] === "選擇要配對的 YouTube 影片"
  ));
  assert.equal(filteredSelect.props.value, "", "stale selection must reset when hidden by pairingQuery");
  const disabledPairBtn = findElement(filteredTree, (node) => node.type === "button" && node.props.children === "配對到這份樂譜");
  assert.equal(disabledPairBtn.props.disabled, true, "submit button must be disabled when selected video is filtered out");

  // Attempting form submit does not fire bind.
  const pairingForm = findElement(filteredTree, (node) => node.type === "form" && node.props.className === "youtube-source-form");
  pairingForm.props.onSubmit({ preventDefault() {} });
  await settled();
  assert.equal(actions.length, 0, "must not bind a stale hidden video");

  // Selecting v-beta (whose title is "") binds and uses videoId as notice/payload fallback.
  filteredSelect.props.onChange({ target: { value: "v-beta" } });
  const betaTree = rendered.rerender();
  findElement(betaTree, (node) => node.type === "form" && node.props.className === "youtube-source-form")
    .props.onSubmit({ preventDefault() {} });
  await settled();
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{
    action: "bind",
    payload: { videoId: "v-beta", songId: "song", title: "v-beta" },
  }]);
});

test("a video paired with another instrument's song can be paired here too, one paired with this instrument's cannot", async () => {
  const actions = [];
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["v-cello", "v-clarinet", "v-both"],
    videos: {
      "v-cello": { videoId: "v-cello", songId: "cello-song", title: "Held by a cello song", segments: [] },
      "v-clarinet": { videoId: "v-clarinet", songId: "clarinet-song", title: "Held by a clarinet song", segments: [] },
      "v-both": { videoId: "v-both", songId: "cello-song", otherSongIds: ["song"], title: "Already here", segments: [] },
    },
  };
  const props = {
    data: soloScore,
    canManageLibrary: true,
    youtubeLibrary,
    otherInstrumentSongIds: new Set(["cello-song"]),
    onYouTubeAction: async (action, payload) => { actions.push({ action, payload }); return youtubeLibrary; },
  };
  const rendered = await renderPracticePlayer(props);
  const byLabel = (tree, label) => findElement(tree, (node) => node.type === "select" && node.props["aria-label"] === label);
  // "v-both" is this song's although the cello song is its first one, so the section shows it as paired.
  assert.ok(findElement(rendered.tree, (node) => node.props?.children === "已配對 1 支"));
  findElement(rendered.tree, (node) => node.props?.className === "quiet-button youtube-pair-toggle").props.onClick();
  const tree = rendered.rerender();
  const options = findElements(byLabel(tree, "選擇要配對的 YouTube 影片"), (node) => node.type === "option");
  assert.deepEqual(options.map((node) => node.props.value), ["", "v-cello"]);

  byLabel(tree, "選擇要配對的 YouTube 影片").props.onChange({ target: { value: "v-cello" } });
  findElement(rendered.rerender(), (node) => node.type === "form" && node.props.className === "youtube-source-form")
    .props.onSubmit({ preventDefault() {} });
  await settled();
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{
    action: "bind",
    payload: { videoId: "v-cello", songId: "song", title: "Held by a cello song" },
  }]);
});

test("youtubeQuery empty-match feedback renders even when activeVideoId is set", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "Alpha", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    youtubeLibrary,
    selectedVideoId: "video-a",
  });
  const search = findElement(rendered.tree, (node) => (
    node.type === "input" && node.props["aria-label"] === "搜尋 YouTube 影片"
  ));
  search.props.onChange({ target: { value: "nonexistent" } });
  const emptyMatchTree = rendered.rerender();
  const feedback = findElement(emptyMatchTree, (node) => (
    node.type === "p" && node.props.role === "status" && String(node.props.children).includes("找不到符合")
  ));
  assert.ok(feedback, "shows empty-match feedback even with activeVideoId selected");
});

test("manager can unbind active YouTube video and clears selection with notice", async () => {
  const actions = [];
  const selections = [];
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "Alpha", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: soloScore,
    canManageLibrary: true,
    youtubeLibrary,
    selectedVideoId: "video-a",
    onSelectVideo: (videoId) => selections.push(videoId),
    onYouTubeAction: async (action, payload) => {
      actions.push({ action, payload });
      return {
        ...youtubeLibrary,
        videos: {
          "video-a": { videoId: "video-a", songId: null, title: "Alpha", segments: [] },
        },
      };
    },
  });

  const unbindBtn = findElement(rendered.tree, (node) => (
    node.type === "button" && node.props.children === "解除配對"
  ));
  assert.ok(unbindBtn, "shows 解除配對 button when managing and activeVideoId is set");
  unbindBtn.props.onClick();
  await settled();
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{
    action: "unbind",
    payload: { videoId: "video-a", songId: "song" },
  }]);
  assert.deepEqual(selections, [null], "resets selected video to null on unbind");

  const updatedTree = rendered.rerender({
    data: soloScore,
    canManageLibrary: true,
    youtubeLibrary: {
      ...youtubeLibrary,
      videos: {
        "video-a": { videoId: "video-a", songId: null, title: "Alpha", segments: [] },
      },
    },
    selectedVideoId: null,
    onSelectVideo: (videoId) => selections.push(videoId),
  });
  const notice = findElement(updatedTree, (node) => (
    node.props?.className === "player-message" && String(node.props.children).includes("已解除")
  ));
  assert.ok(notice, "keeps unbind confirmation notice visible after selectedVideoId resets to null");
});

test("adding a YouTube link says whether the video or the list was added, and the notice leaves by itself", async () => {
  const listed = (playlistId) => ({
    playlist: { playlistId, url: `https://www.youtube.com/playlist?list=${playlistId}` },
    playlistVideoIds: ["v-listed"],
    standaloneVideoIds: [],
    videos: { "v-listed": { videoId: "v-listed", songId: null, title: "Listed", segments: [] } },
  });
  // [the link, the list the server has afterwards, what it added]: parse_youtube_url and configure_youtube_url in backend/server.py.
  for (const [url, playlistId, added] of [
    ["https://youtu.be/abcdefghijk", "PLsynthetic01", "影片"],
    ["https://www.youtube.com/watch?v=abcdefghijk&list=RDabcdefghijk", "PLsynthetic01", "影片"],
    ["https://music.youtube.com/watch?v=abcdefghijk&list=RDAMPLPLsynthetic01", "PLsynthetic01", "影片"],
    ["https://www.youtube.com/playlist?list=PLsynthetic01", "PLsynthetic01", "播放清單"],
    ["https://www.youtube.com/watch?v=abcdefghijk&list=PLsynthetic02&index=3", "PLsynthetic02", "播放清單"],
  ]) {
    const rendered = await renderPracticePlayer({
      data: soloScore,
      canManageLibrary: true,
      youtubeLibrary: listed("PLsynthetic01"),
      onYouTubeAction: async () => listed(playlistId),
    });
    findElement(rendered.tree, (node) => node.type === "input" && node.props.name === "youtubeSourceUrl")
      .props.onChange({ target: { value: url } });
    findElements(rendered.rerender(), (node) => node.type === "form" && node.props.className === "youtube-source-form").at(-1)
      .props.onSubmit({ preventDefault() {} });
    await settled();
    const notice = () => findElement(rendered.rerender(), (node) => node.props?.className === "player-message" && node.props.role === "status");
    assert.match(String(notice()?.props.children), new RegExp(`^YouTube ${added}已加入`), url);
    rendered.flushTimeouts();
    assert.equal(notice(), null, "gone after its few seconds");
  }
});

test("a11y: toggle buttons expose aria-pressed and every input/select has deterministic id and name", async () => {
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["video-a", "video-b"],
    videos: {
      "video-a": { videoId: "video-a", songId: "song", title: "Alpha", segments: [] },
      "video-b": { videoId: "video-b", songId: null, title: "Beta", segments: [] },
    },
  };
  const rendered = await renderPracticePlayer({
    data: {
      ...soloScore,
      song: { ...soloScore.song, pageUrls: ["/p1.png", "/p2.png"], hasBackground: true },
    },
    canManageLibrary: true,
    youtubeLibrary,
    selectedVideoId: "video-a",
  });
  findElement(rendered.tree, (node) => node.type === "button" && node.props.children === "＋ 配對其他 YouTube 影片").props.onClick();
  const tree = rendered.rerender();

  const pageBtn = findElement(tree, (node) => node.type === "button" && node.props.children === "整頁");
  const contBtn = findElement(tree, (node) => node.type === "button" && node.props.children === "連續");
  assert.equal(pageBtn.props["aria-pressed"], true);
  assert.equal(contBtn.props["aria-pressed"], false);

  const loopA = findElement(tree, (node) => node.type === "button" && Array.isArray(node.props.children) && node.props.children[0]?.props?.children === "A");
  const loopB = findElement(tree, (node) => node.type === "button" && Array.isArray(node.props.children) && node.props.children[0]?.props?.children === "B");
  assert.equal(loopA.props["aria-pressed"], false);
  assert.equal(loopB.props["aria-pressed"], false);

  const rateBtn = findElement(tree, (node) => node.props?.className === "rate-options").props.children[0];
  assert.equal(rateBtn.props["aria-pressed"], true);

  const inputs = findElements(tree, (node) => node.type === "input" || node.type === "select");
  assert.equal(inputs.length, 9, "expected score/mixer/youtube/pairing inputs and selects to be present");
  const ids = new Set();
  for (const el of inputs) {
    assert.ok(el.props.id && typeof el.props.id === "string", `missing id on ${el.type} (${el.props["aria-label"] ?? ""})`);
    assert.ok(el.props.name && typeof el.props.name === "string", `missing name on ${el.type} (${el.props["aria-label"] ?? ""})`);
    assert.ok(!ids.has(el.props.id), `duplicate id ${el.props.id}`);
    ids.add(el.props.id);
  }

  // Also check the YouTube source URL input when no videos are paired yet.
  const sourceRendered = await renderPracticePlayer({ data: soloScore, canManageLibrary: true });
  findElement(sourceRendered.tree, (node) => node.props?.className === "youtube-section-toggle").props.onClick();
  const sourceTree = sourceRendered.rerender();
  const sourceInput = findElement(sourceTree, (node) => node.type === "input" && node.props.type === "url");
  assert.ok(sourceInput?.props?.id && sourceInput?.props?.name, "source URL input must have id and name");
});

/** A player of eight four-beat measures on a device that may write; `answers` are the server's: kept or not. */
async function renderForReports({ answers = [], ...props } = {}) {
  const reports = [];
  const rendered = await renderPracticePlayer({
    data: {
      song: { songId: "song", title: "合成曲", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 32, pdfUrl: "/score.pdf" },
      timeline: Array.from({ length: 8 }, (_, index) => ({
        occurrenceId: `play-${index}`, printedMeasureId: `measure-${index}`, printedNumber: index + 1, startBeat: index * 4, endBeat: index * 4 + 4, pass: 1,
      })),
      measureRects: [], partEvents: [], backgroundEvents: [], metronomeEvents: [],
    },
    canManageLibrary: true,
    onReport: async (report) => { reports.push(JSON.parse(JSON.stringify(report))); return answers.shift() ?? true; },
    ...props,
  });
  const button = () => findElement(rendered.rerender(), (node) => String(node.props?.className).includes("report-button"));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const focus = { given: 0 };
  return {
    ...rendered,
    reports,
    button,
    says: () => button().props.children,
    focus,
    /** With the mouse or a finger; a press of the space bar or Enter has detail 0. */
    press: async (detail = 1) => { button().props.onClick({ detail, currentTarget: { blur: () => { focus.given += 1; } } }); await settle(); },
    line: () => findElement(rendered.rerender(), (node) => String(node.props?.className).startsWith("audio-status")).props.children[1],
    togglePlay: async () => {
      findElement(rendered.rerender(), (node) => String(node.props?.className).startsWith("play-button")).props.onClick();
      await settle();
    },
    moveTo: (beat) => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置").props.onChange({ target: { value: String(beat) } }),
  };
}

test("這小節怪怪的 while stopped: one press keeps the measure the playhead was put on, and the card says so for a moment", async () => {
  const player = await renderForReports();
  const usual = player.line();
  player.moveTo(17);
  await player.press();
  assert.deepEqual(player.reports, [{
    measures: [5], measureIds: ["measure-4"], pass: 1, playing: false, led: "score", bpm: 80, partVolume: 1, backgroundVolume: .7,
  }]);
  assert.deepEqual([player.says(), player.line()], ["✓ 記下了", "記下了：第 5 小節"]);
  player.flushTimeouts();
  assert.deepEqual([player.says(), player.line()], ["這小節怪怪的", usual]);
});

test("這小節怪怪的 while it plays names what has just sounded; after stopping too, until the playhead is moved", async () => {
  const player = await renderForReports();
  await player.togglePlay();
  for (const [beat, seconds] of [[0, 0], [3.9, 3], [4, 0], [7.9, 3], [8, 0], [9, 1]]) player.playOn(beat, seconds);
  await player.press();
  assert.equal(player.line(), "記下了：第 1–3 小節");
  assert.deepEqual([player.reports[0].measures, player.reports[0].playing], [[1, 2, 3], true]);

  for (const [beat, seconds] of [[11.9, 2], [12, 0], [14, 2.5]]) player.playOn(beat, seconds);
  await player.togglePlay();
  await player.press();
  assert.deepEqual([player.reports[1].measures, player.reports[1].playing], [[2, 3, 4], false], "measure 1 sounded more than eight seconds before");

  player.moveTo(24);
  await player.press();
  assert.deepEqual(player.reports[2].measures, [7]);
});

test("這小節怪怪的 after a long pause and a little more playing still names what sounded before the pause", async () => {
  const player = await renderForReports();
  await player.togglePlay();
  for (const [beat, seconds] of [[0, 0], [3.9, 3], [4, 0], [7.9, 3]]) player.playOn(beat, seconds);
  await player.togglePlay();
  player.wait(60);
  await player.togglePlay();
  for (const [beat, seconds] of [[8, 0], [9, 1]]) player.playOn(beat, seconds);
  await player.press();
  assert.deepEqual(player.reports[0].measures, [1, 2, 3]);
});

test("這小節怪怪的 at the end of the score, with the playhead back at the start, names the last measures", async () => {
  const player = await renderForReports();
  player.moveTo(24);
  await player.togglePlay();
  for (const [beat, seconds] of [[24, 0], [27.9, 3], [28, 0], [31.9, 3], [32, .1]]) player.playOn(beat, seconds);
  assert.equal(findElement(player.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置").props.value, 0);
  await player.press();
  assert.deepEqual(player.reports[0].measures, [7, 8]);
});

test("這小節怪怪的 that is not kept says so until the next press, which sends the same measures again", async () => {
  const player = await renderForReports({ answers: [false, false, true] });
  player.moveTo(17);
  await player.press();
  for (const time of ["first", "second"]) {
    assert.deepEqual([player.says(), player.line()], ["沒記到，再按", "沒記到第 5 小節，請再按一次"], time);
    player.flushTimeouts();
    player.moveTo(28);
    assert.deepEqual([player.says(), player.line()], ["沒記到，再按", "沒記到第 5 小節，請再按一次"], `${time}, later and at another measure`);
    await player.press();
  }
  assert.deepEqual([player.says(), player.line()], ["✓ 記下了", "記下了：第 5 小節"]);
  assert.deepEqual(player.reports[1], player.reports[0]);
  assert.deepEqual(player.reports[2], player.reports[0]);

  await player.press();
  assert.deepEqual(player.reports[3].measures, [8], "kept, so the next press is about where the playhead is now");
});

test("這小節怪怪的 pressed again before the answer is still one report", async () => {
  let answer;
  const player = await renderForReports({ answers: [new Promise((resolve) => { answer = resolve; })] });
  await player.press();
  await player.press();
  assert.deepEqual([player.reports.length, player.button().props["aria-busy"], player.says()], [1, true, "這小節怪怪的"]);
  answer(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([player.button().props["aria-busy"], player.says()], [false, "✓ 記下了"]);
});

test("這小節怪怪的 gives the space bar back to the player after a click, and stays focused after a key", async () => {
  const player = await renderForReports();
  await player.press(0);
  assert.equal(player.focus.given, 0);
  await player.press(1);
  assert.equal(player.focus.given, 1);
});

test("這小節怪怪的 while a video plays says so; the measures are the ones the score sounded last", async () => {
  const video = { videoId: "video", songId: "song", title: "合成影片", segments: [] };
  const player = await renderForReports({
    selectedVideoId: "video",
    youtubeLibrary: { playlist: null, playlistVideoIds: [], standaloneVideoIds: ["video"], videos: { video } },
  });
  await player.togglePlay();
  for (const [beat, seconds] of [[0, 0], [3.9, 3], [4, 0], [6, 1]]) player.playOn(beat, seconds);
  await player.togglePlay();
  const youtube = findElement(player.rerender(), (node) => node.type === player.youtubePlayerType);
  youtube.props.onState(1);
  await player.press();
  assert.deepEqual([player.reports[0].measures, player.reports[0].playing, player.reports[0].led], [[1, 2], true, "video"]);
});

test("這小節怪怪的 is not offered where the device may not write to the library", async () => {
  const player = await renderForReports({ canManageLibrary: false });
  assert.equal(player.button(), null);
});

test("automatic lead details are developer-only, including the ensemble fallback", async () => {
  for (const gain of [1, 1.38]) {
    const data = {
      ...soloScore,
      song: { ...soloScore.song, hasBackground: true },
      backgroundEvents: [{ startBeat: 0, durationBeats: 1, ensembleGain: gain, partName: "Flute" }],
    };
    for (const devMode of [false, true]) {
      const { tree } = await renderPracticePlayer({ data, devMode });
      const status = findElement(tree, (node) => node.props?.className === "auto-lead-status");
      if (devMode) assert.equal(findElement(status, (node) => node.type === "b").props.children, gain > 1 ? "Flute" : "此段為合奏");
      else assert.equal(status, null);
      assert.equal(data.backgroundEvents[0].ensembleGain, gain);
    }
  }
});

/** Two pages of four systems, a measure each, played twice through. */
async function renderTwoPages() {
  return renderForReports({ data: {
    song: { songId: "song", title: "合成曲", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 64, pdfUrl: "/score.pdf", pageUrls: ["/1.png", "/2.png"] },
    timeline: Array.from({ length: 16 }, (_, index) => ({
      occurrenceId: `play-${index}`, printedMeasureId: `measure-${index % 8}`, printedNumber: index % 8 + 1, startBeat: index * 4, endBeat: index * 4 + 4, pass: index < 8 ? 1 : 2,
    })),
    measureRects: Array.from({ length: 8 }, (_, index) => ({
      printedMeasureId: `measure-${index}`, printedNumber: index + 1, pageIndex: Math.floor(index / 4), rect: { x: .1, y: .1 + index % 4 * .2, width: .8, height: .1 },
    })),
    partEvents: [], backgroundEvents: [], metronomeEvents: [],
  } });
}

test("the half-page look-ahead is read ahead of time, shown only while playing, and follows an A-B loop set on the way", async () => {
  const player = await renderTwoPages();
  const score = () => findElement(player.rerender(), (node) => node.type === player.pdfScoreType).props;
  const loopButton = (label) => findElement(player.rerender(), (node) => node.type === "button" && findElement(node, (part) => part.type === "b" && part.props.children === label));
  assert.equal(score().halfPageTurn, null);
  assert.equal(score().nextHalfPageTurn.pageIndex, 1, "known from the top of the page on");
  player.moveTo(8);
  assert.equal(score().halfPageTurn, null, "not while stopped");
  await player.togglePlay();
  assert.equal(score().halfPageTurn.pageIndex, 1);
  loopButton("A").props.onClick();
  loopButton("B").props.onClick();
  assert.equal(score().halfPageTurn, null, "a loop of this measure never leaves the page");
  assert.equal(score().nextHalfPageTurn, null);
});

test("a tap on the page shown early goes to its next time through, one on the page being played stays in this pass", async () => {
  const player = await renderTwoPages();
  const score = () => findElement(player.rerender(), (node) => node.type === player.pdfScoreType).props;
  const beat = () => Number(findElement(player.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置").props.value);
  player.moveTo(28);
  score().onMeasureClick("measure-0", true);
  assert.equal(beat(), 32);
  player.moveTo(28);
  score().onMeasureClick("measure-0", false);
  assert.equal(beat(), 0);
});

test("LocalTransportCard status line distinguishes loading, idle, playing, and paused", async () => {
  const loading = await renderPracticePlayer({ data: soloScore }, { deferPrepare: true });
  findElement(loading.tree, (node) => node.type === loading.pdfScoreType)?.props?.onInitialPageReady?.();
  loading.rerender();
  const statusOf = (tree) => findElement(tree, (node) => String(node.props?.className).startsWith("audio-status"));
  assert.equal(statusOf(loading.rerender()).props.className.trim(), "audio-status is-loading");
  assert.equal(statusOf(loading.rerender()).props.children[1], "正在載入樂器聲音，請稍候…");
  loading.releasePrepare();
  await settled();
  assert.equal(statusOf(loading.rerender()).props.className.trim(), "audio-status");
  assert.equal(statusOf(loading.rerender()).props.children[1], "聲音已準備好，按 ▶ 開始");

  const player = await renderForReports();
  await player.togglePlay();
  assert.equal(statusOf(player.rerender()).props.className.trim(), "audio-status is-ready");
  assert.equal(statusOf(player.rerender()).props.children[1], "樂譜播放中");

  await player.togglePlay();
  assert.equal(statusOf(player.rerender()).props.className.trim(), "audio-status");
  assert.equal(statusOf(player.rerender()).props.children[1], "已暫停");
});

test("pickup measure (printedNumber 0) renders as 弱起小節 in transport, bar, loop buttons, and aria-labels", async () => {
  const pickupScore = {
    song: { songId: "pickup", title: "弱起合成曲", subtitle: "Clarinet 3", instrument: "clarinet3", bpm: 80, totalBeats: 12, pdfUrl: "/score.pdf", pageUrls: ["/1.png"] },
    timeline: [
      { occurrenceId: "play-0", printedMeasureId: "measure-0", printedNumber: 0, startBeat: 0, endBeat: 4, pass: 1 },
      { occurrenceId: "play-1", printedMeasureId: "measure-1", printedNumber: 1, startBeat: 4, endBeat: 8, pass: 1 },
      { occurrenceId: "play-2", printedMeasureId: "measure-2", printedNumber: 2, startBeat: 8, endBeat: 12, pass: 1 },
    ],
    measureRects: [
      { printedMeasureId: "measure-0", printedNumber: 0, pageIndex: 0, rect: { x: .1, y: .1, width: .2, height: .1 } },
      { printedMeasureId: "measure-1", printedNumber: 1, pageIndex: 0, rect: { x: .3, y: .1, width: .2, height: .1 } },
      { printedMeasureId: "measure-2", printedNumber: 2, pageIndex: 0, rect: { x: .5, y: .1, width: .2, height: .1 } },
    ],
    partEvents: [], backgroundEvents: [], metronomeEvents: [],
  };
  const textOf = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (typeof node === "object") return textOf(node.props?.children);
    return String(node);
  };
  const player = await renderForReports({ data: pickupScore });
  const nowStrong = () => findElement(player.rerender(), (node) => node.type === "strong" && textOf(node).includes("小節"));
  const barMeasure = () => findElement(player.rerender(), (node) => node.props?.className === "bar-measure");
  const loopButton = (label) => findElement(player.rerender(), (node) => node.type === "button" && findElement(node, (part) => part.type === "b" && part.props.children === label));
  const barLoopA = () => findElement(player.rerender(), (node) => node.type === "button" && String(node.props?.["aria-label"] ?? "").startsWith("A "));

  assert.equal(textOf(nowStrong()), "弱起小節");
  assert.equal(textOf(barMeasure()), "弱起小節");

  loopButton("A").props.onClick();
  assert.equal(textOf(loopButton("A")), "A弱起小節");
  assert.equal(barLoopA().props["aria-label"], "A 起點弱起小節");
  assert.equal(textOf(barLoopA()), "A弱起");

  player.moveTo(4);
  assert.equal(textOf(nowStrong()), "第 1 小節");
  assert.equal(textOf(barMeasure()), "第 1 小節");
});
