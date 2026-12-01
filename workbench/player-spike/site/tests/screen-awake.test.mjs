import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime } from "./hookRuntime.mjs";

const hookUrl = new URL("../app/useScreenAwake.ts", import.meta.url);
const clipUrl = new URL("../app/noSleepClip.ts", import.meta.url);
const playerUrl = new URL("../app/PracticePlayer.tsx", import.meta.url);

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await settled();
};

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName,
  }).outputText;
}

/** noSleepClip.ts and useScreenAwake.ts in a fresh vm context (so the page-wide clip starts out empty). */
async function loadAwake({ globals = {}, reactHooks = { useCallback() {}, useEffect() {}, useRef() {}, useState() {} } } = {}) {
  const context = vm.createContext({ console, ...globals });
  const synthetic = (exports) => new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
  const clip = new vm.SourceTextModule(transpile(await readFile(clipUrl, "utf8"), "noSleepClip.ts"), {
    context,
    identifier: clipUrl.href,
  });
  await clip.link(() => { throw new Error("noSleepClip.ts has no imports"); });
  await clip.evaluate();
  const react = synthetic(reactHooks);
  const hook = new vm.SourceTextModule(transpile(await readFile(hookUrl, "utf8"), "useScreenAwake.ts"), {
    context,
    identifier: hookUrl.href,
  });
  await hook.link((specifier) => {
    if (specifier === "react") return react;
    if (specifier === "./noSleepClip") return clip;
    throw new Error(`Unexpected import in useScreenAwake.ts: ${specifier}`);
  });
  await hook.evaluate();
  return { awake: hook.namespace, clip: clip.namespace };
}

/**
 * A document with the little the hook touches. Its video starts like a real one under the
 * autoplay policy: play() is refused unless it is called while a gesture event is being
 * dispatched (doc.tap), or until the element has been played once from a gesture.
 */
function fakeDocument({ playMode = "gesture" } = {}) {
  const listeners = [];
  const doc = {
    visibilityState: "visible",
    videos: [],
    inGesture: false,
    playMode, // "gesture": needs a tap, "reject": never plays, "ok": always plays
    rejectName: "NotAllowedError", // the name of the error play() is refused with
    listeners,
    addEventListener(type, listener, options) {
      listeners.push({ type, listener, capture: Boolean(options?.capture ?? options) });
    },
    removeEventListener(type, listener, options) {
      const capture = Boolean(options?.capture ?? options);
      const index = listeners.findIndex((entry) => entry.type === type && entry.listener === listener && entry.capture === capture);
      if (index >= 0) listeners.splice(index, 1);
    },
    createElement(tag) {
      assert.equal(tag, "video");
      const attrs = {};
      const video = {
        attrs,
        paused: true,
        loop: false,
        muted: true,
        volume: 0,
        playsInline: false,
        src: "",
        playCalls: 0,
        pauseCalls: 0,
        playedFromGesture: false,
        setAttribute(name, value) { attrs[name] = value; },
        play() {
          video.playCalls += 1;
          const allowed = doc.playMode === "ok" || (doc.playMode === "gesture" && (doc.inGesture || video.playedFromGesture));
          if (!allowed) return Promise.reject(Object.assign(new Error(doc.rejectName), { name: doc.rejectName }));
          if (doc.inGesture) video.playedFromGesture = true;
          video.paused = false;
          return Promise.resolve();
        },
        // Like a browser, the pause event comes in a later task, to whoever is listening by then.
        pause() {
          video.pauseCalls += 1;
          video.paused = true;
          setTimeout(() => video.dispatch("pause"), 0);
        },
        listeners: [],
        addEventListener(type, listener) { video.listeners.push({ type, listener }); },
        removeEventListener(type, listener) {
          const index = video.listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
          if (index >= 0) video.listeners.splice(index, 1);
        },
        dispatch(type) { for (const entry of [...video.listeners].filter((item) => item.type === type)) entry.listener({ type }); },
        pauseListenerCount() { return video.listeners.filter((entry) => entry.type === "pause").length; },
        /** The system pauses the clip (an interruption, or another media element taking over). */
        interrupt() {
          video.paused = true;
          video.dispatch("pause");
        },
        // A video that is put into the page would need these; the hook must never call them.
        appendChild() { assert.fail("the clip must never be inserted into the DOM"); },
      };
      doc.videos.push(video);
      return video;
    },
    /** Dispatch a gesture event to the listeners that are registered right now. */
    tap(type = "touchend", key = undefined, target = undefined) {
      doc.inGesture = true;
      try {
        for (const entry of [...listeners].filter((item) => item.type === type)) entry.listener({ type, key, target });
      } finally {
        doc.inGesture = false;
      }
    },
    gestureListenerCount() {
      return listeners.filter((entry) => entry.type !== "visibilitychange").length;
    },
    visibilityListenerCount() {
      return listeners.filter((entry) => entry.type === "visibilitychange").length;
    },
    setVisibility(state) {
      doc.visibilityState = state;
      for (const entry of [...listeners].filter((item) => item.type === "visibilitychange")) entry.listener({ type: "visibilitychange" });
    },
  };
  return doc;
}

/** Tap n times, letting each play() settle before the next tap. */
async function tapTimes(doc, times, type = "click") {
  for (let i = 0; i < times; i += 1) {
    doc.tap(type);
    await flush();
  }
}

function fakeWakeLock({ mode = "ok" } = {}) {
  const lock = {
    mode,
    requests: 0,
    sentinels: [],
    pending: null, // when set, request() waits for resolvePending()
    request(type) {
      assert.equal(type, "screen");
      lock.requests += 1;
      const settle = () => {
        if (lock.mode === "reject") return Promise.reject(new Error("NotAllowedError"));
        const sentinel = { released: false, release() { sentinel.released = true; return Promise.resolve(); } };
        lock.sentinels.push(sentinel);
        return Promise.resolve(sentinel);
      };
      if (!lock.pending) return settle();
      return new Promise((resolve, reject) => {
        lock.resolvePending = () => settle().then(resolve, reject);
      });
    },
  };
  return lock;
}

function fakeStorage({ throws = false } = {}) {
  const data = new Map();
  return {
    data,
    getItem(key) { if (throws) throw new Error("denied"); return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { if (throws) throw new Error("denied"); data.set(key, String(value)); },
  };
}

/** Run createScreenAwake directly against fakes and collect what it reports. */
async function startController({ doc = fakeDocument(), wakeLock = null, storage = fakeStorage(), clipFallback = true, loaded } = {}) {
  const { awake } = loaded ?? await loadAwake();
  const status = { state: "off", showTip: false, history: [] };
  const controller = awake.createScreenAwake({ doc, wakeLock, storage, clipFallback }, (patch) => {
    Object.assign(status, patch);
    if (patch.state) status.history.push(patch.state);
  });
  controller.start();
  await flush();
  return { awake, doc, wakeLock, storage, status, controller };
}

test("the clip is an MP4 data URI with both a video and an audio track", async () => {
  const { clip } = await loadAwake();
  const uri = clip.NOSLEEP_AUDIO_MP4_DATA_URI;
  assert.ok(uri.startsWith("data:video/mp4;base64,"));
  const bytes = Buffer.from(uri.slice("data:video/mp4;base64,".length), "base64");
  assert.ok(bytes.length > 3000 && bytes.length < 5000, `about 4 KB, got ${bytes.length}`);
  assert.equal(bytes.subarray(4, 12).toString("latin1"), "ftypisom");
  // Both a video track and an audio track: the variant without sound did not hold the screen awake.
  assert.ok(bytes.includes(Buffer.from("vide", "latin1")), "video track");
  assert.ok(bytes.includes(Buffer.from("soun", "latin1")), "audio track");
  assert.ok(bytes.includes(Buffer.from("mp4a", "latin1")), "AAC sample entry");
});

test("the wake lock is used when the page is secure and the API exists; no clip, no listeners", async () => {
  const wakeLock = fakeWakeLock();
  const { doc, status } = await startController({ wakeLock });
  assert.equal(status.state, "wakelock");
  assert.equal(wakeLock.requests, 1);
  assert.equal(doc.videos.length, 0, "no video is created");
  assert.equal(doc.gestureListenerCount(), 0, "no tap listener is needed");
  assert.equal(status.showTip, false);
});

test("the hook hands the wake lock over only in a secure context", async () => {
  for (const [secure, expected] of [[true, "wakelock"], [false, "waiting"]]) {
    const runtime = createHookRuntime();
    const doc = fakeDocument();
    const { awake } = await loadAwake({
      reactHooks: runtime.hooks,
      globals: { window: { isSecureContext: secure }, document: doc, navigator: { wakeLock: fakeWakeLock() }, sessionStorage: fakeStorage() },
    });
    let latest = null;
    const render = () => runtime.render(() => { latest = awake.useScreenAwake(true, "tablet"); }, {});
    render();
    await flush();
    render();
    assert.equal(latest.state, expected, `isSecureContext=${secure}`);
  }
});

test("without a wake lock the clip waits for a tap: nothing is created or played before it", async () => {
  const { doc, status } = await startController();
  assert.equal(status.state, "waiting");
  assert.equal(doc.videos.length, 0, "the video is created lazily, on the first tap");
  assert.deepEqual(doc.listeners.map((entry) => entry.type).sort(), ["click", "keydown", "touchend", "visibilitychange"]);
  assert.ok(doc.listeners.filter((entry) => entry.type !== "visibilitychange").every((entry) => entry.capture), "capture phase");
  assert.ok(!doc.listeners.some((entry) => entry.type === "pointerdown"), "pointerdown is not a gesture for touch on iOS");

  doc.tap("touchend");
  await flush();
  assert.equal(status.state, "video");
  assert.equal(doc.videos.length, 1);
  const video = doc.videos[0];
  assert.equal(video.playCalls, 1);
  assert.equal(video.paused, false);
  assert.equal(video.attrs.title, "No Sleep");
  assert.equal(video.attrs.playsinline, "");
  assert.equal(video.playsInline, true);
  assert.equal(video.loop, true);
  assert.equal(video.muted, false, "the clip has sound; a muted one does not hold the screen awake");
  assert.equal(video.volume, 1);
  assert.ok(video.src.startsWith("data:video/mp4;base64,"));
  assert.equal(doc.gestureListenerCount(), 0, "the tap listeners are gone once it plays");
  doc.tap("click");
  assert.equal(video.playCalls, 1, "a later tap does nothing");
});

test("one tap that fires touchend and then click starts the clip once", async () => {
  const { doc, status } = await startController();
  doc.tap("touchend");
  doc.tap("click"); // before the first play() has settled
  await flush();
  assert.equal(doc.videos.length, 1);
  assert.equal(doc.videos[0].playCalls, 1);
  assert.equal(status.state, "video");
});

test("the clip is also used when the wake lock request is refused", async () => {
  const wakeLock = fakeWakeLock({ mode: "reject" });
  const { doc, status } = await startController({ wakeLock });
  assert.equal(wakeLock.requests, 1);
  assert.equal(status.state, "waiting");
  doc.tap("click");
  await flush();
  assert.equal(status.state, "video");
});

test("coming back to the foreground asks for the wake lock again, and not while hidden", async () => {
  const wakeLock = fakeWakeLock();
  const { doc, status } = await startController({ wakeLock });
  assert.equal(wakeLock.requests, 1);
  doc.setVisibility("hidden");
  await flush();
  assert.equal(wakeLock.requests, 1, "nothing to do while hidden");
  doc.setVisibility("visible");
  await flush();
  assert.equal(wakeLock.requests, 2);
  assert.equal(status.state, "wakelock");
  assert.equal(wakeLock.sentinels[0].released, true, "the old sentinel is let go");
  assert.equal(wakeLock.sentinels[1].released, false);
});

test("a wake lock that fails on return falls back to the clip", async () => {
  const wakeLock = fakeWakeLock();
  const { doc, status } = await startController({ wakeLock });
  wakeLock.mode = "reject";
  doc.setVisibility("visible");
  await flush();
  assert.equal(status.state, "waiting");
  doc.tap("touchend");
  await flush();
  assert.equal(status.state, "video");
});

test("coming back with the clip paused resumes it; if play() is refused it waits for the next tap", async () => {
  const { doc, status } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  assert.equal(status.state, "video");

  video.paused = true; // the system paused it while the page was hidden
  doc.setVisibility("hidden");
  doc.setVisibility("visible");
  await flush();
  assert.equal(video.playCalls, 2, "resumed");
  assert.equal(video.paused, false);
  assert.equal(status.state, "video");

  video.paused = true;
  doc.playMode = "reject";
  doc.setVisibility("visible");
  await flush();
  assert.equal(status.state, "waiting", "re-armed");
  assert.equal(doc.gestureListenerCount(), 3);
  assert.equal(status.showTip, false, "a refused resume is not a failure");

  doc.playMode = "gesture";
  video.playedFromGesture = false;
  doc.tap("click");
  await flush();
  assert.equal(video.playCalls, 4);
  assert.equal(status.state, "video");
  assert.equal(doc.gestureListenerCount(), 0);
});

test("a clip the system pauses while the page shows is not played again: waiting for a tap, with no tip", async () => {
  const { doc, status } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  assert.equal(video.pauseListenerCount(), 1, "listening to the clip's own pause event while it plays");

  video.interrupt(); // another media element (YouTube) took the audio
  await flush();
  assert.equal(video.playCalls, 1, "no play() of its own: that would take the audio back");
  assert.equal(status.state, "waiting");
  assert.equal(status.showTip, false);
  assert.equal(doc.gestureListenerCount(), 3, "listening for the next tap");
  assert.equal(video.pauseListenerCount(), 0, "not watching the pause while waiting");

  doc.tap("click");
  await flush();
  assert.equal(video.playCalls, 2, "a tap starts it again");
  assert.equal(status.state, "video");
  assert.equal(video.pauseListenerCount(), 1);
  assert.equal(doc.gestureListenerCount(), 0);
});

test("a pause while the page is hidden is left to the visibility resume", async () => {
  const { doc, status } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];

  doc.visibilityState = "hidden";
  video.interrupt();
  await flush();
  assert.equal(video.playCalls, 1, "no attempt while hidden");
  assert.equal(status.state, "video");

  doc.setVisibility("visible");
  await flush();
  assert.equal(video.playCalls, 2, "resumed on return");
  assert.equal(status.state, "video");
});

test("suspended: the playing clip is paused by us, the state is yielded, no tip, and no tap or key starts it", async () => {
  const { doc, status, controller } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  assert.equal(status.state, "video");

  controller.setSuspended(true);
  assert.equal(video.paused, true, "paused without waiting for iOS to do it");
  assert.equal(status.state, "yielded");
  assert.equal(status.showTip, false);
  assert.equal(doc.gestureListenerCount(), 0, "no gesture listener");
  assert.equal(video.pauseListenerCount(), 0, "and no pause watching");
  await flush(); // the pause event our own pause() queued
  assert.equal(video.playCalls, 1, "that pause does not make it play again");
  assert.equal(status.state, "yielded");

  for (const type of ["touchend", "click", "keydown"]) doc.tap(type, "a");
  controller.arm();
  doc.setVisibility("hidden");
  doc.setVisibility("visible");
  await flush();
  assert.equal(video.playCalls, 1, "no tap, key, arm() or return to the page plays it");
  assert.equal(status.state, "yielded");
  assert.equal(status.showTip, false);
});

test("suspended while the clip is still waiting for its first tap: no video is made and taps do nothing", async () => {
  const { doc, status, controller } = await startController();
  assert.equal(status.state, "waiting");
  controller.setSuspended(true);
  assert.equal(status.state, "yielded");
  assert.equal(doc.gestureListenerCount(), 0);
  doc.tap("touchend");
  doc.tap("click");
  await flush();
  assert.equal(doc.videos.length, 0);
  assert.equal(status.state, "yielded");
});

test("suspended before it starts: the clip path begins yielded, and the wake lock is not affected", async () => {
  const { awake } = await loadAwake();
  const make = (wakeLock) => {
    const doc = fakeDocument();
    const status = { state: "off", showTip: false };
    const controller = awake.createScreenAwake({ doc, wakeLock, storage: fakeStorage(), clipFallback: true }, (patch) => Object.assign(status, patch));
    controller.setSuspended(true);
    controller.start();
    return { doc, status, controller };
  };
  const clip = make(null);
  await flush();
  assert.equal(clip.status.state, "yielded");
  assert.equal(clip.doc.gestureListenerCount(), 0);
  clip.controller.setSuspended(false);
  await flush();
  assert.equal(clip.status.state, "waiting", "never played: waits for the first tap");
  assert.equal(clip.doc.gestureListenerCount(), 3);

  const lock = make(fakeWakeLock());
  await flush();
  assert.equal(lock.status.state, "wakelock");
  lock.controller.setSuspended(false);
  lock.controller.setSuspended(true);
  assert.equal(lock.status.state, "wakelock", "the wake lock does not conflict with media");
  assert.equal(lock.doc.videos.length, 0);
});

test("when the suspension ends the clip tries exactly one play() without a tap; refused, it waits for a tap, with no tip", async () => {
  const { doc, status, controller } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];

  controller.setSuspended(true);
  assert.equal(status.state, "yielded");
  doc.playMode = "ok";
  controller.setSuspended(false);
  controller.setSuspended(false); // nothing more happens
  await flush();
  assert.equal(video.playCalls, 2, "exactly one resume attempt");
  assert.equal(status.state, "video");
  assert.equal(video.paused, false);
  assert.equal(video.pauseListenerCount(), 1, "watched again");

  controller.setSuspended(true);
  doc.playMode = "reject";
  controller.setSuspended(false);
  await flush();
  assert.equal(video.playCalls, 3, "one attempt");
  assert.equal(status.state, "waiting", "refused: the next tap re-arms");
  assert.equal(status.showTip, false);
  assert.equal(doc.gestureListenerCount(), 3);

  doc.playMode = "gesture";
  video.playedFromGesture = false;
  doc.tap("click");
  await flush();
  assert.equal(video.playCalls, 4);
  assert.equal(status.state, "video");
});

test("a play() that is still under way when the suspension starts leaves the clip paused and yielded", async () => {
  const doc = fakeDocument({ playMode: "ok" });
  let finish;
  const original = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const video = original(tag);
    video.play = () => new Promise((resolve) => { finish = () => { video.paused = false; resolve(); }; });
    return video;
  };
  const { status, controller } = await startController({ doc });
  doc.tap("click");
  controller.setSuspended(true);
  finish();
  await flush();
  assert.equal(doc.videos[0].paused, true);
  assert.equal(status.state, "yielded");
  assert.equal(doc.gestureListenerCount(), 0);
});

test("taps inside [data-awake-ignore] never start the clip; taps elsewhere do", async () => {
  const { doc, status } = await startController();
  const inside = { closest: (selector) => (selector === "[data-awake-ignore]" ? {} : null) };
  const outside = { closest: () => null };
  for (const type of ["touchend", "click"]) doc.tap(type, undefined, inside);
  doc.tap("keydown", "Enter", inside);
  await flush();
  assert.equal(doc.videos.length, 0);
  assert.equal(status.state, "waiting");
  assert.equal(doc.gestureListenerCount(), 3, "still listening");

  doc.tap("click", undefined, outside);
  await flush();
  assert.equal(doc.videos[0].playCalls, 1);
  assert.equal(status.state, "video");
});

test("the suspension does nothing in the desktop layout, which has no clip", async () => {
  const { status, controller, doc } = await startController({ clipFallback: false });
  controller.setSuspended(true);
  controller.setSuspended(false);
  await flush();
  assert.equal(status.state, "unavailable");
  assert.equal(doc.videos.length, 0);
});

test("useScreenAwake: the suspended option yields and resumes the clip without restarting the controller", async () => {
  const runtime = createHookRuntime();
  const doc = fakeDocument();
  const { awake } = await loadAwake({
    reactHooks: runtime.hooks,
    globals: { window: { isSecureContext: false }, document: doc, navigator: {}, sessionStorage: fakeStorage() },
  });
  let latest = null;
  const render = (suspended) => runtime.render(({ suspended: flag }) => { latest = awake.useScreenAwake(true, "tablet", { suspended: flag }); }, { suspended });
  const settle = async (suspended) => {
    render(suspended);
    await flush();
    render(suspended);
  };

  await settle(false);
  assert.equal(latest.state, "waiting");
  doc.tap("touchend");
  await settle(false);
  assert.equal(latest.state, "video");
  const video = doc.videos[0];

  await settle(true);
  assert.equal(latest.state, "yielded");
  assert.equal(video.paused, true);
  assert.equal(doc.gestureListenerCount(), 0);
  assert.equal(doc.visibilityListenerCount(), 1, "the same controller");

  doc.playMode = "ok";
  await settle(false);
  assert.equal(latest.state, "video");
  assert.equal(video.paused, false);
  assert.equal(latest.showTip, false);

  // A controller made while the suspension is on starts yielded.
  const second = createHookRuntime();
  const doc2 = fakeDocument();
  const loaded2 = await loadAwake({
    reactHooks: second.hooks,
    globals: { window: { isSecureContext: false }, document: doc2, navigator: {}, sessionStorage: fakeStorage() },
  });
  let seen = null;
  const render2 = (layout) => second.render(({ layout: value }) => { seen = loaded2.awake.useScreenAwake(true, value, { suspended: true }); }, { layout });
  render2("tablet");
  await flush();
  render2("tablet");
  assert.equal(seen.state, "yielded");
  render2("desktop");
  await flush();
  render2("desktop");
  render2("mobile");
  await flush();
  render2("mobile");
  assert.equal(seen.state, "yielded", "a controller recreated by a layout change keeps the suspension");
});

test("a pause event that arrives after the clip is playing again is ignored", async () => {
  const { doc, status } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  video.dispatch("pause"); // video.paused is false
  await flush();
  assert.equal(video.playCalls, 1);
  assert.equal(status.state, "video");
});

test("the pause stop() causes is ignored, and nothing listens to the clip after stop", async () => {
  const { doc, status, controller } = await startController();
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  controller.stop();
  assert.equal(video.pauseListenerCount(), 0, "the listener is taken off with the rest");
  await flush(); // the pause event stop's own pause() queued fires now
  assert.equal(video.playCalls, 1, "not played again");
  assert.equal(video.paused, true);
  assert.equal(status.state, "off");

  // A pause event that reaches a stopped controller is dropped too.
  video.dispatch("pause");
  await flush();
  assert.equal(video.playCalls, 1);
});

test("a pause event queued by one controller's stop does not make the next controller play again", async () => {
  const loaded = await loadAwake();
  const doc = fakeDocument();
  const first = await startController({ doc, loaded });
  doc.tap("touchend");
  await flush();
  const video = doc.videos[0];
  first.controller.stop(); // queues a pause event
  // The next controller resumes the clip (microtasks only) before that event's task runs.
  const status = { state: "off" };
  const second = loaded.awake.createScreenAwake({ doc, wakeLock: null, storage: fakeStorage(), clipFallback: true }, (patch) => Object.assign(status, patch));
  second.start();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(status.state, "video");
  assert.equal(video.paused, false);
  assert.equal(video.pauseListenerCount(), 1, "the new controller is watching when the stale event arrives");
  const calls = video.playCalls;
  await flush();
  assert.equal(video.playCalls, calls, "the stale pause event was ignored");
  assert.equal(status.state, "video");
});

test("the desktop layout never uses the clip: with no wake lock the state is unavailable, with no tip, and taps do nothing", async () => {
  const storage = fakeStorage();
  const { doc, status, controller } = await startController({ clipFallback: false, storage });
  assert.equal(status.state, "unavailable");
  assert.equal(status.showTip, false, "the tip is for the iPad");
  assert.equal(doc.videos.length, 0, "no clip is created");
  assert.equal(doc.gestureListenerCount(), 0, "and no tap is listened for");
  doc.tap("touchend");
  doc.tap("click");
  doc.tap("keydown", "a");
  controller.arm();
  await flush();
  assert.equal(doc.videos.length, 0);
  assert.equal(status.state, "unavailable");
  assert.equal(status.showTip, false);
  assert.equal(storage.data.size, 0, "the tip is not used up either");
});

test("the desktop layout still uses the wake lock, and has no clip to fall back to when it fails", async () => {
  const wakeLock = fakeWakeLock();
  const { doc, status } = await startController({ clipFallback: false, wakeLock });
  assert.equal(status.state, "wakelock");
  assert.equal(status.showTip, false);
  doc.setVisibility("hidden");
  doc.setVisibility("visible");
  await flush();
  assert.equal(wakeLock.requests, 2, "asked again on return");
  assert.equal(status.state, "wakelock");

  wakeLock.mode = "reject";
  doc.setVisibility("visible");
  await flush();
  assert.equal(status.state, "unavailable", "refused on return: no clip to wait for a tap with");
  assert.equal(status.showTip, false);
  assert.equal(doc.videos.length, 0);
  assert.equal(doc.gestureListenerCount(), 0);

  const refused = await startController({ clipFallback: false, wakeLock: fakeWakeLock({ mode: "reject" }) });
  assert.equal(refused.status.state, "unavailable");
  assert.equal(refused.status.showTip, false);
  assert.equal(refused.doc.videos.length, 0);

  const noDocument = await startController({ clipFallback: false, doc: null });
  assert.equal(noDocument.status.state, "unavailable");
  assert.equal(noDocument.status.showTip, false);
});

test("a clip an earlier touch layout started is not resumed by the desktop layout", async () => {
  const loaded = await loadAwake();
  const doc = fakeDocument();
  const touch = await startController({ doc, loaded });
  doc.tap("touchend");
  await flush();
  touch.controller.stop();
  const video = doc.videos[0];
  assert.equal(video.playCalls, 1);

  const desktop = await startController({ doc, loaded, clipFallback: false });
  assert.equal(desktop.status.state, "unavailable");
  assert.equal(video.playCalls, 1, "not played again");
  assert.equal(video.paused, true);
});

test("useScreenAwake: crossing to or from the desktop layout starts over; iPad and phone layouts share one run", async () => {
  const runtime = createHookRuntime();
  const doc = fakeDocument();
  const wakeLock = fakeWakeLock({ mode: "reject" });
  const { awake } = await loadAwake({
    reactHooks: runtime.hooks,
    globals: { window: { isSecureContext: true }, document: doc, navigator: { wakeLock }, sessionStorage: fakeStorage() },
  });
  let latest = null;
  const render = (layout) => runtime.render(({ layout: value }) => { latest = awake.useScreenAwake(true, value); }, { layout });
  const settle = async (layout) => {
    render(layout);
    await flush();
    render(layout);
  };

  await settle("desktop");
  assert.equal(latest.state, "unavailable");
  assert.equal(latest.showTip, false, "no tip on the desktop");
  assert.equal(doc.videos.length, 0, "no clip on the desktop");
  assert.equal(doc.gestureListenerCount(), 0);

  await settle("tablet"); // a window dragged across the breakpoint, or an iPad
  assert.equal(latest.state, "waiting", "the clip is back, waiting for a tap");
  assert.equal(doc.gestureListenerCount(), 3);
  doc.tap("touchend");
  await settle("tablet");
  assert.equal(latest.state, "video");
  const video = doc.videos[0];
  const requests = wakeLock.requests;
  const pauses = video.pauseCalls;

  await settle("mobile"); // iPad to phone layout: the same run, nothing restarts
  assert.equal(latest.state, "video");
  assert.equal(wakeLock.requests, requests, "no new wake lock request");
  assert.equal(video.pauseCalls, pauses, "the clip is not paused and replayed");
  assert.equal(video.playCalls, 1);

  await settle("desktop");
  assert.equal(video.paused, true, "leaving for the desktop layout stops the clip");
  assert.equal(latest.state, "unavailable");
  assert.equal(doc.gestureListenerCount(), 0);
  assert.equal(video.pauseListenerCount(), 0);
});

test("the pause is not watched before the clip plays, nor when giving up", async () => {
  const doc = fakeDocument({ playMode: "reject" });
  doc.rejectName = "NotSupportedError";
  const { status } = await startController({ doc });
  assert.equal(doc.videos.length, 0);
  doc.tap("touchend");
  await flush();
  assert.equal(status.state, "unavailable");
  assert.equal(doc.videos[0].pauseListenerCount(), 0);
});

test("visibility does not touch a clip that is still playing", async () => {
  const { doc } = await startController();
  doc.tap("touchend");
  await flush();
  doc.setVisibility("visible");
  await flush();
  assert.equal(doc.videos[0].playCalls, 1);
});

test("stop pauses the clip, removes every listener and reports off", async () => {
  const { doc, status, controller } = await startController();
  doc.tap("touchend");
  await flush();
  controller.stop();
  assert.equal(doc.videos[0].paused, true);
  assert.equal(doc.listeners.length, 0, "no listener is left on the document");
  assert.equal(status.state, "off");
  doc.setVisibility("visible");
  doc.tap("click");
  await flush();
  assert.equal(doc.videos[0].playCalls, 1, "nothing restarts after stop");
});

test("stop while still waiting for a tap removes the tap listeners and never creates a video", async () => {
  const { doc, controller, status } = await startController();
  controller.stop();
  assert.equal(doc.listeners.length, 0);
  assert.equal(doc.videos.length, 0);
  assert.equal(status.state, "off");
});

test("stop releases the wake lock, and a request that settles after stop is released at once", async () => {
  const wakeLock = fakeWakeLock();
  const { controller, status } = await startController({ wakeLock });
  controller.stop();
  await flush();
  assert.equal(wakeLock.sentinels[0].released, true);
  assert.equal(status.state, "off");

  const slow = fakeWakeLock();
  slow.pending = true;
  const second = await startController({ wakeLock: slow });
  second.controller.stop();
  slow.resolvePending();
  await flush();
  assert.equal(slow.sentinels.length, 1);
  assert.equal(slow.sentinels[0].released, true, "released as soon as it arrived");
  assert.equal(second.status.state, "off", "a late result does not bring the state back");
});

test("a play() that settles after stop leaves the clip paused", async () => {
  const doc = fakeDocument({ playMode: "ok" });
  let finish;
  const original = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const video = original(tag);
    video.play = () => new Promise((resolve) => { finish = () => { video.paused = false; resolve(); }; });
    return video;
  };
  const { controller, status } = await startController({ doc });
  doc.tap("click");
  controller.stop();
  finish();
  await flush();
  assert.equal(doc.videos[0].paused, true);
  assert.equal(status.state, "off");
});

test("a tap that is refused with NotAllowedError is not the end: still waiting, still listening, no tip", async () => {
  const storage = fakeStorage();
  const doc = fakeDocument({ playMode: "reject" });
  const { status } = await startController({ doc, storage });
  doc.tap("touchend");
  await flush();
  assert.equal(status.state, "waiting");
  assert.equal(status.showTip, false);
  assert.equal(doc.gestureListenerCount(), 3, "it keeps listening");
  assert.equal(storage.data.size, 0, "the tip is not used up");

  doc.playMode = "gesture"; // the next real tap is accepted
  doc.tap("click");
  await flush();
  assert.equal(status.state, "video");
  assert.equal(doc.gestureListenerCount(), 0);
});

test("three refusals in a row, with nothing in between, is the failure: unavailable, one tip, nothing else tried", async () => {
  const storage = fakeStorage();
  const doc = fakeDocument({ playMode: "reject" });
  const { status, awake } = await startController({ doc, storage });
  assert.equal(awake.MAX_GESTURE_REFUSALS, 3);
  assert.equal(status.state, "waiting");
  assert.equal(status.showTip, false, "no failure before the first tap");
  await tapTimes(doc, 2);
  assert.equal(status.state, "waiting", "two refusals are not enough");
  assert.equal(status.showTip, false);
  await tapTimes(doc, 1);
  assert.equal(status.state, "unavailable");
  assert.equal(status.showTip, true);
  assert.equal(doc.gestureListenerCount(), 0, "it stops listening");
  assert.equal(storage.data.size, 1);
  assert.equal(awake.TIP_STORAGE_KEY.startsWith("cuescore."), true);
});

test("any other error from the tap's play() fails at once", async () => {
  for (const name of ["NotSupportedError", "AbortError", "Error"]) {
    const doc = fakeDocument({ playMode: "reject" });
    doc.rejectName = name;
    const { status } = await startController({ doc });
    doc.tap("touchend");
    await flush();
    assert.equal(status.state, "unavailable", name);
    assert.equal(status.showTip, true, name);
    assert.equal(doc.gestureListenerCount(), 0, name);
  }
});

test("the refusals are counted again after a clip has played, and after stop", async () => {
  const doc = fakeDocument({ playMode: "reject" });
  const { status, controller } = await startController({ doc });
  await tapTimes(doc, 2);
  doc.playMode = "ok";
  await tapTimes(doc, 1);
  assert.equal(status.state, "video");
  // Interrupted and refused on return: waiting again, with a fresh count.
  doc.videos[0].paused = true;
  doc.playMode = "reject";
  doc.setVisibility("visible");
  await flush();
  assert.equal(status.state, "waiting");
  await tapTimes(doc, 2);
  assert.equal(status.state, "waiting", "2 + 2 refusals would have been enough without the reset");
  controller.stop();
  controller.start();
  await flush();
  await tapTimes(doc, 2);
  assert.equal(status.state, "waiting", "stop cleared the count too");
  await tapTimes(doc, 1);
  assert.equal(status.state, "unavailable");
});

test("keydown for Escape, a modifier on its own, or Tab is not a tap; any other key is", async () => {
  const doc = fakeDocument();
  const { status } = await startController({ doc });
  for (const key of ["Escape", "Shift", "Control", "Alt", "Meta", "CapsLock", "Tab"]) {
    doc.tap("keydown", key);
    await flush();
    assert.equal(doc.videos.length, 0, `${key} does not create or play the clip`);
    assert.equal(status.state, "waiting", key);
    assert.equal(doc.gestureListenerCount(), 3, `${key} leaves the listeners in place`);
  }
  doc.tap("keydown", "a");
  await flush();
  assert.equal(doc.videos[0].playCalls, 1);
  assert.equal(status.state, "video");
});

test("the tip shows once per page session across mounts, also without a working sessionStorage", async () => {
  for (const throws of [false, true]) {
    const storage = fakeStorage({ throws });
    const loaded = await loadAwake();
    const first = await startController({ doc: fakeDocument({ playMode: "reject" }), storage, loaded });
    await tapTimes(first.doc, 3);
    assert.equal(first.status.showTip, true, `first failure, storage throws=${throws}`);
    first.controller.stop();

    const second = await startController({ doc: fakeDocument({ playMode: "reject" }), storage, loaded });
    await tapTimes(second.doc, 3);
    assert.equal(second.status.state, "unavailable");
    assert.equal(second.status.showTip, false, `second failure, storage throws=${throws}`);
  }
});

test("without a document there is nothing to try: unavailable", async () => {
  const { awake } = await loadAwake();
  const status = {};
  const controller = awake.createScreenAwake({ doc: null, wakeLock: null, storage: null, clipFallback: true }, (patch) => Object.assign(status, patch));
  controller.start();
  await flush();
  assert.equal(status.state, "unavailable");
});

test("a later mount resumes the page's clip without a tap, because the element was started by one", async () => {
  const loaded = await loadAwake();
  const doc = fakeDocument();
  const first = await startController({ doc, loaded });
  doc.tap("touchend");
  await flush();
  first.controller.stop();
  assert.equal(doc.videos[0].paused, true);

  const second = await startController({ doc, loaded });
  assert.equal(second.status.state, "video");
  assert.equal(doc.videos.length, 1, "one element for the whole page");
  assert.equal(doc.gestureListenerCount(), 0);
});

test("useScreenAwake: starts when mounted, stops when active turns false, and when unmounted", async () => {
  const runtime = createHookRuntime();
  const cleanups = [];
  const hooks = {
    ...runtime.hooks,
    useEffect(callback, deps) {
      return runtime.hooks.useEffect(() => {
        const cleanup = callback();
        const entry = { cleanup };
        cleanups.push(entry);
        return () => {
          cleanups.splice(cleanups.indexOf(entry), 1);
          cleanup?.();
        };
      }, deps);
    },
  };
  const doc = fakeDocument();
  const { awake } = await loadAwake({
    reactHooks: hooks,
    globals: { window: { isSecureContext: false }, document: doc, navigator: {}, sessionStorage: fakeStorage() },
  });
  let latest = null;
  const render = (active) => runtime.render(({ active: flag }) => { latest = awake.useScreenAwake(flag, "mobile"); }, { active });

  render(false);
  await flush();
  assert.equal(doc.listeners.length, 0, "inactive: nothing registered");
  assert.equal(latest.state, "off");

  render(true);
  await flush();
  render(true);
  assert.equal(latest.state, "waiting");
  assert.equal(doc.gestureListenerCount(), 3);

  doc.tap("touchend");
  await flush();
  render(true);
  assert.equal(latest.state, "video");
  const video = doc.videos[0];
  assert.equal(video.paused, false);

  render(false);
  await flush();
  render(false);
  assert.equal(video.paused, true, "deactivated: paused");
  assert.equal(doc.listeners.length, 0);
  assert.equal(latest.state, "off");

  render(true);
  await flush();
  render(true);
  assert.equal(latest.state, "video", "reactivated: the page's clip is resumed");
  assert.equal(video.paused, false);

  cleanups.slice().forEach((entry) => entry.cleanup?.()); // unmount
  assert.equal(video.paused, true, "unmounted: paused");
  assert.equal(doc.listeners.length, 0);
});

test("useScreenAwake exposes the tip and dismissTip clears it", async () => {
  const runtime = createHookRuntime();
  const doc = fakeDocument({ playMode: "reject" });
  const { awake } = await loadAwake({
    reactHooks: runtime.hooks,
    globals: { window: { isSecureContext: false }, document: doc, navigator: {}, sessionStorage: fakeStorage() },
  });
  let latest = null;
  const render = () => runtime.render(() => { latest = awake.useScreenAwake(true, "tablet"); }, {});
  render();
  await flush();
  render();
  await tapTimes(doc, 3, "touchend");
  render();
  assert.equal(latest.state, "unavailable");
  assert.equal(latest.showTip, true);
  latest.dismissTip();
  render();
  assert.equal(latest.showTip, false);
  assert.equal(latest.state, "unavailable");
});

test("PracticePlayer calls useScreenAwake once, suspended while YouTube plays, is about to, or loads", async () => {
  const player = await readFile(playerUrl, "utf8");
  assert.equal(player.match(/useScreenAwake\(/g).length, 1);
  assert.match(player, /const awake = useScreenAwake\(true, layoutMode, \{ suspended: youtubePlaying \|\| youtubeLoading \|\| youtubeWanted \}\);/);
  assert.ok(player.indexOf("const [youtubeWanted") < player.indexOf("useScreenAwake("), "its inputs are declared before the call");
  // The press sets the intent before playVideo(); the iframe's own reports keep it while playing or buffering and clear it otherwise.
  assert.match(player, /setYouTubeWanted\(true\);\s*youtubeRef\.current\?\.play\(\);/);
  assert.match(player, /if \(state === 1 \|\| state === 3\) setYouTubeWanted\(true\);\s*else if \(state === 0 \|\| state === 2 \|\| state === 5\) setYouTubeWanted\(false\);/);
  assert.match(player, /setYouTubeLoading\(false\);\s*setYouTubeWanted\(false\);\s*\};/, "an error clears it");
});

test("the YouTube section is marked data-awake-ignore, so its taps never arm the clip", async () => {
  const section = await readFile(new URL("../app/YouTubeSection.tsx", import.meta.url), "utf8");
  assert.match(section, /<section className="control-card youtube-section" aria-label="YouTube 伴奏" data-awake-ignore>/);
  const hook = await readFile(hookUrl, "utf8");
  assert.match(hook, /AWAKE_IGNORE_SELECTOR = "\[data-awake-ignore\]"/);
});

test("the tip is a dismissable .player-message outside the control panel, which is the closed drawer or the collapsed column", async () => {
  const player = await readFile(playerUrl, "utf8");
  const tip = await readFile(new URL("../app/ScreenAwakeTip.tsx", import.meta.url), "utf8");
  assert.equal(player.match(/awake\.showTip/g).length, 1, "rendered in one place");
  const shown = player.indexOf("awake.showTip");
  assert.ok(player.indexOf("</PlayerTopBar>") < shown, "after the top bar");
  assert.ok(shown < player.indexOf("<aside"), "before the aside, so never inside it");
  assert.match(player, /awake\.showTip && <ScreenAwakeTip onDismiss=\{awake\.dismissTip\} \/>/);
  assert.match(tip, /className="player-message awake-tip" role="status"/);
  assert.match(tip, /請把自動鎖定調長/);
  assert.match(tip, /<button type="button" onClick=\{onDismiss\}>知道了<\/button>/);
});
