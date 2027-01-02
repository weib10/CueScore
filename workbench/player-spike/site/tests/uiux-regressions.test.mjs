import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findByText, findElement, findElements, jsxRuntime } from "./hookRuntime.mjs";
import { compileMeasureBoxes, compilePageTurn, compileScoreZoom, linkPlayerParts, readPlayerSources } from "./playerParts.mjs";
import { linkLibraryParts, readLibrarySources } from "./libraryParts.mjs";

const playerSourceUrl = new URL("../app/PracticePlayer.tsx", import.meta.url);
const pdfScoreSourceUrl = new URL("../app/PdfScore.tsx", import.meta.url);
const recognizedScoreSourceUrl = new URL("../app/RecognizedScore.tsx", import.meta.url);
const totalScoreSourceUrl = new URL("../app/TotalScoreReview.tsx", import.meta.url);
const practiceStatusSourceUrl = new URL("../app/practiceStatus.ts", import.meta.url);
const releaseFilesUrl = new URL("../../../../release-files.json", import.meta.url);
const librarySourceUrl = new URL("../../portable-src/LibraryApp.tsx", import.meta.url);
const apiClientSourceUrl = new URL("../app/apiClient.ts", import.meta.url);
const indexHtmlUrl = new URL("../../portable-src/index.html", import.meta.url);

/**
 * The shipped app.css: the stylesheet slices joined in the order release-files.json
 * lists them (the cascade order), exactly as build-windows.py writes it.
 */
async function readAppCss() {
  const releaseFiles = JSON.parse(await readFile(releaseFilesUrl, "utf8"));
  const parts = releaseFiles.release.concatenatedSiteFiles["app.css"];
  const root = new URL("../../../../", import.meta.url);
  return (await Promise.all(parts.map((part) => readFile(new URL(part, root), "utf8")))).join("");
}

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
    importModuleDynamically: link?.dynamic,
  });
  await mod.link(link?.static ?? (() => { throw new Error(`Unexpected import in ${fileName}`); }));
  await mod.evaluate();
  return mod;
}

const twoBarScore = {
  song: {
    songId: "two-bar",
    title: "Two Bar Test",
    subtitle: "Clarinet 3",
    instrument: "clarinet3",
    bpm: 80,
    totalBeats: 8,
    pdfUrl: "/score.pdf",
    totalPdfUrl: "/total.pdf",
    hasBackground: true,
  },
  timeline: [
    { occurrenceId: "occ-1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 },
    { occurrenceId: "occ-2", printedMeasureId: "m2", printedNumber: 2, startBeat: 4, endBeat: 8, pass: 1 },
  ],
  measureRects: [
    { printedMeasureId: "m1", printedNumber: 1, pageIndex: 0, rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.1 } },
    { printedMeasureId: "m2", printedNumber: 2, pageIndex: 0, rect: { x: 0.5, y: 0.1, width: 0.4, height: 0.1 } },
  ],
  partEvents: [],
  backgroundEvents: [],
  metronomeEvents: [],
};

async function mountPracticePlayer(props, { stored = {} } = {}) {
  const listeners = new Map();
  const frames = [];
  const storedValues = new Map(Object.entries(stored));
  const fakeWindow = {
    location: { origin: "http://192.168.0.10:3000" },
    addEventListener: (type, handler) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener: (type, handler) => {
      listeners.get(type)?.delete(handler);
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => undefined,
  };
  const context = vm.createContext({
    cancelAnimationFrame: () => undefined,
    console,
    window: fakeWindow,
    localStorage: {
      getItem: (key) => storedValues.get(key) ?? null,
      setItem: (key, value) => storedValues.set(key, value),
    },
    performance: { now: () => 0 },
    requestAnimationFrame: (callback) => frames.push(callback),
    setTimeout,
    clearTimeout,
  });
  fakeWindow.localStorage = context.localStorage;

  const audioEngines = [];
  let sharedAudioEngine = null;
  class FakePracticeAudioEngine {
    constructor() {
      this.stopCalls = 0;
      this.playCalls = 0;
      this.playHistory = [];
      this.volumesHistory = [];
      this.beat = 0;
      this.prepared = true;
      audioEngines.push(this);
    }
    isPrepared() { return this.prepared; }
    setClarinetVoice() {}
    cancelUnusedPreloads() {}
    async preload() { this.prepared = true; }
    async prepare() { this.prepared = true; }
    setVolumes(part, background, metronome) {
      this.volumesHistory.push({ part, background, metronome });
    }
    async play(options) {
      this.playCalls += 1;
      this.playHistory.push(options);
      this.beat = options.startBeat;
    }
    currentBeat() { return this.beat; }
    stop() { this.stopCalls += 1; }
    dispose() { this.stop(); }
  }

  const { hooks, render, stateChanges } = createHookRuntime();
  const practiceStatusModule = await compileTsModule(practiceStatusSourceUrl, "practiceStatus.ts", context);
  const totalScoreType = function FakeTotalScoreReview() {};
  const fakeReact = {
    ...hooks,
    useId: () => "test-id",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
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
    ["./IndependentMetronome", syntheticModule(context, { IndependentMetronome: function FakeIndependentMetronome() {} })],
    ["./metronome", await compileTsModule(new URL("../app/metronome.ts", import.meta.url), "metronome.ts", context)],
    ["./PdfScore", syntheticModule(context, { PdfScore: function FakePdfScore() {} })],
    ["./pageTurn", await compilePageTurn(context)],
    ["./RecognizedScore", syntheticModule(context, { RecognizedScore: function FakeRecognizedScore() {} })],
    ["./practiceStatus", practiceStatusModule],
    ["./TotalScoreReview", syntheticModule(context, { TotalScoreReview: totalScoreType })],
    ["./testSong", syntheticModule(context, {
      backgroundEvents: [],
      partEvents: [],
      measureRects: [],
      metronomeEvents: [],
      testSong: {},
      timeline: [],
    })],
    ["./useScreenAwake", syntheticModule(context, { useScreenAwake: () => ({ state: "off", showTip: false, arm() {}, dismissTip() {} }) })],
    ["./YouTubePlayer", syntheticModule(context, { YouTubePlayer: function FakeYouTubePlayer() {} })],
  ]);

  await linkPlayerParts(context, modules, inlineParts);
  const playerModule = await compileTsModule(playerSourceUrl, "PracticePlayer.tsx", context, {
    static: (specifier) => {
      const dep = modules.get(specifier);
      if (!dep) throw new Error(`Unexpected import: ${specifier}`);
      return dep;
    },
  });

  let currentProps = props;
  const rerender = (nextProps = currentProps) => {
    currentProps = nextProps;
    return render(playerModule.namespace.PracticePlayer, currentProps);
  };
  return {
    audioEngines,
    storedValues,
    totalScoreType,
    tree: rerender(),
    rerender,
    stateChanges,
    drawFrame: () => { for (const frame of frames.splice(0)) frame(); },
    dispatchKey: (event) => {
      for (const handler of listeners.get("keydown") ?? []) handler(event);
    },
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const settledAfterPaint = async () => { for (let turn = 0; turn < 4; turn += 1) await settled(); };

function collectTextOrder(node, out = []) {
  if (!node) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectTextOrder(child, out);
    return out;
  }
  if (typeof node === "object" && node.props) {
    collectTextOrder(node.props.children, out);
  }
  return out;
}

test("1. control panel DOM order puts transport first and app.css has no stale order rules", async () => {
  const css = await readAppCss();
  for (const selector of [
    ".youtube-card", ".now-card", ".player-message",
    ".youtube-speed-card", ".youtube-source-card", ".youtube-pairing-card",
    ".segment-setup-card", ".guide-card",
  ]) {
    const escaped = selector.replace(".", "\\.");
    const match = css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`, "g")) ?? [];
    for (const block of match) {
      assert.doesNotMatch(block, /\border\s*:/, `${selector} must not use CSS order`);
    }
  }
  assert.match(css, /\.practice-app\s*\{[^}]*100dvh/);
  // Only a narrow desktop window lets the player grow and scroll as one page; the iPad and phone
  // layouts keep the fixed-height shell (score viewport plus bar) at every width.
  assert.match(css, /@media \(max-width: 900px\)\s*\{\s*\.practice-app:where\(\[data-layout="desktop"\]\)\s*\{[^}]*height:\s*auto/);
  assert.doesNotMatch(css, /\[data-layout="(?:tablet|mobile)"\][^{]*\.practice-app\s*\{[^}]*height:\s*auto/);

  const { tree } = await mountPracticePlayer({ data: twoBarScore });
  const controlPanel = findElement(tree, (node) => node.type === "aside" && node.props?.className === "control-panel");
  assert.ok(controlPanel);
  const childrenOf = (node) => (Array.isArray(node.props.children) ? node.props.children : [node.props.children])
    .flat(Infinity)
    .filter((child) => child && typeof child === "object");
  // The controls sit in one wrapper (display: contents; inert when the desktop column is collapsed).
  const body = findElement(controlPanel, (node) => node.props?.className === "control-panel-body");
  assert.ok(body, "the controls share one wrapper the collapsed column can make inert");
  const children = childrenOf(body);

  // The touch drawer's tab head comes first (the desktop hides it); the first panel then opens with transport.
  assert.match(String(children[0]?.props?.className ?? ""), /\bdrawer-head\b/);
  assert.equal(children[1]?.props?.["data-panel"], "mix");
  assert.match(String(childrenOf(children[1])[0]?.props?.className ?? ""), /\blocal-transport-card\b/);
  const textOrder = collectTextOrder(controlPanel).join(" ");
  const posTransport = textOrder.indexOf("樂譜播放");
  const posSpeed = textOrder.indexOf("樂譜速度");
  const posMixer = textOrder.indexOf("樂譜混音");
  const posLoop = textOrder.indexOf("樂譜 A–B 循環");
  const posYoutube = textOrder.indexOf("YouTube 伴奏");
  assert.ok(posTransport >= 0 && posTransport < posSpeed, "transport must appear before speed");
  assert.ok(posSpeed < posMixer, "speed must appear before mixer");
  assert.ok(posMixer < posLoop, "mixer must appear before A-B loop");
  assert.ok(posLoop < posYoutube, "A-B loop must appear before YouTube section");
});

test("2. narrow-viewport media query does not globally hide .quiet-button", async () => {
  const css = await readAppCss();
  const mobileBlock = css.slice(css.indexOf("@media (max-width: 700px)"));
  assert.doesNotMatch(mobileBlock, /(?:^|\n)[ \t]*\.quiet-button\s*\{\s*display:\s*none\s*;?\s*\}/);
});

test("3. YouTube sidebar collapses, removes .media-bar, and adapts pairing UI", async () => {
  const noVideos = await mountPracticePlayer({ data: twoBarScore, canManageLibrary: true });
  assert.equal(findElement(noVideos.tree, (node) => node.props?.className === "media-bar"), null);
  const ytSection = findElement(noVideos.tree, (node) => (
    typeof node.props?.className === "string" && node.props.className.includes("youtube-section")
  ));
  assert.ok(ytSection, "should render unified .youtube-section");
  const toggleBtn = findElement(ytSection, (node) => node.type === "button" && "aria-expanded" in node.props);
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.props["aria-expanded"], false, "collapsed by default when no paired or unpaired videos");
  assert.equal(findElement(ytSection, (node) => node.props?.["aria-label"] === "選擇要配對的 YouTube 影片"), null);

  // When a video is paired AND unpaired videos exist, pairing form stays tucked behind toggle.
  const youtubeLibrary = {
    playlist: null,
    playlistVideoIds: [],
    standaloneVideoIds: ["v1", "v2"],
    videos: {
      v1: { videoId: "v1", songId: "two-bar", title: "Paired Video", segments: [] },
      v2: { videoId: "v2", songId: null, title: "Unpaired Video", segments: [] },
    },
  };
  const withPaired = await mountPracticePlayer({ data: twoBarScore, canManageLibrary: true, youtubeLibrary });
  const pairedSection = findElement(withPaired.tree, (node) => (
    typeof node.props?.className === "string" && node.props.className.includes("youtube-section")
  ));
  const pairedToggle = findElement(pairedSection, (node) => node.type === "button" && "aria-expanded" in node.props);
  assert.equal(pairedToggle.props["aria-expanded"], true, "open by default when paired video exists");
  assert.equal(
    findElement(pairedSection, (node) => node.props?.["aria-label"] === "選擇要配對的 YouTube 影片"),
    null,
    "pairing form should be hidden behind toggle once a video is paired",
  );
  const showPairBtn = findElement(pairedSection, (node) => (
    node.type === "button" && String(node.props.children).includes("配對其他 YouTube 影片")
  ));
  assert.ok(showPairBtn, "should offer toggle button to pair another video");
  showPairBtn.props.onClick();
  const expandedPairing = withPaired.rerender();
  assert.ok(
    findElement(expandedPairing, (node) => node.props?.["aria-label"] === "選擇要配對的 YouTube 影片"),
    "clicking pairing toggle reveals the pairing form",
  );
});

test("4. measure seeking (-1 / +1 / restart) jumps to exact startBeat", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置");

  // Seek to bar 2 (beat 4)
  const nextBtn = findElement(rendered.tree, (node) => node.type === "button" && node.props["aria-label"] === "下一小節");
  nextBtn.props.onClick();
  assert.equal(slider().props.value, 4, "+1 from bar 1 must seek to exact beat 4");

  // Step back to bar 1 (beat 0, not 3.99)
  const prevBtn = findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "上一小節");
  prevBtn.props.onClick();
  assert.equal(slider().props.value, 0, "-1 from bar 2 must seek to exact beat 0");

  // Move to beat 5 and click restart
  slider().props.onChange({ target: { value: "5" } });
  assert.equal(slider().props.value, 5);
  const restartBtn = findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "回到開頭");
  assert.ok(restartBtn, "should render 回到開頭 button");
  restartBtn.props.onClick();
  assert.equal(slider().props.value, 0, "回到開頭 must seek to beat 0");
});

test("4a. the measure buttons are disabled where there is nowhere to go, in the panel and the bar", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const disabled = (label) => findElements(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === label).map((node) => node.props.disabled);
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置");
  assert.deepEqual([disabled("上一小節"), disabled("下一小節")], [[true, true], [false, false]], "at the start");
  slider().props.onChange({ target: { value: "1" } });
  assert.deepEqual(disabled("上一小節"), [false, false], "inside the first measure it goes back to its start");
  slider().props.onChange({ target: { value: "5" } });
  assert.deepEqual([disabled("上一小節"), disabled("下一小節")], [[false, false], [true, true]], "in the last measure");
  const arrows = findElements(rendered.rerender(), (node) => node.props?.className === "measure-step");
  assert.equal(arrows.length, 2, "two measure-step arrow buttons in the side panel");
  for (const arrow of arrows) {
    assert.equal(collectTextOrder(arrow).join(""), "", "no −1/+1 text inside the arrow button");
    assert.ok(findElement(arrow, (node) => node.type === "svg" && node.props?.["aria-hidden"] === "true"), "draws a decorative SVG arrow");
  }
});

test("4b. the frames of one measure draw only what shows the playhead; the player waits for the next measure", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const text = (className) => collectTextOrder(findElement(rendered.rerender(), (node) => node.props?.className === className)).join("");
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置").props.value;
  const line = () => findElement(rendered.rerender(), (node) => node.type?.name === "FakePdfScore").props.playheadLine.props.style.left;
  const frame = (beat) => { rendered.audioEngines[0].beat = beat; rendered.drawFrame(); };

  const idle = rendered.stateChanges();
  findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜").props.onClick();
  await settledAfterPaint();
  const playing = rendered.stateChanges();
  assert.ok(playing > idle, "to start playing is a change of the player");

  for (const beat of [.5, 1.7, 3]) frame(beat);
  assert.equal(rendered.stateChanges(), playing, "a frame is not: older iPads cannot draw the whole player 60 times a second");
  assert.equal(slider(), 3);
  assert.equal(line(), "75%");
  assert.match(text("now-copy"), /第 1 小節/);
  assert.match(text("time-readout"), /^0:02/, "3 beats at 80 BPM are 2.25 s");

  frame(5);
  assert.equal(slider(), 5);
  assert.equal(line(), "25%");
  assert.match(text("now-copy"), /第 2 小節/);
});

test("the cursor groups simultaneous heads at local onsets and highlights the following rest", async () => {
  const head = { x: .2, y: .3, width: .06, height: .1, path: "M0 0L1 0L1 1Z" };
  const noteStops = [
    { beat: 0, x: .2, glyphs: [head, { ...head, y: .6 }] },
    { beat: 1.5, x: .45, glyphs: [{ ...head, x: .45, path: "M0 0L1 0L1 .5L0 .5Z" }] },
    { beat: 2, x: .6, glyphs: [{ ...head, x: .6 }] },
  ];
  const data = {
    ...twoBarScore,
    measureRects: [twoBarScore.measureRects[0], { ...twoBarScore.measureRects[1], noteStops }],
  };
  const rendered = await mountPracticePlayer({ data });
  const seek = (beat) => {
    findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置")
      .props.onChange({ target: { value: String(beat) } });
    const cursor = findElement(rendered.rerender(), (node) => node.type?.name === "FakePdfScore").props.playheadLine;
    const line = findElement(cursor, (node) => node.props?.className === "playhead-line");
    return [line.props.style.left, findElements(cursor, (node) => node.type === "path").length];
  };
  assert.deepEqual(seek(2), ["50%", 0], "old map still sweeps");
  assert.deepEqual(seek(4), ["20%", 2]);
  assert.deepEqual(seek(5.49), ["20%", 2], "holds until the rest");
  assert.deepEqual(seek(5.5), ["45%", 1]);
  assert.deepEqual(seek(6), ["60%", 1]);
  assert.deepEqual(seek(4), ["20%", 2], "jumping back selects both heads again");
});

test("5. multi-tempo clock calculation honors song.tempoMap", async () => {
  const multiTempo = {
    ...twoBarScore,
    song: {
      ...twoBarScore.song,
      bpm: 60,
      totalBeats: 8,
      tempoMap: [{ beat: 0, bpm: 60 }, { beat: 4, bpm: 120 }],
    },
  };
  const rendered = await mountPracticePlayer({ data: multiTempo });
  const readout = findElement(rendered.tree, (node) => node.props?.className === "time-readout");
  assert.ok(readout);
  const text = collectTextOrder(readout).join("");
  assert.match(text, /0:06/, "4 beats @ 60 BPM (4s) + 4 beats @ 120 BPM (2s) = 0:06");
});

test("6. A-B loop swaps reversed B and jumps into loop on playback start", async () => {
  const threeBarScore = {
    ...twoBarScore,
    song: { ...twoBarScore.song, totalBeats: 12 },
    timeline: [
      { occurrenceId: "occ-1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 },
      { occurrenceId: "occ-2", printedMeasureId: "m2", printedNumber: 2, startBeat: 4, endBeat: 8, pass: 1 },
      { occurrenceId: "occ-3", printedMeasureId: "m3", printedNumber: 3, startBeat: 8, endBeat: 12, pass: 1 },
    ],
  };
  const rendered = await mountPracticePlayer({ data: threeBarScore });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置");
  const loopButtons = () => findElements(
    findElement(rendered.rerender(), (node) => node.props?.className === "loop-actions"),
    (node) => node.type === "button",
  );

  // Seek to bar 3 (beat 8) and set A
  slider().props.onChange({ target: { value: "8" } });
  loopButtons()[0].props.onClick();
  // Seek to bar 1 (beat 0) and set B (earlier than A)
  slider().props.onChange({ target: { value: "0" } });
  loopButtons()[1].props.onClick();

  const updatedButtons = loopButtons();
  assert.ok(findByText(updatedButtons[0], "第 1 小節"), "swapped A should show bar 1");
  assert.ok(findByText(updatedButtons[1], "第 3 小節"), "swapped B should show bar 3");

  // Clear, set loop [8, 12], seek to beat 0, and press play
  findElement(rendered.rerender(), (node) => node.props?.className === "clear-loop").props.onClick();
  slider().props.onChange({ target: { value: "8" } });
  loopButtons()[0].props.onClick();
  loopButtons()[1].props.onClick();
  slider().props.onChange({ target: { value: "0" } });

  const playBtn = findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-label"] === "播放樂譜");
  playBtn.props.onClick();
  await settled();
  const [engine] = rendered.audioEngines;
  assert.equal(engine.playHistory[0].startBeat, 8, "playback starting outside loop jumps to loop start");
  const loops = () => engine.playHistory.map(({ loop }) => loop && [loop.startBeat, loop.endBeat]);
  assert.deepEqual(loops(), [[8, 12]], "the engine goes round by itself");

  // The engine is at the very end of a lap, then in the next one: the screen only shows it.
  for (const beat of [11.999, 8.01]) {
    engine.beat = beat;
    rendered.drawFrame();
    assert.equal(Number(slider().props.value), beat);
  }
  await settled();
  assert.equal(engine.playCalls, 1, "no restart, so no gap");

  engine.beat = 9.37;
  tempoPresetButtons(rendered.rerender())[1].props.onClick();
  await settled();
  assert.equal(engine.playHistory.at(-1).startBeat, 9.37, "a preset continues from the live playback position");
  assert.equal(engine.playHistory.at(-1).speed, .75);
  assert.deepEqual(loops().at(-1), [8, 12], "the loop survives a speed change");
  tempoPresetButtons(rendered.rerender())[1].props.onClick();
  await settled();
  assert.equal(engine.playCalls, 2, "choosing the current speed does not restart playback");

  // Moving A, setting B and clearing while it plays all reach the engine.
  loopButtons()[0].props.onClick();
  await settled();
  findElement(rendered.rerender(), (node) => node.props?.className === "clear-loop").props.onClick();
  await settled();
  assert.deepEqual(loops(), [[8, 12], [8, 12], [8, 12], null]);
  slider().props.onChange({ target: { value: "0" } });
  await settled();
  loopButtons()[1].props.onClick();
  await settled();
  assert.deepEqual(loops().at(-1), [0, 4]);
  // Going past the end of the loop while it plays starts it again from A.
  slider().props.onChange({ target: { value: "8" } });
  await settled();
  assert.equal(engine.playHistory.at(-1).startBeat, 0);
});

test("7. BPM reset button restores song.bpm and 1-tap mute toggles & restores volume", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const bpmSlider = findElement(rendered.tree, (node) => node.type === "input" && node.props["aria-label"] === "樂譜 BPM");
  bpmSlider.props.onChange({ target: { value: "95" } });
  let updated = rendered.rerender();
  assert.ok(findElement(updated, (node) => node.type === "output" && node.props.children === "95 BPM"));

  const resetBtn = findElement(updated, (node) => (
    node.type === "button" && String(node.props.children).includes("原速")
  ));
  assert.ok(resetBtn, "should render clickable 原速 button");
  resetBtn.props.onClick();
  updated = rendered.rerender();
  assert.ok(findElement(updated, (node) => node.type === "output" && node.props.children === "80 BPM"));

  // Set Clarinet 3 volume to 0.75, mute, then unmute
  const clarinetSlider = findElement(updated, (node) => (
    node.type === "input" && node.props.type === "range" && node.props["aria-label"] === "Clarinet 3 音量"
  ));
  assert.ok(clarinetSlider, "Clarinet 3 slider should have accessible label");
  clarinetSlider.props.onChange({ target: { value: "0.75" } });
  updated = rendered.rerender();

  const muteBtn = findElement(updated, (node) => (
    node.type === "button" && node.props["aria-label"] === "靜音 Clarinet 3"
  ));
  assert.ok(muteBtn, "should render 1-tap mute button for Clarinet 3");
  muteBtn.props.onClick();
  updated = rendered.rerender();
  const mutedSlider = findElement(updated, (node) => node.props?.["aria-label"] === "Clarinet 3 音量");
  assert.equal(mutedSlider.props.value, 0, "mute should set Clarinet 3 volume to 0");

  const unmuteBtn = findElement(updated, (node) => (
    node.type === "button" && node.props["aria-label"] === "取消靜音 Clarinet 3"
  ));
  assert.ok(unmuteBtn);
  unmuteBtn.props.onClick();
  updated = rendered.rerender();
  const restoredSlider = findElement(updated, (node) => node.props?.["aria-label"] === "Clarinet 3 音量");
  assert.equal(restoredSlider.props.value, 0.75, "unmute should restore previous non-zero volume");
});

const resetButton = (tree) => findElement(tree, (node) => node.type === "button" && node.props?.className === "reset-bpm-button");
const wording = (node) => [node?.props ? node.props.children : node].flat(9).map((child) => (child?.props ? wording(child) : child || "")).join("");

const tempoPresets = (tree) => findElement(tree, (node) => node.props?.["aria-label"] === "練習速度預設");
const tempoPresetButtons = (tree) => findElements(tempoPresets(tree), (node) => node.type === "button");

test("score speed presets on desktop use the opening tempo before rounding", async () => {
  const song = { ...twoBarScore.song, bpm: 94.5, scoreTempoAvailable: true };
  const rendered = await mountPracticePlayer({ data: { ...twoBarScore, song } });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜 BPM").props;
  const buttons = () => tempoPresetButtons(rendered.rerender());
  assert.deepEqual(buttons().map(wording), ["50%47 BPM", "75%71 BPM", "90%85 BPM", "100%95 BPM"]);

  slider().onChange({ target: { value: "132" } });
  for (const [index, bpm] of [47, 71, 85, 95].entries()) {
    buttons()[index].props.onClick();
    assert.equal(slider().value, bpm);
    assert.equal(buttons()[index].props["aria-pressed"], true);
  }
  assert.equal(JSON.parse(rendered.storedValues.get("practice-settings:two-bar")).speed, 1);
});

test("score speed presets on touch show the default basis and the actual limited speed", async () => {
  const song = { ...twoBarScore.song, bpm: 52, scoreTempoAvailable: false };
  const rendered = await mountPracticePlayer({ data: { ...twoBarScore, song }, layoutMode: "mobile" });
  const panel = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "調整速度");
  const step = (label) => findElement(panel(), (node) => node.props?.["aria-label"] === label);
  findElement(rendered.rerender(), (node) => node.props?.className === "bar-bpm-value").props.onClick();

  assert.match(wording(tempoPresets(panel())), /依預設速度 52 BPM 計算/);
  const buttons = () => tempoPresetButtons(panel());
  assert.deepEqual(buttons().map(wording), ["50%30 BPM最低", "75%39 BPM", "90%47 BPM", "100%52 BPM"]);
  const currentTempo = () => findElement(panel(), (node) => node.props?.className === "tempo-panel-value");
  const bpm = () => currentTempo().props.children[0].props.children;
  buttons()[0].props.onClick();
  assert.equal(bpm(), 30);
  assert.match(wording(currentTempo()), /BPM · 最低/);
  assert.equal(step("BPM 減五").props.disabled, true);
  step("BPM 加五").props.onClick();
  assert.equal(bpm(), 35);
  findElement(panel(), (node) => node.props?.className?.includes("tempo-panel-reset")).props.onClick();
  assert.equal(bpm(), 52);
});

test("7a. a score without a tempo says 預設, a printed one 原速, in the note it is printed in", async () => {
  const show = async (song) => wording(resetButton((await mountPracticePlayer({ data: { ...twoBarScore, song: { ...twoBarScore.song, ...song } } })).rerender()));
  assert.equal(await show({ bpm: 76, scoreTempoAvailable: false }), "預設 76 BPM");
  assert.equal(await show({ bpm: 144, scoreTempoAvailable: false, printedTempo: "Vivace" }), "預設 144 BPM（Vivace）");
  assert.equal(await show({ bpm: 76, scoreTempoAvailable: true }), "原速 76 BPM");
  assert.equal(await show({ bpm: 216, scoreTempoAvailable: true, printedTempo: "二分音符 = 108" }), "原速 216 BPM（二分音符 = 108）");
});

test("7a. a song faster than 240 plays at its own tempo", async () => {
  const fast = { ...twoBarScore, song: { ...twoBarScore.song, songId: "fast", bpm: 264, tempoMap: [{ beat: 0, bpm: 264 }] } };
  const rendered = await mountPracticePlayer({ data: fast });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜 BPM").props;
  assert.equal(slider().value, 264);
  assert.equal(Number(slider().max), 270);
  slider().onChange({ target: { value: "400" } });
  assert.equal(slider().value, 270);
  resetButton(rendered.rerender()).props.onClick();
  assert.equal(slider().value, 264);
});

test("7a. a tempo that is no whole number is still the song's own, not a speed someone chose", async () => {
  const song = { ...twoBarScore.song, bpm: 94.5, scoreTempoAvailable: true, printedTempo: "附點四分音符 = 63", tempoMap: [{ beat: 0, bpm: 94.5 }] };
  const saved = (rendered) => JSON.parse(rendered.storedValues.get("practice-settings:two-bar"));
  const slider = (rendered) => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜 BPM").props;
  const rendered = await mountPracticePlayer({ data: { ...twoBarScore, song } });
  assert.equal(wording(resetButton(rendered.rerender())), "原速 95 BPM（附點四分音符 = 63）");
  slider(rendered).onChange({ target: { value: "100" } });
  assert.equal(saved(rendered).speed, 100 / 94.5);
  resetButton(rendered.rerender()).props.onClick();
  assert.equal(saved(rendered).speed, 1);
  // The rounded BPM an earlier version stored for it was not chosen either.
  const older = await mountPracticePlayer({ data: { ...twoBarScore, song: { ...song, bpm: 94.5 } } }, { stored: { "practice-settings:two-bar": JSON.stringify({ version: 6, speed: 95 / 94.5, playbackBpm: 95 }) } });
  slider(older).onChange({ target: { value: "95" } });
  assert.equal(saved(older).speed, 1);
});

test("a score with an original tempo under 30 BPM can return to its exact tempo", async () => {
  const song = { ...twoBarScore.song, bpm: 24, scoreTempoAvailable: true };
  const rendered = await mountPracticePlayer({ data: { ...twoBarScore, song } });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜 BPM").props;
  assert.equal(slider().value, 24);
  assert.equal(slider().min, 24);
  slider().onChange({ target: { value: "40" } });
  tempoPresetButtons(rendered.rerender())[3].props.onClick();
  assert.equal(slider().value, 24);
  assert.equal(JSON.parse(rendered.storedValues.get("practice-settings:two-bar")).speed, 1);
});

test("7a. a speed nobody changed follows the score when its tempo is corrected; a chosen BPM stays", async () => {
  const corrected = { ...twoBarScore, song: { ...twoBarScore.song, bpm: 135, tempoMap: [{ beat: 0, bpm: 135 }] } };
  const shown = async (saved) => {
    const rendered = await mountPracticePlayer({ data: corrected }, { stored: { "practice-settings:two-bar": JSON.stringify({ version: 6, partVolume: .5, ...saved }) } });
    return findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜 BPM").props.value;
  };
  // Changing only a volume also stored the 76 the player used to assume.
  assert.equal(await shown({ speed: 1, playbackBpm: 76 }), 135);
  assert.equal(await shown({ speed: 90 / 76, playbackBpm: 90 }), 90);
});

test("7b. a cello song's mixer and transport say 大提琴, and a volume saved as clarinetVolume still loads", async () => {
  const celloScore = { ...twoBarScore, song: { ...twoBarScore.song, songId: "cello-song", instrument: "cello", subtitle: "大提琴" } };
  const rendered = await mountPracticePlayer({ data: celloScore });
  let tree = rendered.rerender();
  const slider = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "大提琴音量");
  assert.ok(slider, "the part's slider is named after the instrument");
  assert.equal(slider.props.name, "partVolume");
  assert.ok(findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === "靜音大提琴"));
  assert.ok(findElement(tree, (node) => node.type === "label" && findByText(node, "大提琴")), "the mixer's row is labelled 大提琴");
  assert.ok(findElement(tree, (node) => node.type === "small" && node.props.children === "大提琴"), "and so is the transport");
  assert.equal(findElement(tree, (node) => /Clarinet/.test(String(node.props?.["aria-label"] ?? ""))), null, "nothing says Clarinet");
  slider.props.onChange({ target: { value: "0.6" } });
  rendered.rerender();
  assert.equal(JSON.parse(rendered.storedValues.get("practice-settings:cello-song")).partVolume, 0.6);

  // A Clarinet 3 song whose settings were saved before songs had an instrument.
  const legacy = await mountPracticePlayer({ data: twoBarScore }, {
    stored: { "practice-settings:two-bar": JSON.stringify({ version: 2, playbackBpm: 80, clarinetVolume: 0.4, backgroundVolume: 0.5 }) },
  });
  tree = legacy.rerender();
  assert.equal(findElement(tree, (node) => node.props?.["aria-label"] === "Clarinet 3 音量").props.value, 0.4);
  findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === "靜音 Clarinet 3").props.onClick();
  tree = legacy.rerender();
  findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === "取消靜音 Clarinet 3").props.onClick();
  tree = legacy.rerender();
  assert.equal(findElement(tree, (node) => node.props?.["aria-label"] === "Clarinet 3 音量").props.value, 0.4, "unmute returns to the saved volume");
  const saved = JSON.parse(legacy.storedValues.get("practice-settings:two-bar"));
  assert.equal(saved.partVolume, 0.4);
  assert.equal("clarinetVolume" in saved, false, "settings are saved under the new name");
});

test("8. keyboard ArrowRight/ArrowLeft step measures and Space is ignored while TotalScoreReview is open", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置");

  rendered.dispatchKey({ code: "ArrowRight", key: "ArrowRight", target: {}, preventDefault() {} });
  assert.equal(slider().props.value, 4, "ArrowRight steps to next measure");

  rendered.dispatchKey({ code: "ArrowLeft", key: "ArrowLeft", target: {}, preventDefault() {} });
  assert.equal(slider().props.value, 0, "ArrowLeft steps to previous measure");

  // Open TotalScoreReview
  const totalBtn = findElement(rendered.rerender(), (node) => node.type === "button" && node.props.children === "查看總譜 PDF");
  totalBtn.props.onClick();
  const withModal = rendered.rerender();
  assert.ok(findElement(withModal, (node) => node.type === rendered.totalScoreType));

  rendered.dispatchKey({ code: "Space", key: " ", target: {}, preventDefault() {} });
  await settled();
  assert.equal(rendered.audioEngines[0]?.playCalls ?? 0, 0, "Space must be ignored while TotalScoreReview is open");
});

test("8b. the desktop key map drives the player: Home, A/B/C, - = 0, M and the help", async () => {
  const rendered = await mountPracticePlayer({ data: twoBarScore });
  const press = (key, extra = {}) => rendered.dispatchKey({ key, code: "", target: {}, preventDefault() {}, ...extra });
  const slider = () => findElement(rendered.rerender(), (node) => node.props?.["aria-label"] === "樂譜播放位置");
  const bpm = () => findElement(rendered.rerender(), (node) => node.type === "output" && String(node.props.children).endsWith(" BPM")).props.children;
  const loopText = () => findElement(rendered.rerender(), (node) => node.props?.className === "loop-actions");
  const beatToggle = () => findElement(rendered.rerender(), (node) => node.type === "button" && node.props["aria-pressed"] !== undefined && findByText(node, "跟譜打拍"));
  const shortcutHelp = () => findElement(rendered.rerender(), (node) => node.type?.name === "FakeShortcutHelp");

  press("ArrowRight", { code: "ArrowRight" });
  assert.equal(slider().props.value, 4);
  press("Home");
  assert.equal(slider().props.value, 0, "Home goes back to the start");

  assert.equal(bpm(), "80 BPM");
  press("-");
  assert.equal(bpm(), "79 BPM", "- lowers the BPM by one");
  press("=");
  assert.equal(bpm(), "80 BPM", "= raises it by one");
  press("+", { shiftKey: true });
  assert.equal(bpm(), "81 BPM", "Shift+= (+) too");
  press("0");
  assert.equal(bpm(), "80 BPM", "0 returns to the original tempo");

  press("B");
  assert.ok(findByText(loopText(), "第 1 小節"), "B marks the end");
  press("a");
  assert.ok(findByText(loopText(), "第 1 小節"));
  press("c");
  assert.ok(findByText(loopText(), "設為起點") && findByText(loopText(), "設為終點"), "C clears the loop");

  assert.equal(beatToggle().props["aria-pressed"], false);
  press("M", { shiftKey: true });
  assert.equal(beatToggle().props["aria-pressed"], true, "M turns the score metronome on");
  press("m");
  assert.equal(beatToggle().props["aria-pressed"], false);

  assert.equal(shortcutHelp(), null);
  press("?", { shiftKey: true });
  assert.ok(shortcutHelp(), "? opens the help");
  press("a");
  assert.ok(findByText(loopText(), "設為起點"), "no shortcut acts while the help is open");
  press("Escape");
  assert.equal(shortcutHelp(), null, "Escape closes the help");

  // Typing in a field never triggers a shortcut.
  press("c", { target: { tagName: "INPUT" } });
  press("m", { target: { tagName: "INPUT" } });
  assert.equal(beatToggle().props["aria-pressed"], false);
});

test("9. import modal isolates errors inside modal and resets state on close", async () => {
  const listeners = new Map();
  const fakeWindow = {
    requestAnimationFrame: (cb) => { setTimeout(cb, 0); return 1; },
    setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => undefined,
    confirm: () => true,
    location: { origin: "http://192.168.0.10:3000", hash: "" },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const context = vm.createContext({
    console, setTimeout, clearTimeout, window: fakeWindow,
    // postImport adds the instrument (and a chosen folder) to the form.
    FormData: class FakeFormData { set() {} },
    fetch: async (url) => {
      if (String(url) === "/api/songs") return { ok: true, status: 200, json: async () => ({ songs: [], canWrite: true }) };
      if (String(url) === "/api/import") return { ok: false, status: 400, json: async () => ({ error: "起始頁超過總頁數" }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const { hooks, render } = createHookRuntime();
  const practiceStatusModule = await compileTsModule(practiceStatusSourceUrl, "practiceStatus.ts", context);
  const fakeReact = {
    ...hooks,
    useId: () => "test-id",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime(inlineParts))],
    ["../site/app/ThemeSwitch", syntheticModule(context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["../site/app/useLayoutMode", syntheticModule(context, { useLayoutMode: () => "desktop" })],
    ["../site/app/PracticePlayer", syntheticModule(context, { PracticePlayer: function FakePracticePlayer() {} })],
    ["../site/app/practiceStatus", practiceStatusModule],
    ["../site/app/apiClient", await compileTsModule(apiClientSourceUrl, "apiClient.ts", context)],
    ["../site/app/TotalScoreReview", syntheticModule(context, { TotalScoreReview: function FakeTotalScoreReview() {} })],
    ["../site/app/youtubeTypes", syntheticModule(context, {
      emptyYouTubeLibrary: () => ({ playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} }),
      normalizeYouTubeLibrary: (v) => v ?? { playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} },
    })],
    ["./ErrorBoundary", syntheticModule(context, { ErrorBoundary: ({ children }) => children })],
    ["./songParser", syntheticModule(context, {
      songDataFromMusicXml: () => ({ song: { songId: "s" } }),
      normalizeSongManifest: (s) => s,
      resolveSongAssetUrl: (id, p) => `/library/${id}/${p}`,
    })],
  ]);
  await linkLibraryParts(context, modules, inlineParts);
  const libMod = await compileTsModule(librarySourceUrl, "LibraryApp.tsx", context, {
    static: (specifier) => modules.get(specifier),
    dynamic: async (specifier) => {
      if (specifier === "pdfjs-dist") {
        const mod = syntheticModule(context, {
          GlobalWorkerOptions: {},
          getDocument: () => ({ promise: Promise.resolve({ numPages: 5 }), destroy: async () => {} }),
        });
        await mod.link(() => { throw new Error("Unexpected import"); });
        await mod.evaluate();
        return mod;
      }
      throw new Error(`Unexpected dynamic import: ${specifier}`);
    },
  });
  const rerender = () => render(libMod.namespace.LibraryApp, {});
  rerender();
  await settled();
  const openModalBtn = findElement(rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜");
  openModalBtn.props.onClick();

  const modalTree = rerender();
  const fileInput = findElement(modalTree, (node) => node.type === "input" && node.props.name === "part");
  await fileInput.props.onChange({ currentTarget: { files: [{ arrayBuffer: async () => new ArrayBuffer(4) }] } });
  await settledAfterPaint();

  const withPages = rerender();
  const endInput = findElement(withPages, (node) => node.type === "input" && node.props.name === "pageEnd");
  assert.equal(endInput.props.value, "5");

  const form = findElement(withPages, (node) => node.type === "form" && node.props.className === "import-modal");
  await form.props.onSubmit({ preventDefault() {}, currentTarget: form });
  await settled();

  const errored = rerender();
  const formAfterError = findElement(errored, (node) => node.type === "form" && node.props.className === "import-modal");
  assert.ok(
    findElement(formAfterError, (node) => node.props?.role === "alert" && findElement(node, (child) => String(child.props?.children).includes("起始頁超過總頁數"))),
    "import error must render inside .import-modal with role='alert'",
  );

  // Close and reopen modal -> resets pageCount, pageStart, pageEnd, importError, and disables submit
  const cancelBtn = findElement(formAfterError, (node) => node.type === "button" && node.props.children === "取消");
  cancelBtn.props.onClick();
  rerender();
  findElement(rerender(), (node) => node.type === "button" && node.props.children === "＋ 新增樂譜").props.onClick();
  const reopened = rerender();
  const reopenedForm = findElement(reopened, (node) => node.type === "form" && node.props.className === "import-modal");
  assert.equal(findElement(reopenedForm, (node) => node.props?.role === "alert"), null, "importError should clear on close");
  assert.equal(findElement(reopenedForm, (node) => node.props?.name === "pageStart").props.value, "1");
  assert.equal(findElement(reopenedForm, (node) => node.props?.name === "pageEnd").props.value, "");
  const submitBtn = findElement(reopenedForm, (node) => node.props?.className === "primary-button");
  assert.equal(submitBtn.props.disabled, true, "submit must be disabled until a new PDF is chosen");
});

test("10. URL hash routing syncs open song, back navigation, and initial deep link", async () => {
  // Already in normalizeSongManifest's shape: the harness's songParser passes manifests through.
  const readySong = {
    id: "song-1", instrument: "clarinet3", title: "Test Song", status: "review", statusText: "ok",
    practiceStatus: "todo", pageUrls: ["/p1.png"], musicXml: "c3.xml",
    measureMap: null, totalMusicXml: null, detectedParts: [],
  };
  const listeners = new Map();
  const pushCalls = [];
  const replaceCalls = [];
  const fakeWindow = {
    requestAnimationFrame: (cb) => { setTimeout(cb, 0); return 1; },
    setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => undefined,
    confirm: () => true,
    location: { origin: "http://192.168.0.10:3000", pathname: "/", search: "", hash: "#song=song-1" },
    history: {
      pushState: (_state, _title, url) => {
        pushCalls.push(url);
        fakeWindow.location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
      },
      replaceState: (_state, _title, url) => {
        replaceCalls.push(url);
        fakeWindow.location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
      },
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
  };
  const context = vm.createContext({
    console, setTimeout, clearTimeout, window: fakeWindow,
    fetch: async (url) => {
      if (String(url) === "/api/songs") return { ok: true, status: 200, json: async () => ({ songs: [readySong], canWrite: true }) };
      return { ok: true, status: 200, text: async () => "<score-partwise/>", json: async () => ({}) };
    },
  });
  const { hooks, render } = createHookRuntime();
  const practiceStatusModule = await compileTsModule(practiceStatusSourceUrl, "practiceStatus.ts", context);
  const practicePlayerType = function FakePracticePlayer() {};
  const fakeReact = {
    ...hooks,
    useId: () => "test-id",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const inlineParts = new Set();
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime(inlineParts))],
    ["../site/app/ThemeSwitch", syntheticModule(context, { ThemeSwitch: function FakeThemeSwitch() {} })],
    ["../site/app/useLayoutMode", syntheticModule(context, { useLayoutMode: () => "desktop" })],
    ["../site/app/PracticePlayer", syntheticModule(context, { PracticePlayer: practicePlayerType })],
    ["../site/app/practiceStatus", practiceStatusModule],
    ["../site/app/apiClient", await compileTsModule(apiClientSourceUrl, "apiClient.ts", context)],
    ["../site/app/TotalScoreReview", syntheticModule(context, { TotalScoreReview: function FakeTotalScoreReview() {} })],
    ["../site/app/youtubeTypes", syntheticModule(context, {
      emptyYouTubeLibrary: () => ({ playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} }),
      normalizeYouTubeLibrary: (v) => v ?? { playlist: null, playlistVideoIds: [], standaloneVideoIds: [], videos: {} },
    })],
    ["./ErrorBoundary", syntheticModule(context, { ErrorBoundary: ({ children }) => children })],
    ["./songParser", syntheticModule(context, {
      songDataFromMusicXml: () => ({ song: { songId: "song-1" } }),
      normalizeSongManifest: (s) => s,
      resolveSongAssetUrl: (id, p) => `/library/${id}/${p}`,
    })],
  ]);
  await linkLibraryParts(context, modules, inlineParts);
  const libMod = await compileTsModule(librarySourceUrl, "LibraryApp.tsx", context, {
    static: (specifier) => modules.get(specifier),
  });
  const rerender = () => render(libMod.namespace.LibraryApp, {});
  rerender();
  await settled();
  rerender();
  await settledAfterPaint();
  const autoOpened = rerender();
  assert.ok(findElement(autoOpened, (node) => node.type === practicePlayerType), "loading with #song=song-1 opens song automatically");

  // Clearing hash via hashchange returns to library
  fakeWindow.location.hash = "";
  for (const fn of listeners.get("hashchange") ?? []) fn();
  const backTree = rerender();
  assert.equal(findElement(backTree, (node) => node.type === practicePlayerType), null, "clearing hash returns to library");

  // Opening from card updates hash to #song=song-1
  const openBtn = findElement(backTree, (node) => node.type === "button" && String(node.props?.className ?? "").includes("song-row-open"));
  openBtn.props.onClick();
  await settledAfterPaint();
  const openedTree = rerender();
  assert.equal(fakeWindow.location.hash, "#song=song-1");

  // Clicking onBack uses replaceState to clear #song= without pushing a duplicate entry
  const playerNode = findElement(openedTree, (node) => node.type === practicePlayerType);
  const pushesBeforeBack = pushCalls.length;
  playerNode.props.onBack();
  rerender();
  assert.equal(fakeWindow.location.hash, "", "onBack must clear hash");
  assert.equal(pushCalls.length, pushesBeforeBack, "onBack must not push a new history entry");
  assert.equal(replaceCalls.length, 1, "onBack must replaceState back to clean URL");
});

test("11. dark mode, CSS invariants, and index.html theme-color", async () => {
  const [css, html] = await Promise.all([
    readAppCss(),
    readFile(indexHtmlUrl, "utf8"),
  ]);
  assert.match(css, /:root\[data-theme="dark"\]\s*\.pdf-page[\s\S]*?background:\s*#cfd3c8/);
  assert.match(css, /--dark-archived-surface:\s*#142125/);
  assert.match(css, /\.song-card\.is-archived\s*\{[^}]*--dark-archived-surface/);
  assert.match(css, /\.practice-status-switch\s+button\.active\.is-archived\s*\{[^}]*color:\s*var\(--ink\)/);
  assert.match(css, /\.import-modal\s+input\[type="number"\]/);
  assert.doesNotMatch(css, /animation-duration:\s*\.01ms\s*!important/);
  assert.doesNotMatch(css, /(?<!\.song-tile )\.song-status\s*\{[^}]*position:\s*absolute/, "only a card's chip lies over its picture");
  assert.match(css, /\.now-copy\s*\{[^}]*min-width:\s*0/);
  assert.match(html, /name="theme-color"[^>]*#f2eee4/);
  assert.match(html, /name="theme-color"[^>]*#101c20/);
  assert.match(html, /dataset\.theme\s*===\s*["']dark["']/);
});

test("12. unified neutral copy removes legacy third-person and developer jargon", async () => {
  const [library, player] = await Promise.all([
    readLibrarySources(),
    readPlayerSources(),
  ]);
  for (const forbidden of ["選擇媽媽的樂譜", "媽媽版", "既有總譜背景"]) {
    assert.ok(!library.includes(forbidden), `LibraryApp.tsx and its pieces must not include "${forbidden}"`);
    assert.ok(!player.includes(forbidden), `PracticePlayer.tsx and its pieces must not include "${forbidden}"`);
  }
});

test("13. PdfScore page mode renders active page + page turn controls and RasterScore recovers from error", async () => {
  const listeners = new Map();
  const fakeWindow = {
    document: { querySelector: () => null },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const context = vm.createContext({ console, window: fakeWindow });
  const { hooks, render } = createHookRuntime();
  const fakeReact = {
    ...hooks,
    useId: () => "test-id",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["react-dom", syntheticModule(context, { createPortal: (bar) => bar })],
    ["./pageTurn", await compilePageTurn(context)],
    ["./pageInk", syntheticModule(context, { whiteOnPage: () => [], edgeOnPage: () => null })],
    ["./scoreZoom", await compileScoreZoom(context)],
    ["./measureBoxes", await compileMeasureBoxes(context)],
  ]);
  const pdfMod = await compileTsModule(pdfScoreSourceUrl, "PdfScore.tsx", context, {
    static: (specifier) => modules.get(specifier),
  });

  const expand = (node) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") return expand(node.type(node.props));
    if (node.props?.children !== undefined) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  };
  const rerender = (p) => expand(render((componentProps) => {
    const el = pdfMod.namespace.PdfScore(componentProps);
    return typeof el?.type === "function" ? el.type(el.props) : el;
  }, p));
  const props = {
    pdfUrl: "/score.pdf",
    pageUrls: ["/p1.png", "/p2.png"],
    measures: [
      { printedMeasureId: "m1", printedNumber: 1, pageIndex: 0, rect: { x: 0, y: 0, width: 0.2, height: 0.1 } },
      { printedMeasureId: "m2", printedNumber: 2, pageIndex: 1, rect: { x: 0, y: 0, width: 0.2, height: 0.1 } },
    ],
    currentMeasureId: "m1",
    displayMode: "page",
    onMeasureClick: () => {},
  };
  const visibleSlots = (tree) => findElements(tree, (node) => (
    typeof node.props?.className === "string"
    && node.props.className.split(" ").includes("pdf-page-slot")
    && !node.props.hidden
    && !node.props.className.split(" ").includes("is-hidden-page")
  ));

  const loadingTree = rerender(props);
  assert.ok(findElement(loadingTree, (node) => node.props?.className === "score-loading"), "initial load must show .score-loading");
  assert.equal(findElement(loadingTree, (node) => node.props?.className === "score-preloader"), null, "must not use hidden .score-preloader");
  const initialImg = findElement(loadingTree, (node) => node.type === "img" && node.props?.src === "/p1.png");
  assert.ok(initialImg, "initial render must mount the active page <img> directly");

  // Trigger image error -> must show .score-error with retry button instead of broken <img>
  initialImg.props.onError();
  const errTree = rerender(props);
  const errBox = findElement(errTree, (node) => node.props?.className === "score-error");
  assert.ok(errBox, "image load failure must render .score-error");
  assert.equal(findElement(errTree, (node) => node.type === "img"), null, "error state must not leave a broken <img>");
  const retryBtn = findElement(errBox, (node) => node.type === "button");
  assert.ok(retryBtn, "error state must include a retry button");

  // Retry and succeed
  retryBtn.props.onClick();
  const retryingTree = rerender(props);
  assert.ok(findElement(retryingTree, (node) => node.props?.className === "score-loading"), "retry must show .score-loading");
  findElement(retryingTree, (node) => node.type === "img" && node.props?.src === "/p1.png").props.onLoad();
  const pageTree = rerender(props);
  assert.equal(findElement(pageTree, (node) => node.props?.className === "score-loading"), null, "loaded page must clear .score-loading");
  const visiblePage1Slots = visibleSlots(pageTree);
  assert.equal(visiblePage1Slots.length, 1, "mode-page should show only the active page");
  assert.equal(
    findElement(visiblePage1Slots[0], (node) => typeof node.props?.className === "string" && node.props.className.includes("image-score-page")).props["data-page"],
    1,
  );
  assert.ok(findByText(pageTree, "1 / 2"));

  const nextPageBtn = findElement(pageTree, (node) => node.type === "button" && node.props["aria-label"] === "下一頁");
  nextPageBtn.props.onClick();
  const page2Tree = rerender(props);
  const visiblePage2Slots = visibleSlots(page2Tree);
  assert.equal(visiblePage2Slots.length, 1, "mode-page should keep only 1 visible page after turning");
  assert.equal(
    findElement(visiblePage2Slots[0], (node) => typeof node.props?.className === "string" && node.props.className.includes("image-score-page")).props["data-page"],
    2,
    "clicking 下一頁 overrides active page to page 2",
  );
  const hiddenSlots = findElements(page2Tree, (node) => (
    typeof node.props?.className === "string" && node.props.className.split(" ").includes("is-hidden-page")
  ));
  assert.equal(hiddenSlots.length, 1, "visited page 1 should stay mounted but hidden");
  assert.equal(hiddenSlots[0].props.hidden, true);
  assert.equal(hiddenSlots[0].props["aria-hidden"], true);
});

test("14. TotalScoreReview closes on backdrop click and turns pages with ArrowRight/ArrowLeft", async () => {
  const listeners = new Map();
  const fakeWindow = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const context = vm.createContext({ console, window: fakeWindow });
  const { hooks, render } = createHookRuntime();
  const pdfType = function FakePdfScore() {};
  const fakeReact = {
    ...hooks,
    useId: () => "test-id",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["./PdfScore", syntheticModule(context, { PdfScore: pdfType })],
    ["./pageTurn", await compilePageTurn(context)],
  ]);
  const totalMod = await compileTsModule(totalScoreSourceUrl, "TotalScoreReview.tsx", context, {
    static: (specifier) => modules.get(specifier),
  });

  let closed = 0;
  const rerender = () => render(totalMod.namespace.TotalScoreReview, {
    title: "Total", pdfUrl: "/total.pdf", onClose: () => { closed += 1; },
  });
  const tree = rerender();
  const pdfEl = findElement(tree, (node) => node.type === pdfType);
  pdfEl.props.onPageCount(3);
  rerender();

  const keyHandler = listeners.get("keydown");
  assert.ok(keyHandler, "TotalScoreReview should listen for ArrowLeft/ArrowRight");
  keyHandler({ key: "ArrowRight", code: "ArrowRight", target: {}, preventDefault() {} });
  const page2Tree = rerender();
  assert.equal(findElement(page2Tree, (node) => node.type === pdfType).props.pageNumber, 2);

  const dialogEl = findElement(page2Tree, (node) => node.type === "dialog");
  const sentinel = {};
  dialogEl.props.ref.current = sentinel;
  dialogEl.props.onClick({ target: sentinel });
  assert.equal(closed, 1, "clicking dialog backdrop must call onClose");
});

test("15. RecognizedScore blurs measure hotspot on pointer click so Spacebar keeps toggling playback", async () => {
  const recognizedSource = await readFile(recognizedScoreSourceUrl, "utf8");
  assert.match(recognizedSource, /if\s*\(\s*event\??\.detail\s*>\s*0\s*\)\s*event\.currentTarget\??\.blur\?\.\(\)/);
});

test("16. review fixes: mode-page canvas sizing, mobile sticky top, hotspot active, empty-card importError clear, YouTube copy", async () => {
  const [css, pdfSource, librarySource, playerSource] = await Promise.all([
    readAppCss(),
    readFile(pdfScoreSourceUrl, "utf8"),
    readLibrarySources(),
    readPlayerSources(),
  ]);
  assert.match(
    css,
    /\.score-viewport\s+\.pdf-document\.mode-page\s+\.pdf-page\s+canvas\s*\{[^}]*width:\s*auto\b/,
    "mode-page canvas must use width: auto so max-height preserves aspect ratio",
  );
  assert.match(pdfSource, /shell\.parentElement\?\.clientWidth/);
  assert.match(pdfSource, /observer\.observe\(shell\.parentElement\s*\?\?\s*shell\)/);
  // The phone's play controls live in the bar pinned to the bottom of the fixed-height player (Phase 2C);
  // the old sticky transport card is gone.
  assert.match(css, /\.practice-app\[data-layout="mobile"\] \.topbar\s*\{\s*order:\s*1;/);
  assert.doesNotMatch(css, /\.local-transport-card\s*\{[^}]*position:\s*sticky/);
  assert.doesNotMatch(css, /\.local-transport-card\s*\{[^}]*bottom:\s*6px/);
  assert.match(css, /button:not\(:disabled\):not\(\.measure-hotspot\):active/);
  assert.doesNotMatch(css, /(?:^|\n)button:not\(:disabled\):active/);
  assert.doesNotMatch(playerSource, /請先從上方清單選一支影片/);
  assert.match(playerSource, /請先選擇一支 YouTube 影片/);
  assert.match(librarySource, /openImportModal/);
  assert.doesNotMatch(librarySource, /onClick=\{\(\)\s*=>\s*setShowImport\(true\)\}/);
});

test("17. responsive CSS architecture: compact .song-row, <=900px stacking, sticky mobile .topbar, CJK-safe titles, and scrollable modal shell", async () => {
  const css = await readAppCss();

  // 1. A song is a compact grid row; the empty and no-match cards keep the flex card with its .song-card-head grid
  assert.match(css, /\.song-row\s*\{[^}]*display:\s*grid;\s*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+72px\s+auto/);
  assert.doesNotMatch(css, /\.song-row\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.empty-card\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
  assert.match(css, /\.song-card-head\s*\{[^}]*display:\s*grid;\s*grid-template-columns:\s*72px minmax\(0,\s*1fr\)/);
  assert.match(css, /\.song-card\s*>\s*\.card-play\s*\{[^}]*margin-top:\s*auto/);
  assert.match(css, /\.song-grid\s*>\s*\.empty-card\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);

  // 2. <= 900px stacks .workspace vertically and uses 2-col .control-panel
  const tabletIdx = css.indexOf("@media (max-width: 900px)");
  const mobileIdx = css.indexOf("@media (max-width: 700px)");
  assert.ok(tabletIdx >= 0 && mobileIdx > tabletIdx);
  const tabletBlock = css.slice(tabletIdx, mobileIdx);
  const mobileBlock = css.slice(mobileIdx);

  assert.match(tabletBlock, /\.workspace\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
  assert.match(tabletBlock, /\.score-panel\s*\{[^}]*border-right:\s*0/);
  assert.match(tabletBlock, /\.control-panel\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(tabletBlock, /\.local-transport-card[\s\S]*?\.youtube-section\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(tabletBlock, /\.topbar\s+\.brand-mark\s*\{[^}]*display:\s*none/);

  // The 900px block only re-arranges a narrow desktop window: every selector in it is keyed to the desktop layout.
  const block900 = tabletBlock.slice(tabletBlock.lastIndexOf("@media (max-width: 900px)"));
  for (const selector of block900.slice(block900.indexOf("{") + 1).match(/[^{}]+(?=\{)/g) ?? []) {
    for (const part of selector.split(",")) assert.match(part.trim(), /data-layout="desktop"/, part.trim());
  }

  // 3. iPad and phone (data-layout, not width): the bar replaces the top bar's status switch and the score
  // toolbar, whose controls move into the drawer; the phone's bar sits at the bottom.
  assert.match(mobileBlock, /\.practice-app:not\(\[data-layout="desktop"\]\) \.topbar-practice-switch,/);
  assert.match(mobileBlock, /\.practice-app:not\(\[data-layout="desktop"\]\) \.score-toolbar\s*\{\s*display:\s*none/);
  assert.match(mobileBlock, /\.practice-app\[data-layout="mobile"\] \.topbar\s*\{\s*order:\s*1;/);
  assert.doesNotMatch(mobileBlock, /\.practice-app\[data-layout="desktop"\]/);

  // 4. A long title (a full-width one included) wraps inside its row instead of widening the page
  assert.match(css, /\.song-row-open\s*\{[^}]*overflow-wrap:\s*break-word/);
  assert.match(css, /\.song-sheet-head h2\s*\{[^}]*overflow-wrap:\s*anywhere/);

  // 5. Scrollable .help-modal & .import-modal flex shell + expandable questions
  assert.match(css, /\.help-modal\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
  assert.match(css, /\.help-modal\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.help-modal\s*\{[^}]*max-height:\s*min\(860px,\s*calc\(100dvh - 32px\)\)/);
  assert.match(css, /\.help-steps\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.help-steps summary\s*\{[^}]*min-height:\s*48px/);
  assert.match(css, /\.import-modal\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
  assert.match(css, /\.import-modal\s*\{[^}]*max-height:\s*min\(860px,\s*calc\(100dvh - 32px\)\)/);
});

test("18. a finger leaves no hover on the score or the buttons: their :hover styles are only for hover-capable pointers", async () => {
  const css = await readAppCss();
  const hoverRules = [...css.matchAll(/([^{}]*\.measure-hotspot[^{},]*:hover[^{},]*)\{/g)];
  assert.equal(hoverRules.length, 1, "one hover rule for the hotspot");
  // Every :hover rule of the score sits inside @media (hover: hover), where the rule is the only thing at that nesting level.
  const at = css.indexOf(hoverRules[0][0]);
  const before = css.slice(0, at);
  const open = before.lastIndexOf("@media");
  assert.ok(open >= 0 && /^@media \(hover: hover\)\s*\{\s*$/.test(before.slice(open)), "the rule follows a bare @media (hover: hover) {");
  // The block is closed again right after the rule.
  assert.match(css.slice(at), /^[^{}]*\{[^{}]*\}\s*\}/);
  // And nothing else for the score uses :hover outside of it.
  const outside = css.replace(/@media \(hover: hover\)\s*\{[^{}]*\{[^{}]*\}\s*\}/g, "");
  assert.doesNotMatch(outside, /\.(measure-hotspot|pdf-page|score-viewport|recognized-score)[^{},]*:hover/);

  // The brightness dip on every enabled button is the same: iOS keeps :hover on a button after a tap.
  assert.equal([...css.matchAll(/button:not\(:disabled\):hover/g)].length, 1, "one global button hover rule");
  assert.match(css, /@media \(hover: hover\)\s*\{\s*button:not\(:disabled\):hover\s*\{\s*filter:\s*brightness\(\.97\);\s*\}\s*\}/);
  assert.doesNotMatch(outside, /button:not\(:disabled\):hover/);

  // touch.css is for the touch layouts, where nothing may keep a :hover after a tap: every :hover rule in it,
  // the phone menu's included, sits in a bare @media (hover: hover) block.
  const releaseFiles = JSON.parse(await readFile(releaseFilesUrl, "utf8"));
  const touchPart = releaseFiles.release.concatenatedSiteFiles["app.css"].find((part) => part.endsWith("/touch.css"));
  assert.ok(touchPart, "touch.css is one of the stylesheet slices");
  const touchCss = await readFile(new URL(touchPart, new URL("../../../../", import.meta.url)), "utf8");
  const hoverBlocks = [...touchCss.matchAll(/@media \(hover: hover\)\s*\{\s*[^{}]*:hover[^{}]*\{[^{}]*\}\s*\}/g)];
  assert.ok(hoverBlocks.length >= 1, "the phone menu's hover rule is in a (hover: hover) block");
  assert.doesNotMatch(touchCss.replace(/@media \(hover: hover\)\s*\{\s*[^{}]*:hover[^{}]*\{[^{}]*\}\s*\}/g, ""), /:hover/, "no :hover outside it");
});

test("19. scrolling to a measure moves only the score area, never the clipped workspace that holds the closed drawer", async () => {
  const [pdf, recognized] = await Promise.all([readFile(pdfScoreSourceUrl, "utf8"), readFile(recognizedScoreSourceUrl, "utf8")]);
  for (const [name, source] of [["PdfScore", pdf], ["RecognizedScore", recognized]]) {
    assert.doesNotMatch(source, /\.scrollIntoView\(/, `${name} must not call scrollIntoView, which scrolls every ancestor`);
    assert.match(source, /scrollMeasureIntoView\(/, name);
  }
  const css = await readAppCss();
  assert.match(css, /\.practice-app:not\(\[data-layout="desktop"\]\) \.workspace\s*\{[^}]*overflow:\s*hidden;\s*overflow:\s*clip/);
  assert.match(css, /\.practice-app:not\(\[data-layout="desktop"\]\)\s*\{\s*overflow:\s*clip;\s*\}/);
});

test("20. song rows: the title is a stretched tap area, the chip keeps one width, the ⋯ button and the sheet's items are 44px, and nothing of the old card is left", async () => {
  const css = await readAppCss();
  const rules = (selector) => css.split(selector).slice(1).map((rest) => rest.slice(0, rest.indexOf("}")));
  // The title button's ::after covers the row; the ⋯ button sits above that layer and is 44px.
  assert.match(css, /\.song-row-open::after\s*\{[^}]*position:\s*absolute;\s*inset:\s*0/);
  assert.match(css, /\.song-row-more\s*\{[^}]*position:\s*relative;\s*z-index:\s*1;\s*width:\s*44px;\s*min-height:\s*44px/);
  // The title button is padded to 44px and the margin gives the room back (a one-line title does not grow the row).
  assert.match(css, /\.song-row-open\s*\{[^}]*margin:\s*-12px 0;\s*padding:\s*12px 0/);
  // BUG-4: the chip column has a fixed width, whatever the status says.
  assert.match(css, /\.song-row \.song-status\s*\{[^}]*width:\s*72px/);
  assert.ok(rules(".song-sheet-item {").some((rule) => /min-height:\s*48px/.test(rule)), "sheet items are at least 44px");
  assert.match(css, /\.song-sheet \.practice-status-switch button\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.song-sheet-block select\s*\{[^}]*min-height:\s*44px/);
  // The phone sheet rises from the bottom like the folder and import dialogs.
  assert.match(css, /\.modal-backdrop\.is-sheet > :is\(\.manage-folders-modal, \.import-modal, \.song-sheet\)/);
  // The old card's pieces are gone from the stylesheet.
  for (const gone of ["card-practice-switch", "card-folder-row", "card-actions", "library-intro", "background-status"]) {
    assert.ok(!css.includes(gone), `${gone} is no longer styled`);
  }

  // The library draws no hero, no CLARINET 3 eyebrow and no per-song recognition sentence; the row's pieces and the
  // sheet's items are all there, with 刪除曲目 last and the phone keeping the pairing code in its ⋯ menu.
  const [library, card, sheet, header] = await Promise.all(["LibraryApp.tsx", "LibrarySongCard.tsx", "LibrarySongSheet.tsx", "LibraryHeader.tsx"].map((file) => (
    readFile(new URL(`../../portable-src/${file}`, import.meta.url), "utf8")
  )));
  assert.doesNotMatch(library + card, /選一首開始練習|CLARINET 3|Clarinet 3<\/small>|library-intro|song-cover/);
  assert.match(card, /className="song-row-more"/);
  assert.match(card, /aria-label=\{`\$\{song\.title\} 的操作`\}/, "the row's ⋯ label must not contain 更多 (the header's ⋯ is 更多)");
  for (const text of ["練習狀態", "放進資料夾", "查看總譜 PDF", "加入總譜", "更換總譜", "取消辨識", "重新辨識", "刪除曲目"]) {
    assert.ok(sheet.includes(text), `the sheet offers ${text}`);
  }
  assert.ok(sheet.lastIndexOf("刪除曲目") > sheet.lastIndexOf("重新辨識") && sheet.lastIndexOf("刪除曲目") > sheet.lastIndexOf("查看總譜 PDF"), "刪除曲目 is the last item");
  assert.match(header, /more-menu-panel[\s\S]*?pairing-code is-in-menu/, "the pairing code is also in the ⋯ menu");
  assert.equal(header.match(/className="pairing-code/g)?.length, 1, "no duplicate code outside the menu");
});

test("21. library list: rows rest on their fill with a transparent border, groups have plain headings, and a row without a chip keeps ⋯ in the last column", async () => {
  const css = await readAppCss();
  // One boundary: the 1px border box stays (the hover border moves nothing) but is invisible at rest, archived rows too, in both themes.
  assert.match(css, /\.song-card\s*\{[^}]*border:\s*1px solid transparent/);
  assert.doesNotMatch(css, /\.song-card\.is-archived\s*\{[^}]*border-color/);
  assert.match(css, /\.song-row:not\(\.is-unready\):hover\s*\{[^}]*border-color:\s*var\(--teal\)/);
  assert.doesNotMatch(css, /:root\[data-theme="dark"\]\s*\.song-card[^{]*\{[^}]*border/);
  // More air between rows: 14px (10px on the phone); groups sit 22px apart with 8px between a heading and its rows.
  assert.match(css, /\.song-grid\s*\{[^}]*gap:\s*14px;/);
  assert.match(css, /\.library-app\[data-layout="mobile"\] \.song-grid\s*\{[^}]*gap:\s*10px/);
  assert.match(css, /\.song-section\s*\{[^}]*margin-top:\s*22px/);
  assert.match(css, /\.song-section-title\s*\{[^}]*margin:\s*0 0 8px;[^}]*color:\s*var\(--muted\)/);
  const title = /\.song-section-title\s*\{([^}]*)\}/.exec(css)[1];
  assert.doesNotMatch(title, /border|background|padding/, "a heading is plain text with its count");
  // The 不練了 heading is a button; on iPad and phone it is at least 44px tall.
  assert.match(css, /\.library-app:not\(\[data-layout="desktop"\]\) \.song-section-toggle\s*\{[^}]*min-height:\s*44px/);
  // The chip is often absent: body, chip and ⋯ have their own columns, and the 72px chip column stays reserved.
  assert.match(css, /\.song-row-body\s*\{[^}]*grid-column:\s*1/);
  assert.match(css, /\.song-row \.song-status\s*\{[^}]*grid-column:\s*2/);
  assert.match(css, /\.song-row-more\s*\{[^}]*grid-column:\s*3/);
  // 管理資料夾 with no folder row: a quiet text button, still 44px on the touch layouts (touch.css's rule for every button).
  assert.match(css, /\.manage-folders-quiet\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent/);
  // On the phone the search and the view switch share a line; the pills have the next one to themselves.
  assert.match(css, /\.library-app\[data-layout="mobile"\] \.search-box\s*\{[^}]*flex:\s*1 1 130px/);
  assert.match(css, /\.library-app\[data-layout="mobile"\] \.practice-filter-wrap\s*\{[^}]*flex:\s*0 0 100%/);
});
