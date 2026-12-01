import { useCallback, useEffect, useRef, useState } from "react";
import { NOSLEEP_AUDIO_MP4_DATA_URI } from "./noSleepClip";
import type { LayoutMode } from "./useLayoutMode";

/**
 * Keeps the screen from auto-locking while the player is open (spec section 5.4).
 * Only the two ways that section lists, tried in this order:
 *   1. navigator.wakeLock.request("screen"), when the page is a secure context and the API exists;
 *   2. otherwise a short video that has a silent audio track, never inserted into the page.
 *      Browsers refuse to start media with sound by themselves, so it starts on the
 *      first tap (touchend, click or keydown) after the player opens.
 * When both fail nothing else is tried; the hook only offers a one-time tip to lengthen the auto-lock.
 * The clip is for the iPad and phone. In the desktop layout it is not used at all: a looping clip with sound
 * would show up in the browser's media controls and could take the hardware media keys. There only the wake lock
 * is tried (a secure context, such as 127.0.0.1 on the PC); without it the state is unavailable and nothing is shown:
 * the tip is for the iPad, which auto-locks, and a desktop would otherwise see it every session over the LAN.
 */

/**
 * off: not active. waiting: the clip is waiting for a tap. wakelock / video: holding the screen
 * awake that way. yielded: other media (the YouTube player) has the audio, so the clip stays stopped
 * and ignores taps until it is given back. unavailable: both ways failed.
 */
export type ScreenAwakeState = "off" | "waiting" | "wakelock" | "video" | "yielded" | "unavailable";

export type ScreenAwakeStatus = { state: ScreenAwakeState; showTip: boolean };

type WakeLockSentinelLike = { release: () => Promise<void> };
type WakeLockLike = { request: (type: "screen") => Promise<WakeLockSentinelLike> };
type VideoLike = {
  paused: boolean;
  loop: boolean;
  muted: boolean;
  volume: number;
  playsInline: boolean;
  src: string;
  setAttribute: (name: string, value: string) => void;
  play: () => Promise<void> | void;
  pause: () => void;
  addEventListener: (type: "pause", listener: () => void) => void;
  removeEventListener: (type: "pause", listener: () => void) => void;
};
type DocumentLike = {
  visibilityState?: string;
  createElement: (tag: "video") => VideoLike;
  addEventListener: (type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) => void;
};

/** What the controller needs from the browser; tests pass fakes. */
export type ScreenAwakeEnv = {
  doc: DocumentLike | null;
  wakeLock: WakeLockLike | null;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  /** Whether the clip may be used when there is no wake lock (the iPad and phone layouts, not the desktop's). */
  clipFallback: boolean;
};

export const TIP_STORAGE_KEY = "cuescore.screenAwakeTipShown";
/** The taps that count as a user gesture for starting media on iOS (pointerdown does not for touch). */
export const GESTURE_EVENTS = ["touchend", "click", "keydown"] as const;
/** A tap on something inside an element with this attribute never starts the clip: it is about to start other media. */
export const AWAKE_IGNORE_SELECTOR = "[data-awake-ignore]";
/**
 * Keys that never grant user activation, so a keydown for one of them must not start (or fail) the clip:
 * Escape, the modifiers on their own, and Tab, which only moves the focus.
 */
export const NON_ACTIVATING_KEYS: ReadonlySet<string> = new Set(["Escape", "Shift", "Control", "Alt", "Meta", "CapsLock", "Tab"]);
/**
 * How many taps in a row the browser may refuse (NotAllowedError) before the clip is given up. A touchend that ended a
 * scroll, or a key that is not an activation, is refused too; one refusal says little. One physical tap fires
 * touchend and then click, so three refusals is about two real taps, a fast enough answer for a tip the person is waiting for.
 */
export const MAX_GESTURE_REFUSALS = 3;

const CAPTURE = { capture: true } as const;

/** One clip for the whole page: an element that was started by a tap may be resumed later without one. */
let sharedVideo: VideoLike | null = null;
let tipShownInMemory = false;

function ensureVideo(doc: DocumentLike): VideoLike | null {
  if (sharedVideo) return sharedVideo;
  try {
    const video = doc.createElement("video");
    video.setAttribute("title", "No Sleep");
    video.setAttribute("playsinline", "");
    video.playsInline = true;
    video.loop = true;
    video.muted = false;
    video.volume = 1;
    video.src = NOSLEEP_AUDIO_MP4_DATA_URI;
    sharedVideo = video;
  } catch {
    sharedVideo = null;
  }
  return sharedVideo;
}

/** True the first time in this page session only; sessionStorage may be missing or throw (private mode). */
function claimTip(storage: ScreenAwakeEnv["storage"]): boolean {
  try {
    if (storage) {
      if (storage.getItem(TIP_STORAGE_KEY)) return false;
      storage.setItem(TIP_STORAGE_KEY, "1");
      return true;
    }
  } catch {
    // Fall through to the in-memory flag.
  }
  if (tipShownInMemory) return false;
  tipShownInMemory = true;
  return true;
}

export type ScreenAwakeController = {
  start: () => void;
  stop: () => void;
  /** Start the clip from a user gesture; a no-op unless it is waiting for one. */
  arm: () => void;
  /**
   * Other media (the YouTube player) is playing or about to: the clip yields, pausing itself and ignoring taps,
   * until this is called with false, when it tries once to play again without a tap. The wake lock is not affected.
   */
  setSuspended: (suspended: boolean) => void;
};

export function createScreenAwake(env: ScreenAwakeEnv, emit: (patch: Partial<ScreenAwakeStatus>) => void): ScreenAwakeController {
  let running = false;
  let current: ScreenAwakeState = "off";
  let session = 0; // bumped by stop(), so async results of an earlier run are dropped
  let ticket = 0; // bumped by every acquire(), so only the newest wake-lock request counts
  let sentinel: WakeLockSentinelLike | null = null;
  let listening = false;
  let starting = false;
  let refusals = 0; // consecutive NotAllowedError refusals of a tap's play()
  let suspended = false; // other media has the audio: the clip stays stopped
  let watched: VideoLike | null = null; // the clip whose pause event is being listened to

  const set = (state: ScreenAwakeState) => {
    current = state;
    if (state === "video") watchClip();
    else unwatchClip();
    emit({ state });
  };

  const dropSentinel = () => {
    const old = sentinel;
    sentinel = null;
    if (!old) return;
    try {
      void Promise.resolve(old.release()).catch(() => undefined);
    } catch {
      // Ignore release errors.
    }
  };

  function onGesture(event: unknown) {
    const { type, key, target } = (event ?? {}) as { type?: string; key?: string; target?: { closest?: (selector: string) => unknown } | null };
    if (type === "keydown" && key !== undefined && NON_ACTIVATING_KEYS.has(key)) return;
    if (target?.closest?.(AWAKE_IGNORE_SELECTOR)) return;
    arm();
  }

  function listen() {
    if (listening || !env.doc) return;
    listening = true;
    for (const type of GESTURE_EVENTS) env.doc.addEventListener(type, onGesture, CAPTURE);
  }

  function unlisten() {
    if (!listening || !env.doc) return;
    listening = false;
    for (const type of GESTURE_EVENTS) env.doc.removeEventListener(type, onGesture, CAPTURE);
  }

  function watchClip() {
    if (watched || !sharedVideo) return;
    watched = sharedVideo;
    watched.addEventListener("pause", onClipPause);
  }

  function unwatchClip() {
    const video = watched;
    watched = null;
    video?.removeEventListener("pause", onClipPause);
  }

  /**
   * The system paused the clip while the page is showing: iOS allows one audible media session, so another media
   * element, such as the YouTube player, has taken the audio (or a call or an alarm interrupted it). Do not play it
   * again: that would take the audio back from the other player. Wait for the next tap instead, with no tip;
   * while the other media plays, setSuspended(true) keeps that tap from starting the clip.
   * Not for pauses we cause: stop() clears running and takes this listener off first, a yield takes it off too, and
   * a pause that was already queued when the clip started again finds video.paused false. A hidden page is
   * onVisibility's to resume.
   */
  function onClipPause() {
    const video = watched;
    if (!running || current !== "video" || !video || !video.paused || starting) return;
    if (env.doc?.visibilityState !== "visible") return;
    listen();
    set("waiting");
  }

  /** Other media starts: stop the clip ourselves, so we do not wait for iOS to pause it, and stop listening for taps. */
  function yieldClip() {
    if (current !== "video" && current !== "waiting") return;
    unwatchClip();
    unlisten();
    try { if (sharedVideo && !sharedVideo.paused) sharedVideo.pause(); } catch { /* ignore */ }
    set("yielded");
  }

  /** Other media stopped: one play() without a tap (an element that has played may be allowed); refused, wait for a tap. */
  function resumeAfterYield() {
    if (current !== "yielded" || !env.doc || !env.clipFallback) return;
    if (sharedVideo) {
      playClip(sharedVideo, false);
      return;
    }
    listen();
    set("waiting");
  }

  /** Both ways failed. The tip is offered (once) only where the clip was a way to try: not in the desktop layout. */
  function fail() {
    unwatchClip();
    unlisten();
    current = "unavailable";
    if (env.clipFallback) emit({ state: "unavailable", showTip: claimTip(env.storage) });
    else emit({ state: "unavailable" });
  }

  /** play() is called straight from the listener, with nothing awaited before it. */
  function playClip(video: VideoLike, fromGesture: boolean) {
    if (starting) return;
    starting = true;
    const mySession = session;
    let result: Promise<void>;
    try {
      result = Promise.resolve(video.play());
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(() => {
      starting = false;
      refusals = 0;
      if (!running || mySession !== session || suspended) {
        try { video.pause(); } catch { /* ignore */ }
        return;
      }
      unlisten();
      set("video");
    }, (reason: unknown) => {
      starting = false;
      if (!running || mySession !== session || suspended) return;
      if (!fromGesture) {
        listen();
        set("waiting");
        return;
      }
      // A tap that was refused: with NotAllowedError (the tap was not an activation after all, or the browser
      // is not ready) stay waiting and keep listening, until it has happened MAX_GESTURE_REFUSALS times.
      // Any other error means the clip itself cannot play: give up at once.
      const refused = (reason as { name?: string } | null)?.name === "NotAllowedError";
      if (refused && (refusals += 1) < MAX_GESTURE_REFUSALS) {
        if (current === "yielded") {
          // The yield ended while this tap's play() was under way.
          listen();
          set("waiting");
        }
        return;
      }
      fail();
    });
  }

  function arm() {
    if (!running || starting || suspended || current !== "waiting" || !env.doc || !env.clipFallback) return;
    const video = ensureVideo(env.doc);
    if (!video) {
      fail();
      return;
    }
    playClip(video, true);
  }

  /** The clip path: resume the page's clip if a tap already started it, else wait for the first tap. */
  function startClipPath() {
    if (!env.doc || !env.clipFallback) {
      fail();
      return;
    }
    if (suspended) {
      set("yielded");
      return;
    }
    if (sharedVideo) {
      playClip(sharedVideo, false);
      return;
    }
    listen();
    set("waiting");
  }

  async function acquire() {
    const mine = (ticket += 1);
    const mySession = session;
    if (env.wakeLock) {
      try {
        const next = await env.wakeLock.request("screen");
        if (!running || mySession !== session || mine !== ticket) {
          try { void Promise.resolve(next.release()).catch(() => undefined); } catch { /* ignore */ }
          return;
        }
        dropSentinel();
        sentinel = next;
        unlisten();
        set("wakelock");
        return;
      } catch {
        if (!running || mySession !== session || mine !== ticket) return;
      }
    }
    startClipPath();
  }

  function onVisibility() {
    if (!running || !env.doc || env.doc.visibilityState !== "visible") return;
    if (current === "wakelock") {
      // The system drops the lock while the page is hidden: ask again.
      dropSentinel();
      void acquire();
    } else if (current === "video" && sharedVideo?.paused) {
      playClip(sharedVideo, false);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      env.doc?.addEventListener("visibilitychange", onVisibility);
      void acquire();
    },
    stop() {
      if (!running) return;
      running = false;
      session += 1;
      starting = false;
      refusals = 0;
      env.doc?.removeEventListener("visibilitychange", onVisibility);
      unlisten();
      try { sharedVideo?.pause(); } catch { /* ignore */ }
      dropSentinel();
      set("off");
    },
    arm,
    setSuspended(next) {
      if (suspended === next) return;
      suspended = next;
      if (!running) return;
      if (next) yieldClip();
      else resumeAfterYield();
    },
  };
}

function browserEnv(clipFallback: boolean): ScreenAwakeEnv {
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { wakeLock?: WakeLockLike }) : null;
  const secure = typeof window !== "undefined" && window.isSecureContext === true;
  let storage: ScreenAwakeEnv["storage"] = null;
  try {
    storage = typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    storage = null;
  }
  return {
    doc: typeof document !== "undefined" ? (document as unknown as DocumentLike) : null,
    wakeLock: secure && nav?.wakeLock && typeof nav.wakeLock.request === "function" ? nav.wakeLock : null,
    storage,
    clipFallback,
  };
}

export type ScreenAwake = ScreenAwakeStatus & {
  /** Start the clip from a user gesture (the hook also listens for the first tap itself). */
  arm: () => void;
  dismissTip: () => void;
};

/**
 * Hold the screen awake while `active` is true. Call it once in the player screen; on the iPad and phone
 * layouts the first tap after it opens starts the clip when the wake lock is not available. The desktop
 * layout never uses the clip. Only whether the layout may use the clip matters, not which layout it is, so
 * rotating between the iPad and phone layouts leaves a running clip alone; crossing to or from the desktop
 * layout starts over cleanly (the old controller stops, the new one starts).
 * `suspended` is true while other media (the YouTube player) is playing or about to: the clip yields to it
 * (see ScreenAwakeController.setSuspended) without the controller being restarted.
 */
export function useScreenAwake(active: boolean, layout: LayoutMode, options: { suspended?: boolean } = {}): ScreenAwake {
  const [status, setStatus] = useState<ScreenAwakeStatus>({ state: "off", showTip: false });
  const controllerRef = useRef<ScreenAwakeController | null>(null);
  const clipFallback = layout !== "desktop";
  const suspended = Boolean(options.suspended);
  const suspendedRef = useRef(suspended);

  // Declared before the controller's effect: a controller made in the same commit starts with the current value.
  useEffect(() => {
    suspendedRef.current = suspended;
    controllerRef.current?.setSuspended(suspended);
  }, [suspended]);

  useEffect(() => {
    if (!active) return undefined;
    const controller = createScreenAwake(browserEnv(clipFallback), (patch) => setStatus((previous) => ({ ...previous, ...patch })));
    controllerRef.current = controller;
    controller.setSuspended(suspendedRef.current);
    controller.start();
    return () => {
      controllerRef.current = null;
      controller.stop();
    };
  }, [active, clipFallback]);

  const arm = useCallback(() => controllerRef.current?.arm(), []);
  const dismissTip = useCallback(() => setStatus((previous) => ({ ...previous, showTip: false })), []);

  return { ...status, arm, dismissTip };
}
