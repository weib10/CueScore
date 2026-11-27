"use client";

import { forwardRef, useEffect, useImperativeHandle, useId, useRef } from "react";

type PlayerState = -1 | 0 | 1 | 2 | 3 | 5;

type YouTubePlayerApi = {
  cueVideoById(options: { videoId: string; startSeconds?: number }): void;
  cuePlaylist(options: { listType: "playlist"; list: string; index?: number; startSeconds?: number }): void;
  destroy(): void;
  getAvailablePlaybackRates(): number[] | undefined;
  getCurrentTime(): number;
  getDuration(): number;
  getPlaybackRate(): number;
  getPlayerState(): PlayerState;
  getPlaylist(): string[] | undefined;
  getVideoData(): { video_id?: string; title?: string } | undefined;
  pauseVideo(): void;
  playVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  setPlaybackRate(rate: number): void;
};

type YouTubeNamespace = {
  Player: new (elementOrId: string | HTMLElement, options: {
    width: string | number;
    height: string | number;
    videoId?: string;
    playerVars: Record<string, string | number>;
    events: {
      onReady(event: { target: YouTubePlayerApi }): void;
      onStateChange(event: { target: YouTubePlayerApi; data: PlayerState }): void;
      onPlaybackRateChange(event: { target: YouTubePlayerApi; data: number }): void;
      onError(event: { data: number }): void;
      onAutoplayBlocked(): void;
    };
  }) => YouTubePlayerApi;
  // The iframe API publishes this callback before every browser has finished
  // attaching Player (Safari can expose the global one turn early).
  ready?: (callback: () => void) => void;
};

declare global {
  interface Window {
    YT?: YouTubeNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YOUTUBE_API_SRC = "https://www.youtube.com/iframe_api";
const API_LOAD_TIMEOUT_MS = 15_000;

let apiPromise: Promise<YouTubeNamespace> | null = null;

function loadYouTubeApi(): Promise<YouTubeNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;

  let failed = false;
  const promise = new Promise<YouTubeNamespace>((resolve, reject) => {
    let settled = false;
    let timeoutId = 0;
    let scriptEl = document.querySelector<HTMLScriptElement>(`script[src="${YOUTUBE_API_SRC}"]`);
    const previousReady = window.onYouTubeIframeAPIReady;

    const cleanupListeners = () => {
      if (timeoutId) {
        window.clearTimeout(timeoutId);
        timeoutId = 0;
      }
      if (window.onYouTubeIframeAPIReady === handleApiReady) {
        window.onYouTubeIframeAPIReady = previousReady;
      }
      scriptEl?.removeEventListener("error", handleError);
    };

    const succeed = (yt: YouTubeNamespace) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(yt);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      failed = true;
      cleanupListeners();
      if (apiPromise === promise) apiPromise = null;
      scriptEl?.remove();
      scriptEl = null;
      reject(error);
    };

    const finish = () => {
      if (window.YT?.Player) succeed(window.YT);
      else fail(new Error("YouTube 播放器沒有正確載入"));
    };

    const handleApiReady = () => {
      try {
        previousReady?.();
      } catch {
        // Ignore third-party readiness callback failures.
      }
      // Use the API's own readiness queue instead of assuming the callback
      // and Player constructor become available in the same event turn.
      if (window.YT?.ready) window.YT.ready(finish);
      else window.setTimeout(finish, 0);
    };

    const handleError = () => {
      fail(new Error("無法連線到 YouTube"));
    };

    timeoutId = window.setTimeout(() => {
      fail(new Error("YouTube 載入逾時"));
    }, API_LOAD_TIMEOUT_MS);

    window.onYouTubeIframeAPIReady = handleApiReady;

    if (window.YT?.ready) {
      window.YT.ready(finish);
      return;
    }

    if (scriptEl) {
      scriptEl.addEventListener("error", handleError, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = YOUTUBE_API_SRC;
    script.async = true;
    script.referrerPolicy = "strict-origin-when-cross-origin";
    script.addEventListener("error", handleError, { once: true });
    scriptEl = script;
    document.head.appendChild(script);
  });

  apiPromise = failed ? null : promise;
  return promise;
}

function safeGetVideoData(target: unknown): { video_id?: string; title?: string } {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getVideoData !== "function") return {};
    const data = api.getVideoData();
    if (!data || typeof data !== "object") return {};
    return {
      video_id: typeof data.video_id === "string" ? data.video_id : undefined,
      title: typeof data.title === "string" ? data.title : undefined,
    };
  } catch {
    return {};
  }
}

function safeGetPlaylist(target: unknown): string[] {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getPlaylist !== "function") return [];
    const list = api.getPlaylist();
    if (!Array.isArray(list)) return [];
    return list.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

function safeGetAvailablePlaybackRates(target: unknown): number[] {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getAvailablePlaybackRates !== "function") return [1];
    const rates = api.getAvailablePlaybackRates();
    if (!Array.isArray(rates)) return [1];
    const valid = rates.filter((rate): rate is number => typeof rate === "number" && Number.isFinite(rate) && rate > 0);
    return valid.length ? valid : [1];
  } catch {
    return [1];
  }
}

function safeGetPlaybackRate(target: unknown, fallback = 1): number {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getPlaybackRate !== "function") return fallback;
    const rate = api.getPlaybackRate();
    return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : fallback;
  } catch {
    return fallback;
  }
}

function safeGetDuration(target: unknown): number {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getDuration !== "function") return 0;
    const duration = api.getDuration();
    return typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : 0;
  } catch {
    return 0;
  }
}

function safeGetCurrentTime(target: unknown): number {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.getCurrentTime !== "function") return 0;
    const seconds = api.getCurrentTime();
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

function safeSetPlaybackRate(target: unknown, rate: number): boolean {
  if (!Number.isFinite(rate) || rate <= 0) return false;
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (!api || typeof api.setPlaybackRate !== "function") return false;
    api.setPlaybackRate(rate);
    return true;
  } catch {
    return false;
  }
}

function safePlayVideo(target: unknown): void {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (api && typeof api.playVideo === "function") api.playVideo();
  } catch {
    // Ignore post-destroy or unready player errors.
  }
}

function safePauseVideo(target: unknown): void {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (api && typeof api.pauseVideo === "function") api.pauseVideo();
  } catch {
    // Ignore post-destroy or unready player errors.
  }
}

function safeSeekTo(target: unknown, seconds: number): void {
  if (!Number.isFinite(seconds)) return;
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (api && typeof api.seekTo === "function") api.seekTo(Math.max(0, seconds), true);
  } catch {
    // Ignore post-destroy or unready player errors.
  }
}

function safeDestroy(target: unknown): void {
  try {
    const api = target as Partial<YouTubePlayerApi> | null | undefined;
    if (api && typeof api.destroy === "function") api.destroy();
  } catch {
    // Ignore errors from destroying an already torn-down iframe.
  }
}

export type YouTubePlayerHandle = {
  currentTime(): number;
  duration(): number;
  pause(): void;
  play(): void;
  seek(seconds: number): void;
  setRate(rate: number): void;
};

type YouTubePlayerProps = {
  videoId: string;
  playlistId?: string | null;
  knownPlaylistVideoIds?: string[];
  startSeconds?: number;
  requestedRate?: number;
  onReady?: (details: { duration: number; rates: number[]; videoId: string; title: string }) => void;
  onTime?: (seconds: number, duration: number) => void;
  onState?: (state: PlayerState) => void;
  onRate?: (rate: number, availableRates: number[]) => void;
  onVideo?: (videoId: string, title: string) => void;
  onPlaylist?: (videoIds: string[], titles: Record<string, string>) => void;
  onError?: (code: number | "network" | "autoplay") => void;
};

export const YouTubePlayer = forwardRef<YouTubePlayerHandle, YouTubePlayerProps>(function YouTubePlayer({
  videoId,
  playlistId,
  knownPlaylistVideoIds = [],
  startSeconds = 0,
  requestedRate = 1,
  onReady,
  onTime,
  onState,
  onRate,
  onVideo,
  onPlaylist,
  onError,
}, forwardedRef) {
  const generatedId = useId();
  const elementId = `youtube-player-${generatedId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YouTubePlayerApi | null>(null);
  const sessionRef = useRef(0);
  const lastVideoRef = useRef("");
  const requestedRateRef = useRef(requestedRate);
  const startSecondsRef = useRef(startSeconds);
  const callbacksRef = useRef({ onReady, onTime, onState, onRate, onVideo, onPlaylist, onError });
  requestedRateRef.current = requestedRate;
  startSecondsRef.current = startSeconds;
  callbacksRef.current = { onReady, onTime, onState, onRate, onVideo, onPlaylist, onError };
  const effectivePlaylistOrderKey = playlistId ? knownPlaylistVideoIds.join(",") : "";

  useImperativeHandle(forwardedRef, () => ({
    currentTime: () => safeGetCurrentTime(playerRef.current),
    duration: () => safeGetDuration(playerRef.current),
    pause: () => safePauseVideo(playerRef.current),
    play: () => safePlayVideo(playerRef.current),
    seek: (seconds) => safeSeekTo(playerRef.current, seconds),
    setRate: (rate) => {
      const player = playerRef.current;
      if (!player) return;
      const rates = safeGetAvailablePlaybackRates(player);
      const desired = rates.includes(rate) ? rate : 1;
      safeSetPlaybackRate(player, desired);
    },
  }), []);

  useEffect(() => {
    if (!playlistId && !videoId) return;
    const session = ++sessionRef.current;
    let disposed = false;
    const isStale = () => disposed || session !== sessionRef.current;
    let pollTimer = 0;
    const timeoutIds = new Set<number>();
    let player: YouTubePlayerApi | null = null;
    let mountNode: HTMLDivElement | null = null;
    const container = containerRef.current;
    const playlistOrder = effectivePlaylistOrderKey ? effectivePlaylistOrderKey.split(",") : [];

    const scheduleTimeout = (fn: () => void, delayMs: number) => {
      const id = window.setTimeout(() => {
        timeoutIds.delete(id);
        if (isStale()) return;
        fn();
      }, delayMs);
      timeoutIds.add(id);
      return id;
    };

    const reportPlayerDetails = (target: YouTubePlayerApi) => {
      const data = safeGetVideoData(target);
      const currentVideoId = data.video_id || videoId;
      const title = data.title || "";
      if (currentVideoId) {
        const reportKey = `${currentVideoId}:${title}`;
        const shouldReport = title
          ? lastVideoRef.current !== reportKey
          : !lastVideoRef.current.startsWith(`${currentVideoId}:`);
        if (shouldReport) {
          lastVideoRef.current = reportKey;
          callbacksRef.current.onVideo?.(currentVideoId, title);
        }
      }
      const playlist = safeGetPlaylist(target);
      if (playlist.length) {
        callbacksRef.current.onPlaylist?.(
          playlist,
          currentVideoId && title ? { [currentVideoId]: title } : {},
        );
      }
      const rates = safeGetAvailablePlaybackRates(target);
      const desired = rates.includes(requestedRateRef.current) ? requestedRateRef.current : 1;
      const currentRate = safeGetPlaybackRate(target, desired);
      if (Math.abs(currentRate - desired) > 0.001) {
        if (safeSetPlaybackRate(target, desired)) {
          callbacksRef.current.onRate?.(desired, rates);
        } else {
          callbacksRef.current.onRate?.(currentRate, rates);
        }
      } else {
        callbacksRef.current.onRate?.(currentRate, rates);
      }
      return { currentVideoId, title, rates };
    };

    const retryPlaylistReport = (target: YouTubePlayerApi, remaining = 12) => {
      if (isStale() || !playlistId) return;
      const details = reportPlayerDetails(target);
      if (safeGetPlaylist(target).length || remaining <= 0) return;
      scheduleTimeout(() => retryPlaylistReport(target, remaining - 1), 350);
      return details;
    };

    void loadYouTubeApi().then((YT) => {
      if (isStale()) return;
      const targetContainer = containerRef.current ?? container;
      if (!targetContainer) return;
      while (targetContainer.firstChild) targetContainer.removeChild(targetContainer.firstChild);
      mountNode = document.createElement("div");
      mountNode.id = `${elementId}-mount`;
      mountNode.style.width = "100%";
      mountNode.style.height = "100%";
      targetContainer.appendChild(mountNode);

      const initialStart = Number.isFinite(startSecondsRef.current) && startSecondsRef.current > 0
        ? Math.floor(startSecondsRef.current)
        : 0;

      try {
        player = new YT.Player(mountNode, {
          width: "100%",
          height: "100%",
          // Safari treats an explicitly supplied `undefined` videoId as an
          // invalid player configuration.  A playlist-only first load must omit
          // the field entirely until YouTube tells us its first video ID.
          ...(playlistId || !videoId ? {} : { videoId }),
          playerVars: {
            autoplay: 0,
            controls: 1,
            playsinline: 1,
            rel: 0,
            origin: window.location.origin,
            ...(initialStart > 0 ? { start: initialStart } : {}),
            // Supplying the playlist at creation time is important when this is
            // a brand-new playlist: there is no selected video ID yet for the
            // first player instance to use.
            ...(playlistId ? {
              listType: "playlist",
              list: playlistId,
              index: Math.max(0, playlistOrder.indexOf(videoId)),
            } : {}),
          },
          events: {
            onReady: ({ target }) => {
              if (isStale()) return;
              playerRef.current = target;
              if (playlistId) {
                // YouTube publishes the playlist asynchronously.  Probe after
                // ready instead of relying on a single immediate callback.
                scheduleTimeout(() => retryPlaylistReport(target), 150);
              }
              const details = reportPlayerDetails(target);
              const duration = safeGetDuration(target);
              callbacksRef.current.onTime?.(safeGetCurrentTime(target), duration);
              callbacksRef.current.onReady?.({
                duration,
                rates: details.rates,
                videoId: details.currentVideoId,
                title: details.title,
              });
            },
            onStateChange: ({ target, data }) => {
              if (isStale()) return;
              reportPlayerDetails(target);
              callbacksRef.current.onTime?.(safeGetCurrentTime(target), safeGetDuration(target));
              if (data === 5 && playlistId) retryPlaylistReport(target, 4);
              callbacksRef.current.onState?.(data);
            },
            onPlaybackRateChange: ({ target, data }) => {
              if (isStale()) return;
              const rates = safeGetAvailablePlaybackRates(target);
              const rate = typeof data === "number" && Number.isFinite(data) && data > 0
                ? data
                : safeGetPlaybackRate(target, 1);
              callbacksRef.current.onRate?.(rate, rates);
            },
            onError: ({ data }) => {
              if (isStale()) return;
              callbacksRef.current.onError?.(data);
            },
            onAutoplayBlocked: () => {
              if (isStale()) return;
              callbacksRef.current.onError?.("autoplay");
            },
          },
        });
      } catch {
        if (!isStale()) callbacksRef.current.onError?.("network");
        return;
      }

      pollTimer = window.setInterval(() => {
        if (isStale() || !playerRef.current) return;
        callbacksRef.current.onTime?.(
          safeGetCurrentTime(playerRef.current),
          safeGetDuration(playerRef.current),
        );
      }, 100);
    }).catch(() => {
      if (!isStale()) callbacksRef.current.onError?.("network");
    });

    return () => {
      disposed = true;
      if (pollTimer) window.clearInterval(pollTimer);
      timeoutIds.forEach((timerId) => window.clearTimeout(timerId));
      timeoutIds.clear();
      lastVideoRef.current = "";
      if (playerRef.current === player) playerRef.current = null;
      safeDestroy(player);
      player = null;
      try {
        mountNode?.remove();
      } catch {
        // Ignore DOM teardown errors.
      }
      mountNode = null;
      if (container) {
        while (container.firstChild) container.removeChild(container.firstChild);
      }
    };
  }, [effectivePlaylistOrderKey, elementId, playlistId, videoId]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    const available = safeGetAvailablePlaybackRates(player);
    const desired = available.includes(requestedRate) ? requestedRate : 1;
    if (Math.abs(safeGetPlaybackRate(player, desired) - desired) > 0.001) {
      safeSetPlaybackRate(player, desired);
    }
  }, [requestedRate]);

  return <div ref={containerRef} className="youtube-frame" id={elementId} aria-label="YouTube 伴奏播放器" />;
});
