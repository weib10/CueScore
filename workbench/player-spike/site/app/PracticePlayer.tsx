"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { getSharedAudioEngine, type PracticeAudioEngine } from "./audioEngine";
import { IndependentMetronome } from "./IndependentMetronome";
import { IndependentMetronomeAudio, scoreMetronomePattern, type MetronomeSettings } from "./metronome";
import { ThemeSwitch } from "./ThemeSwitch";
import { PdfScore } from "./PdfScore";
import { RecognizedScore } from "./RecognizedScore";
import { TotalScoreReview } from "./TotalScoreReview";
import {
  normalizePracticeStatus,
  PRACTICE_STATUS_OPTIONS,
  practiceStatusLabel,
  type PracticeStatus,
} from "./practiceStatus";
import {
  backgroundEvents,
  clarinetEvents,
  measureRects,
  metronomeEvents,
  testSong,
  timeline,
  type MeasureOccurrence,
  type MeasureRect,
  type NoteEvent,
  type TempoPoint,
} from "./testSong";
import { YouTubePlayer, type YouTubePlayerHandle } from "./YouTubePlayer";
import {
  emptyYouTubeLibrary,
  orderedYouTubeVideoIds,
  type YouTubeLibrary,
} from "./youtubeTypes";

export type PracticeSongData = {
  song: {
    songId: string;
    title: string;
    subtitle: string;
    bpm: number;
    scoreTempoAvailable?: boolean;
    totalBeats: number;
    tempoMap?: TempoPoint[];
    pdfUrl: string;
    totalPdfUrl?: string;
    pageUrls?: string[];
    musicXml?: string;
    practiceStatus?: PracticeStatus;
    hasBackground?: boolean;
    backgroundStatus?: string;
  };
  timeline: MeasureOccurrence[];
  measureRects: MeasureRect[];
  clarinetEvents: NoteEvent[];
  backgroundEvents: NoteEvent[];
  metronomeEvents: NoteEvent[];
};

type PracticePlayerProps = {
  data?: PracticeSongData;
  onBack?: () => void;
  canManageLibrary?: boolean;
  practiceStatus?: PracticeStatus;
  savingPracticeStatus?: boolean;
  onPracticeStatusChange?: (status: PracticeStatus) => Promise<void> | void;
  youtubeLibrary?: YouTubeLibrary;
  selectedVideoId?: string | null;
  onSelectVideo?: (videoId: string | null) => void;
  onYouTubeAction?: (action: string, payload: Record<string, unknown>) => Promise<YouTubeLibrary>;
};

const defaultSongData: PracticeSongData = {
  song: { ...testSong, hasBackground: true, practiceStatus: "practicing" },
  timeline,
  measureRects,
  clarinetEvents,
  backgroundEvents,
  metronomeEvents,
};

const settingsVersion = 5;
const defaultBackgroundVolume = .7;
const minimumPlaybackBpm = 30;
const maximumPlaybackBpm = 240;
const emptyLibrary = emptyYouTubeLibrary();
const metronomeSoundKey = "independent-metronome-sound";
const youtubePauseUnconfirmed = Symbol("youtubePauseUnconfirmed");

function readMetronomeSound() {
  try {
    const stored = JSON.parse(localStorage.getItem(metronomeSoundKey) ?? "null");
    return {
      volume: typeof stored?.volume === "number" && stored.volume >= 0 && stored.volume <= 1 ? stored.volume : .6,
      accent: typeof stored?.accent === "boolean" ? stored.accent : true,
    };
  } catch {
    return { volume: .6, accent: true };
  }
}

const boundedPlaybackBpm = (value: number, fallback: number): number => {
  const rounded = Math.round(Number.isFinite(value) ? value : fallback);
  return Math.max(minimumPlaybackBpm, Math.min(maximumPlaybackBpm, rounded));
};

const formatSeconds = (seconds: number): string => {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${String(Math.floor(safe % 60)).padStart(2, "0")}`;
};

const beatToScoreSeconds = (beat: number, tempoMap: TempoPoint[] | undefined, fallbackBpm: number): number => {
  const target = Math.max(0, Number.isFinite(beat) ? beat : 0);
  const fallback = Number.isFinite(fallbackBpm) && fallbackBpm > 0 ? fallbackBpm : 76;
  const sorted = (tempoMap ?? [])
    .filter((point) => Number.isFinite(point.beat) && point.beat >= 0 && Number.isFinite(point.bpm) && point.bpm > 0)
    .sort((left, right) => left.beat - right.beat);
  const points: TempoPoint[] = [];
  for (const point of sorted) {
    const previous = points[points.length - 1];
    if (previous && Math.abs(previous.beat - point.beat) < .0001) {
      previous.bpm = point.bpm;
    } else if (!previous || Math.abs(previous.bpm - point.bpm) > .0001) {
      points.push({ beat: point.beat, bpm: point.bpm });
    }
  }
  if (!points.length || points[0].beat > 0) points.unshift({ beat: 0, bpm: fallback });
  let seconds = 0;
  let cursorBeat = 0;
  let bpm = points[0].bpm;
  for (let index = 1; index < points.length; index += 1) {
    const next = points[index];
    if (next.beat >= target) break;
    seconds += Math.max(0, next.beat - cursorBeat) * 60 / bpm;
    cursorBeat = next.beat;
    bpm = next.bpm;
  }
  return seconds + Math.max(0, target - cursorBeat) * 60 / bpm;
};

const youtubeErrorText = (code: number | "network" | "autoplay"): string => {
  if (code === "network") return "目前無法連線到 YouTube，PDF 仍可使用";
  if (code === "autoplay") return "請直接點一次 YouTube 播放按鈕啟動聲音";
  if (code === 100) return "影片已移除或設為私人影片";
  if (code === 101 || code === 150) return "影片擁有者不允許嵌入播放";
  if (code === 153) return "YouTube 無法確認播放器來源，請重新整理後再試";
  return "這支 YouTube 影片目前無法播放";
};

export function PracticePlayer({
  data = defaultSongData,
  onBack,
  canManageLibrary = false,
  practiceStatus,
  savingPracticeStatus = false,
  onPracticeStatusChange,
  youtubeLibrary = emptyLibrary,
  selectedVideoId = null,
  onSelectVideo,
  onYouTubeAction,
}: PracticePlayerProps) {
  const { song, timeline, measureRects, clarinetEvents, backgroundEvents, metronomeEvents } = data;
  const idPrefix = useId();
  const activePracticeStatus = normalizePracticeStatus(practiceStatus ?? song.practiceStatus);
  const hasRecognizedScore = Boolean(song.musicXml?.trim());
  const allEvents = useMemo(
    () => [...clarinetEvents, ...backgroundEvents, ...metronomeEvents],
    [clarinetEvents, backgroundEvents, metronomeEvents],
  );
  const engineRef = useRef<PracticeAudioEngine | null>(null);
  const youtubeRef = useRef<YouTubePlayerHandle | null>(null);
  const frameRef = useRef<number | null>(null);
  const localPlayingRef = useRef(false);
  const youtubePlayingRef = useRef(false);
  const beatRef = useRef(0);
  const loopRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const speedRef = useRef(1);
  const playlistSyncRef = useRef("");
  const audioLoadingRef = useRef(false);
  const pendingPlayRef = useRef(false);
  const scorePlayRequest = useRef(0);
  const youtubeLoadingRef = useRef(false);
  const youtubeMayPlayRef = useRef(false);
  const confirmVideoPause = useRef<((confirmed: boolean) => void) | null>(null);
  const metronomeButtonRef = useRef<HTMLButtonElement>(null);
  const metronomeAudioRef = useRef<IndependentMetronomeAudio | null>(null);
  const metronomeRequest = useRef(0);
  const metronomeActiveRef = useRef(false);
  const metronomeSettingsRef = useRef<MetronomeSettings | null>(null);
  const lastClarinetVolumeRef = useRef(1);
  const lastBackgroundVolumeRef = useRef(defaultBackgroundVolume);

  const allVideoIds = useMemo(() => orderedYouTubeVideoIds(youtubeLibrary), [youtubeLibrary]);
  const scoreVideoIds = useMemo(() => allVideoIds.filter((videoId) => (
    youtubeLibrary.videos[videoId]?.songId === song.songId
  )), [allVideoIds, song.songId, youtubeLibrary.videos]);
  const activeVideoId = selectedVideoId && scoreVideoIds.includes(selectedVideoId)
    ? selectedVideoId
    : null;
  const videoConfig = activeVideoId ? youtubeLibrary.videos[activeVideoId] : undefined;
  const youtubeAvailable = scoreVideoIds.length > 0;
  const playlistNeedsDiscovery = Boolean(
    canManageLibrary && youtubeLibrary.playlist && !youtubeLibrary.playlistVideoIds.length,
  );

  const [localPlaying, setLocalPlaying] = useState(false);
  const [youtubePlaying, setYouTubePlaying] = useState(false);
  const [currentBeat, setCurrentBeat] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [clarinetVolume, setClarinetVolume] = useState(1);
  const [backgroundVolume, setBackgroundVolume] = useState(defaultBackgroundVolume);
  const [metronomeOn, setMetronomeOn] = useState(false);
  const [metronomeSession, setMetronomeSession] = useState<{ songId: string; settings: MetronomeSettings } | null>(null);
  const [metronomeOpen, setMetronomeOpen] = useState(false);
  const [metronomeBeat, setMetronomeBeat] = useState(-1);
  const [metronomeStatus, setMetronomeStatus] = useState<"stopped" | "starting" | "playing">("stopped");
  const [metronomeError, setMetronomeError] = useState("");
  const [loopStart, setLoopStart] = useState<number | null>(null);
  const [loopEnd, setLoopEnd] = useState<number | null>(null);
  const [displayMode, setDisplayMode] = useState<"page" | "continuous">("page");
  const [scoreView, setScoreView] = useState<"real" | "recognized">("real");
  const [showTotalScore, setShowTotalScore] = useState(false);
  const [audioReady, setAudioReady] = useState(false);
  const [audioLoading, setAudioLoading] = useState(false);
  const [pendingPlay, setPendingPlay] = useState(false);
  const [youtubeLoading, setYouTubeLoading] = useState(false);
  const [youtubeTime, setYouTubeTime] = useState(0);
  const [youtubeDuration, setYouTubeDuration] = useState(0);
  const [youtubeRates, setYouTubeRates] = useState<number[]>([1]);
  const [youtubeRate, setYouTubeRate] = useState(1);
  const [youtubeError, setYouTubeError] = useState("");
  const [youtubeNotice, setYouTubeNotice] = useState("");
  const [practiceStatusError, setPracticeStatusError] = useState("");
  const [youtubeSourceUrl, setYouTubeSourceUrl] = useState("");
  const [liveVideoTitle, setLiveVideoTitle] = useState("");
  const [youtubeQuery, setYouTubeQuery] = useState("");
  const [pairingQuery, setPairingQuery] = useState("");
  const [pairingVideoId, setPairingVideoId] = useState("");
  const [youtubeTitlesLoading, setYouTubeTitlesLoading] = useState(false);
  const [savingSetup, setSavingSetup] = useState(false);
  const [savingPairing, setSavingPairing] = useState(false);
  const [unbindingVideo, setUnbindingVideo] = useState(false);
  const [youtubeOpenOverride, setYoutubeOpenOverride] = useState<boolean | null>(null);
  const [showPairingForm, setShowPairingForm] = useState(false);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const playbackBpm = boundedPlaybackBpm(song.bpm * speed, song.bpm);
  const displayedVideoTitle = liveVideoTitle || videoConfig?.title || "";
  const matchingVideoIds = useMemo(() => {
    const query = youtubeQuery.trim().toLocaleLowerCase();
    if (!query) return scoreVideoIds;
    return scoreVideoIds.filter((videoId) => {
      const title = youtubeLibrary.videos[videoId]?.title ?? "";
      return title.toLocaleLowerCase().includes(query) || videoId.toLocaleLowerCase().includes(query);
    });
  }, [scoreVideoIds, youtubeLibrary.videos, youtubeQuery]);
  const visibleVideoIds = activeVideoId && !matchingVideoIds.includes(activeVideoId)
    ? [activeVideoId, ...matchingVideoIds]
    : matchingVideoIds;
  const hasUnpairedVideos = useMemo(
    () => allVideoIds.some((videoId) => !youtubeLibrary.videos[videoId]?.songId),
    [allVideoIds, youtubeLibrary.videos],
  );
  const youtubeOpen = youtubeOpenOverride ?? (youtubeAvailable || (canManageLibrary && hasUnpairedVideos));
  const knownPageCount = song.pageUrls?.length
    ? song.pageUrls.length
    : /\.(png|jpe?g|webp)$/i.test(song.pdfUrl) ? 1 : pdfPageCount;
  const unpairedVideoIds = useMemo(() => {
    const query = pairingQuery.trim().toLocaleLowerCase();
    return allVideoIds.filter((videoId) => {
      const video = youtubeLibrary.videos[videoId];
      if (video?.songId) return false;
      const title = video?.title ?? "";
      return !query || title.toLocaleLowerCase().includes(query) || videoId.toLocaleLowerCase().includes(query);
    });
  }, [allVideoIds, pairingQuery, youtubeLibrary.videos]);
  const effectivePairingVideoId = unpairedVideoIds.includes(pairingVideoId) ? pairingVideoId : "";

  const occurrenceAt = useCallback((beat: number) => (
    timeline.find((item) => beat >= item.startBeat && beat < item.endBeat)
    ?? timeline[timeline.length - 1]
    ?? { occurrenceId: "none", printedMeasureId: "none", printedNumber: 0, startBeat: 0, endBeat: 1, pass: 1 }
  ), [timeline]);
  const currentOccurrence = occurrenceAt(currentBeat);
  const independentVisible = metronomeOpen && metronomeSession?.songId === song.songId;
  const currentOccurrenceIndex = Math.max(0, timeline.findIndex((item) => item.occurrenceId === currentOccurrence.occurrenceId));
  const currentRect = measureRects.find((measure) => (
    (measure.printedMeasureIds ?? [measure.printedMeasureId]).includes(currentOccurrence.printedMeasureId)
  ));
  const printedIdsInRect = new Set(currentRect?.printedMeasureIds ?? [currentOccurrence.printedMeasureId]);
  let rectStartIndex = currentOccurrenceIndex;
  let rectEndIndex = currentOccurrenceIndex;
  while (rectStartIndex > 0 && printedIdsInRect.has(timeline[rectStartIndex - 1].printedMeasureId)) rectStartIndex -= 1;
  while (rectEndIndex + 1 < timeline.length && printedIdsInRect.has(timeline[rectEndIndex + 1].printedMeasureId)) rectEndIndex += 1;
  const rectStartBeat = timeline[rectStartIndex]?.startBeat ?? currentOccurrence.startBeat;
  const rectEndBeat = timeline[rectEndIndex]?.endBeat ?? currentOccurrence.endBeat;
  const measureProgress = (currentBeat - rectStartBeat) / Math.max(.001, rectEndBeat - rectStartBeat);
  const automaticLead = useMemo(() => {
    const emphasized = backgroundEvents.filter((event) => (
      (event.ensembleGain ?? 1) > 1.01
      && event.startBeat < currentOccurrence.endBeat
      && event.startBeat + event.durationBeats > currentOccurrence.startBeat
    ));
    return emphasized.find((event) => event.startBeat >= currentOccurrence.startBeat)?.partName
      ?? emphasized[emphasized.length - 1]?.partName
      ?? null;
  }, [backgroundEvents, currentOccurrence]);

  const saveSettings = useCallback((next?: Partial<{
    speed: number; playbackBpm: number; clarinetVolume: number; backgroundVolume: number;
    metronomeOn: boolean; displayMode: "page" | "continuous";
  }>) => {
    const value = { version: settingsVersion, speed, playbackBpm, clarinetVolume, backgroundVolume, metronomeOn, displayMode, ...next };
    localStorage.setItem(`practice-settings:${song.songId}`, JSON.stringify(value));
  }, [speed, playbackBpm, clarinetVolume, backgroundVolume, metronomeOn, displayMode, song.songId]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(`practice-settings:${song.songId}`);
      if (!stored) {
        setSpeed(1);
        speedRef.current = 1;
        return;
      }
      const value = JSON.parse(stored);
      const savedBpm = typeof value.playbackBpm === "number"
        ? value.playbackBpm
        : typeof value.speed === "number" ? song.bpm * value.speed : song.bpm;
      const nextSpeed = boundedPlaybackBpm(savedBpm, song.bpm) / Math.max(1, song.bpm);
      setSpeed(nextSpeed);
      speedRef.current = nextSpeed;
      if (typeof value.clarinetVolume === "number") {
        setClarinetVolume(value.clarinetVolume);
        if (value.clarinetVolume > 0) lastClarinetVolumeRef.current = value.clarinetVolume;
      }
      if (typeof value.backgroundVolume === "number") {
        setBackgroundVolume(value.backgroundVolume);
        if (value.backgroundVolume > 0) lastBackgroundVolumeRef.current = value.backgroundVolume;
      }
      if (typeof value.metronomeOn === "boolean") setMetronomeOn(value.metronomeOn);
      if (value.displayMode === "page" || value.displayMode === "continuous") setDisplayMode(value.displayMode);
    } catch { /* ignore device-local settings from an older build */ }
  }, [song.bpm, song.songId]);

  useEffect(() => {
    setScoreView("real");
    setPracticeStatusError("");
    setYoutubeOpenOverride(null);
    setShowPairingForm(false);
    setPdfPageCount(0);
  }, [song.songId, song.pdfUrl]);

  useEffect(() => {
    const stored = activeVideoId ? Number(localStorage.getItem(`youtube-rate:${activeVideoId}`)) : 1;
    const next = Number.isFinite(stored) && stored > 0 ? stored : 1;
    setYouTubeRate(next);
  }, [activeVideoId]);

  useEffect(() => {
    setLiveVideoTitle("");
    setYouTubeTime(0);
    setYouTubeDuration(0);
    setYouTubeError("");
    youtubePlayingRef.current = false;
    setYouTubePlaying(false);
  }, [activeVideoId]);

  useEffect(() => {
    if (!youtubeOpen || !activeVideoId) {
      youtubePlayingRef.current = false;
      setYouTubePlaying(false);
      setYouTubeLoading(false);
      return;
    }
    // The iframe ignores playVideo() until it reports ready, so the transport
    // stays visibly busy instead of swallowing taps.
    setYouTubeLoading(true);
  }, [activeVideoId, youtubeOpen]);

  useEffect(() => () => {
    youtubeMayPlayRef.current = false;
    confirmVideoPause.current?.(true);
  }, [activeVideoId, youtubeOpen]);

  useEffect(() => {
    if (!youtubeOpen || !activeVideoId || !youtubeLoading) return;
    const timeoutId = window.setTimeout(() => {
      setYouTubeLoading(false);
      setYouTubeError((prev) => prev || "YouTube 影片載入逾時，請確認網路連線或稍後再試");
    }, 15_000);
    return () => window.clearTimeout(timeoutId);
  }, [activeVideoId, youtubeLoading, youtubeOpen]);

  const ensureEngine = useCallback(async () => {
    const engine = getSharedAudioEngine();
    engineRef.current = engine;
    // Only the first preparation downloads megabytes of samples.  Later calls
    // (seek, tempo change) resolve immediately and must not flash a spinner.
    const downloading = !engine.isPrepared(allEvents);
    if (downloading) { audioLoadingRef.current = true; setAudioLoading(true); }
    try {
      await engine.prepare(allEvents);
    } finally {
      if (downloading) { audioLoadingRef.current = false; setAudioLoading(false); }
    }
    engine.setVolumes(clarinetVolume, backgroundVolume, metronomeOn ? 1 : 0);
    setAudioReady(true);
    return engine;
  }, [allEvents, clarinetVolume, backgroundVolume, metronomeOn]);

  useEffect(() => {
    // Warm the instrument samples while the score is being read, so the first
    // tap on play does not sit silent for several seconds on the iPad.
    const engine = getSharedAudioEngine();
    engineRef.current = engine;
    engine.cancelUnusedPreloads(allEvents);
    if (engine.isPrepared(allEvents)) {
      // Also clears the flag if an earlier score's preload was cancelled after
      // it had already finished, which would otherwise strand the spinner.
      audioLoadingRef.current = false;
      setAudioLoading(false);
      return;
    }
    let cancelled = false;
    audioLoadingRef.current = true;
    setAudioLoading(true);
    void engine.preload(allEvents).finally(() => {
      if (cancelled) return;
      audioLoadingRef.current = false;
      setAudioLoading(false);
    });
    return () => { cancelled = true; };
  }, [allEvents]);

  const stopAnimation = useCallback(() => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);

  const stopIndependentMetronome = useCallback(() => {
    metronomeRequest.current++;
    metronomeActiveRef.current = false;
    confirmVideoPause.current?.(false);
    metronomeAudioRef.current?.stop();
    setMetronomeBeat(-1);
    setMetronomeStatus("stopped");
  }, []);

  const startEngineAt = useCallback(async (beat: number, nextSpeed = speedRef.current) => {
    const request = ++scorePlayRequest.current;
    const engine = await ensureEngine();
    if (request !== scorePlayRequest.current) return false;
    const stopBeat = loopRef.current.end ?? song.totalBeats;
    engine.setVolumes(clarinetVolume, backgroundVolume, metronomeOn ? 1 : 0);
    await engine.play({ bpm: song.bpm, speed: nextSpeed, startBeat: beat, stopBeat, events: allEvents, tempoMap: song.tempoMap });
    return request === scorePlayRequest.current;
  }, [allEvents, backgroundVolume, clarinetVolume, ensureEngine, metronomeOn, song.bpm, song.tempoMap, song.totalBeats]);

  const animate = useCallback(function tick() {
    const engine = engineRef.current;
    if (!engine || !localPlayingRef.current) return;
    let beat = engine.currentBeat();
    const activeLoop = loopRef.current;
    if (activeLoop.start !== null && activeLoop.end !== null && beat >= activeLoop.end - .01) {
      beat = activeLoop.start;
      beatRef.current = beat;
      setCurrentBeat(beat);
      void startEngineAt(beat);
    } else if (beat >= song.totalBeats) {
      engine.stop();
      localPlayingRef.current = false;
      beatRef.current = 0;
      setLocalPlaying(false);
      setCurrentBeat(0);
      return;
    } else {
      beatRef.current = beat;
      setCurrentBeat(beat);
    }
    frameRef.current = requestAnimationFrame(tick);
  }, [song.totalBeats, startEngineAt]);

  const stopLocalPlayback = useCallback(() => {
    scorePlayRequest.current++;
    pendingPlayRef.current = false;
    setPendingPlay(false);
    const engine = engineRef.current;
    if (localPlayingRef.current && engine) {
      beatRef.current = Math.min(engine.currentBeat(), song.totalBeats);
      setCurrentBeat(beatRef.current);
    }
    engine?.stop();
    stopAnimation();
    localPlayingRef.current = false;
    setLocalPlaying(false);
  }, [song.totalBeats, stopAnimation]);

  const toggleLocalPlayback = useCallback(async () => {
    if (localPlayingRef.current) {
      stopLocalPlayback();
      return;
    }
    stopIndependentMetronome();
    if (audioLoadingRef.current) {
      // The samples are still downloading.  Remember the request rather than
      // dropping it, and treat an impatient second tap as the same request so
      // it can never cancel the first one by accident.
      pendingPlayRef.current = true;
      setPendingPlay(true);
      return;
    }
    const activeLoop = loopRef.current;
    if (
      activeLoop.start !== null
      && activeLoop.end !== null
      && (beatRef.current < activeLoop.start || beatRef.current >= activeLoop.end - .01)
    ) {
      beatRef.current = activeLoop.start;
      setCurrentBeat(activeLoop.start);
    } else if (beatRef.current >= song.totalBeats - .01) {
      beatRef.current = 0;
      setCurrentBeat(0);
    }
    if (!await startEngineAt(beatRef.current)) return;
    localPlayingRef.current = true;
    setLocalPlaying(true);
    frameRef.current = requestAnimationFrame(animate);
  }, [animate, song.totalBeats, startEngineAt, stopIndependentMetronome, stopLocalPlayback]);

  useEffect(() => {
    if (audioLoading || !pendingPlay || !pendingPlayRef.current || localPlayingRef.current) return;
    pendingPlayRef.current = false;
    setPendingPlay(false);
    void toggleLocalPlayback();
  }, [audioLoading, pendingPlay, toggleLocalPlayback]);

  const seekToBeat = useCallback((beat: number) => {
    const bounded = Math.max(0, Math.min(Math.max(0, song.totalBeats - .001), beat));
    beatRef.current = bounded;
    setCurrentBeat(bounded);
    if (localPlayingRef.current) {
      void startEngineAt(bounded);
    }
  }, [song.totalBeats, startEngineAt]);

  const stepPrevMeasure = useCallback(() => {
    if (!timeline.length) return;
    const beat = beatRef.current;
    const occ = occurrenceAt(beat);
    const idx = Math.max(0, timeline.findIndex((item) => item.occurrenceId === occ.occurrenceId));
    if (localPlayingRef.current && beat > occ.startBeat + 0.5) {
      seekToBeat(occ.startBeat);
    } else {
      const prev = timeline[Math.max(0, idx - 1)];
      if (prev) seekToBeat(prev.startBeat);
    }
  }, [occurrenceAt, seekToBeat, timeline]);

  const stepNextMeasure = useCallback(() => {
    if (!timeline.length) return;
    const occ = occurrenceAt(beatRef.current);
    const idx = Math.max(0, timeline.findIndex((item) => item.occurrenceId === occ.occurrenceId));
    const next = timeline[Math.min(timeline.length - 1, idx + 1)];
    if (next) seekToBeat(next.startBeat);
  }, [occurrenceAt, seekToBeat, timeline]);

  const seekYouTube = useCallback((seconds: number) => {
    const bounded = Math.max(0, Math.min(youtubeDuration || seconds, seconds));
    youtubeRef.current?.seek(bounded);
    setYouTubeTime(bounded);
  }, [youtubeDuration]);

  const onMeasureClick = useCallback((measureId: string) => {
    const next = timeline.find((item) => item.printedMeasureId === measureId && item.startBeat >= beatRef.current - .01)
      ?? timeline.find((item) => item.printedMeasureId === measureId);
    if (next) seekToBeat(next.startBeat);
  }, [seekToBeat, timeline]);

  const changeBpm = useCallback((value: number) => {
    const nextBpm = boundedPlaybackBpm(value, playbackBpm);
    const next = nextBpm / Math.max(1, song.bpm);
    if (localPlayingRef.current && engineRef.current) beatRef.current = engineRef.current.currentBeat();
    speedRef.current = next;
    setSpeed(next);
    saveSettings({ speed: next, playbackBpm: nextBpm });
    if (localPlayingRef.current) void startEngineAt(beatRef.current, next);
  }, [playbackBpm, saveSettings, song.bpm, startEngineAt]);

  const handleYouTubeTime = useCallback((seconds: number, duration: number) => {
    setYouTubeTime(seconds);
    if (duration > 0) setYouTubeDuration(duration);
  }, []);

  const handleYouTubeState = useCallback((state: -1 | 0 | 1 | 2 | 3 | 5) => {
    if (state === 2 || state === 0) {
      youtubeMayPlayRef.current = false;
      confirmVideoPause.current?.(true);
    } else if (state === 1 || state === 3) {
      youtubeMayPlayRef.current = true;
      if (confirmVideoPause.current) youtubeRef.current?.pause();
      else if (metronomeActiveRef.current) stopIndependentMetronome();
    }
    const playing = state === 1;
    youtubePlayingRef.current = playing;
    setYouTubePlaying(playing);
    if (state === 0 || state === 1 || state === 2 || state === 5) {
      setYouTubeLoading(false);
    }
  }, [stopIndependentMetronome]);

  const handleYouTubeVideo = useCallback((_videoId: string, title: string) => {
    if (title) setLiveVideoTitle(title);
  }, []);

  const handlePlaylist = useCallback((videoIds: string[], titles: Record<string, string>) => {
    if (!canManageLibrary || !onYouTubeAction || !videoIds.length) return;
    const orderChanged = videoIds.join(",") !== youtubeLibrary.playlistVideoIds.join(",");
    const titleChanged = Object.entries(titles).some(([videoId, title]) => (
      Boolean(title) && youtubeLibrary.videos[videoId]?.title !== title
    ));
    if (!orderChanged && !titleChanged) return;
    // The iframe reports details from several events while cueing.  Save one
    // identical update rather than racing several network writes.
    const syncKey = `${videoIds.join(",")}|${Object.entries(titles).sort(([left], [right]) => left.localeCompare(right)).map(([id, title]) => `${id}:${title}`).join("|")}`;
    if (playlistSyncRef.current === syncKey) return;
    playlistSyncRef.current = syncKey;
    setYouTubeTitlesLoading(true);
    void onYouTubeAction("sync-playlist", { videoIds, titles })
      .catch((reason) => {
        playlistSyncRef.current = "";
        setYouTubeError(reason instanceof Error ? reason.message : "無法更新播放清單");
      })
      .finally(() => setYouTubeTitlesLoading(false));
  }, [canManageLibrary, onYouTubeAction, youtubeLibrary.playlistVideoIds, youtubeLibrary.videos]);

  const toggleYouTubePlayback = useCallback(() => {
    if (!activeVideoId) {
      setYouTubeError("請先選擇一支 YouTube 影片");
      return;
    }
    if (youtubeLoadingRef.current) return;
    if (youtubePlayingRef.current) {
      youtubeRef.current?.pause();
      return;
    }
    stopIndependentMetronome();
    youtubeMayPlayRef.current = true;
    setYouTubeError("");
    youtubeRef.current?.play();
  }, [activeVideoId, stopIndependentMetronome]);

  const closeIndependentMetronome = useCallback(() => {
    stopIndependentMetronome();
    setMetronomeOpen(false);
    setMetronomeError("");
    metronomeButtonRef.current?.focus();
  }, [stopIndependentMetronome]);

  const openIndependentMetronome = () => {
    if (independentVisible) {
      closeIndependentMetronome();
      return;
    }
    const beat = localPlayingRef.current ? engineRef.current?.currentBeat() ?? beatRef.current : beatRef.current;
    const hasTempo = song.scoreTempoAvailable !== false || speedRef.current !== 1;
    const settings = metronomeSession?.songId === song.songId
      ? metronomeSession.settings
      : {
        ...scoreMetronomePattern(
          beat, occurrenceAt(beat).timeSignature, hasTempo ? song.tempoMap : undefined,
          hasTempo ? song.bpm : NaN, speedRef.current,
        ),
        ...readMetronomeSound(),
      };
    metronomeSettingsRef.current = settings;
    setMetronomeSession({ songId: song.songId, settings });
    setMetronomeOpen(true);
  };

  const changeIndependentSettings = (patch: Partial<MetronomeSettings>) => {
    if (!metronomeSettingsRef.current) return;
    const settings = { ...metronomeSettingsRef.current, ...patch };
    metronomeSettingsRef.current = settings;
    metronomeAudioRef.current?.configure(settings);
    setMetronomeSession({ songId: song.songId, settings });
    if (patch.volume !== undefined || patch.accent !== undefined) {
      try {
        localStorage.setItem(metronomeSoundKey, JSON.stringify({ volume: settings.volume, accent: settings.accent }));
      } catch { /* settings still apply in this session */ }
    }
  };

  const toggleIndependentMetronome = async () => {
    if (metronomeActiveRef.current) {
      stopIndependentMetronome();
      return;
    }
    if (!metronomeSettingsRef.current) return;
    stopLocalPlayback();
    const request = ++metronomeRequest.current;
    metronomeActiveRef.current = true;
    setMetronomeStatus("starting");
    setMetronomeError("");

    const audio = metronomeAudioRef.current ??= new IndependentMetronomeAudio(setMetronomeBeat);
    try {
      // Invoke resume in the click handler so iPad Safari sees a user gesture.
      const ready = audio.prepare();
      const video = youtubeRef.current;
      const paused = video && youtubeMayPlayRef.current ? new Promise<boolean>((resolve) => {
        const timeout = window.setTimeout(() => confirmVideoPause.current?.(false), 2500);
        confirmVideoPause.current = (confirmed) => {
          window.clearTimeout(timeout);
          confirmVideoPause.current = null;
          resolve(confirmed);
        };
        video.pause();
      }) : Promise.resolve(true);
      await Promise.all([ready, paused.then((confirmed) => {
        if (!confirmed) throw youtubePauseUnconfirmed;
      })]);
      if (request !== metronomeRequest.current) return;
      audio.start(metronomeSettingsRef.current);
      setMetronomeStatus("playing");
    } catch (reason) {
      if (request !== metronomeRequest.current) return;
      stopIndependentMetronome();
      setMetronomeError(reason === youtubePauseUnconfirmed
        ? "YouTube 尚未確認暫停，請先暫停影片再試。"
        : "無法播放節拍聲，請再按一次開始。");
    }
  };

  youtubeLoadingRef.current = youtubeLoading;

  const changeYouTubeRate = (rate: number) => {
    const next = youtubeRates.includes(rate) ? rate : 1;
    setYouTubeRate(next);
    if (activeVideoId) localStorage.setItem(`youtube-rate:${activeVideoId}`, String(next));
    youtubeRef.current?.setRate(next);
  };

  const addYouTubeSource = async () => {
    const url = youtubeSourceUrl.trim();
    if (!url || !onYouTubeAction) {
      setYouTubeError("請貼上 YouTube 影片或播放清單連結");
      return;
    }
    setSavingSetup(true); setYouTubeError(""); setYouTubeNotice("");
    try {
      const nextLibrary = await onYouTubeAction("source", { url });
      setYouTubeSourceUrl("");
      setYouTubeNotice(nextLibrary.playlist
        ? "YouTube 播放清單已加入；載入後請再明確配對到這份樂譜"
        : "YouTube 影片已加入；請再明確配對到這份樂譜");
    } catch (reason) {
      setYouTubeError(reason instanceof Error ? reason.message : "無法加入 YouTube 連結");
    } finally {
      setSavingSetup(false);
    }
  };

  const pairYouTubeVideo = async () => {
    if (!effectivePairingVideoId || !onYouTubeAction) {
      setYouTubeError("請先選擇要配對到這份樂譜的 YouTube 影片");
      return;
    }
    const title = youtubeLibrary.videos[effectivePairingVideoId]?.title || effectivePairingVideoId;
    setSavingPairing(true); setYouTubeError(""); setYouTubeNotice("");
    try {
      await onYouTubeAction("bind", { videoId: effectivePairingVideoId, songId: song.songId, title });
      onSelectVideo?.(effectivePairingVideoId);
      setPairingVideoId("");
      setPairingQuery("");
      setShowPairingForm(false);
      setYouTubeNotice(`已將「${title}」配對到這份樂譜`);
    } catch (reason) {
      setYouTubeError(reason instanceof Error ? reason.message : "無法配對 YouTube 影片");
    } finally {
      setSavingPairing(false);
    }
  };

  const unbindYouTubeVideo = async () => {
    if (!activeVideoId || !onYouTubeAction) return;
    const title = displayedVideoTitle || activeVideoId;
    setUnbindingVideo(true); setYouTubeError(""); setYouTubeNotice("");
    try {
      await onYouTubeAction("unbind", { videoId: activeVideoId, songId: song.songId });
      onSelectVideo?.(null);
      setYouTubeNotice(`已解除「${title}」與這份樂譜的配對`);
    } catch (reason) {
      setYouTubeError(reason instanceof Error ? reason.message : "無法解除 YouTube 影片配對");
    } finally {
      setUnbindingVideo(false);
    }
  };

  const toggleClarinetMute = () => {
    if (clarinetVolume > 0) {
      lastClarinetVolumeRef.current = clarinetVolume;
      setClarinetVolume(0);
      saveSettings({ clarinetVolume: 0 });
    } else {
      const restored = lastClarinetVolumeRef.current > 0 ? lastClarinetVolumeRef.current : 1;
      setClarinetVolume(restored);
      saveSettings({ clarinetVolume: restored });
    }
  };

  const toggleBackgroundMute = () => {
    if (backgroundVolume > 0) {
      lastBackgroundVolumeRef.current = backgroundVolume;
      setBackgroundVolume(0);
      saveSettings({ backgroundVolume: 0 });
    } else {
      const restored = lastBackgroundVolumeRef.current > 0 ? lastBackgroundVolumeRef.current : defaultBackgroundVolume;
      setBackgroundVolume(restored);
      saveSettings({ backgroundVolume: restored });
    }
  };

  const setA = () => {
    const start = currentOccurrence.startBeat;
    const retainedEnd = loopRef.current.end && loopRef.current.end > start ? loopRef.current.end : null;
    setLoopStart(start); setLoopEnd(retainedEnd);
    loopRef.current = { start, end: retainedEnd };
  };
  const setB = () => {
    const existingStart = loopRef.current.start;
    let start: number;
    let end: number;
    if (existingStart !== null && currentOccurrence.endBeat <= existingStart) {
      start = currentOccurrence.startBeat;
      end = occurrenceAt(existingStart).endBeat;
    } else {
      start = existingStart ?? currentOccurrence.startBeat;
      end = currentOccurrence.endBeat;
    }
    setLoopStart(start); setLoopEnd(end);
    loopRef.current = { start, end };
    if (localPlayingRef.current) void startEngineAt(beatRef.current);
  };
  const clearLoop = () => {
    setLoopStart(null); setLoopEnd(null);
    loopRef.current = { start: null, end: null };
    if (localPlayingRef.current) void startEngineAt(beatRef.current);
  };

  useEffect(() => {
    engineRef.current?.setVolumes(clarinetVolume, backgroundVolume, metronomeOn ? 1 : 0);
  }, [clarinetVolume, backgroundVolume, metronomeOn]);

  useEffect(() => () => {
    scorePlayRequest.current++;
    pendingPlayRef.current = false;
    metronomeRequest.current++;
    confirmVideoPause.current?.(false);
    metronomeAudioRef.current?.dispose();
    metronomeAudioRef.current = null;
    localPlayingRef.current = false;
    youtubePlayingRef.current = false;
    stopAnimation();
    engineRef.current?.stop();
    engineRef.current?.cancelUnusedPreloads([]);
    engineRef.current = null;
    youtubeRef.current?.pause();
  }, [stopAnimation]);

  useEffect(() => {
    if (!independentVisible) return;
    const onVisibility = () => {
      if (document.hidden) stopIndependentMetronome();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", stopIndependentMetronome);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", stopIndependentMetronome);
      stopIndependentMetronome();
    };
  }, [independentVisible, stopIndependentMetronome]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (showTotalScore || event.metaKey || event.ctrlKey || event.altKey) return;
      if (independentVisible && event.key === "Escape") {
        closeIndependentMetronome();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (independentVisible && target?.closest?.(".independent-metronome")) return;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || target?.isContentEditable) return;
      if (event.code === "Space" || event.key === " ") {
        event.preventDefault();
        void toggleLocalPlayback();
      } else if (event.code === "ArrowLeft" || event.key === "ArrowLeft") {
        event.preventDefault();
        stepPrevMeasure();
      } else if (event.code === "ArrowRight" || event.key === "ArrowRight") {
        event.preventDefault();
        stepNextMeasure();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeIndependentMetronome, independentVisible, showTotalScore, stepNextMeasure, stepPrevMeasure, toggleLocalPlayback]);

  const safeSpeed = Math.max(.05, speed);
  const localTime = beatToScoreSeconds(currentBeat, song.tempoMap, song.bpm) / safeSpeed;
  const localTotalTime = beatToScoreSeconds(song.totalBeats, song.tempoMap, song.bpm) / safeSpeed;

  return (
    <main className="practice-app">
      <header className="topbar">
        {onBack && <button className="back-button" type="button" onClick={onBack} aria-label="返回曲庫">‹ 曲庫</button>}
        <div className="brand-mark" aria-hidden="true">♬</div>
        <div className="title-block"><p>單簧管練習室</p><h1>{song.title}</h1></div>
        {canManageLibrary && onPracticeStatusChange ? (
          <div className="segmented practice-status-switch topbar-practice-switch" role="group" aria-label="練習狀態">
            {PRACTICE_STATUS_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={activePracticeStatus === option.value ? `active is-${option.value}` : ""}
                aria-pressed={activePracticeStatus === option.value}
                disabled={savingPracticeStatus}
                onClick={() => {
                  if (option.value === activePracticeStatus) return;
                  setPracticeStatusError("");
                  void Promise.resolve(onPracticeStatusChange(option.value)).catch((reason) => {
                    setPracticeStatusError(reason instanceof Error ? reason.message : "無法更新練習狀態");
                  });
                }}
              >{option.label}</button>
            ))}
          </div>
        ) : (
          <div className={`practice-badge is-${activePracticeStatus}`}><span />{practiceStatusLabel(activePracticeStatus)}</div>
        )}
        <ThemeSwitch />
      </header>

      <section className="workspace">
        <div className="score-panel">
          <div className="score-toolbar">
            <div>
              <span className="eyebrow">{scoreView === "recognized" && hasRecognizedScore ? "辨識樂譜草稿" : "原始分部譜"}</span>
              <strong>{scoreView === "recognized" && hasRecognizedScore ? "Clarinet 3 in B♭ · 辨識五線譜" : song.subtitle}</strong>
            </div>
            <div className="score-toolbar-controls">
              <button type="button" className="quiet-button metronome-trigger" ref={metronomeButtonRef}
                aria-expanded={independentVisible} aria-controls={independentVisible ? `${idPrefix}-independent-metronome` : undefined}
                onClick={openIndependentMetronome}>獨立節拍器</button>
              {song.totalPdfUrl && <button type="button" className="quiet-button" onClick={() => setShowTotalScore(true)}>查看總譜 PDF</button>}
              {hasRecognizedScore && (
                <div className="segmented" role="group" aria-label="樂譜來源切換">
                  <button
                    type="button"
                    className={scoreView === "real" ? "active" : ""}
                    aria-pressed={scoreView === "real"}
                    onClick={() => setScoreView("real")}
                  >真實樂譜</button>
                  <button
                    type="button"
                    className={scoreView === "recognized" ? "active" : ""}
                    aria-pressed={scoreView === "recognized"}
                    onClick={() => setScoreView("recognized")}
                  >辨識樂譜</button>
                </div>
              )}
              {(scoreView === "real" || !hasRecognizedScore) && knownPageCount !== 1 && (
                <div className="segmented" role="group" aria-label="樂譜顯示模式">
                  <button type="button" className={displayMode === "page" ? "active" : ""} aria-pressed={displayMode === "page"} onClick={() => { setDisplayMode("page"); saveSettings({ displayMode: "page" }); }}>整頁</button>
                  <button type="button" className={displayMode === "continuous" ? "active" : ""} aria-pressed={displayMode === "continuous"} onClick={() => { setDisplayMode("continuous"); saveSettings({ displayMode: "continuous" }); }}>連續</button>
                </div>
              )}
            </div>
          </div>
          {independentVisible && metronomeSession && (
            <div className="metronome-dock">
              <IndependentMetronome
                id={`${idPrefix}-independent-metronome`} settings={metronomeSession.settings}
                beat={metronomeBeat} status={metronomeStatus} error={metronomeError}
                onClose={closeIndependentMetronome} onChange={changeIndependentSettings}
                onToggle={() => void toggleIndependentMetronome()}
              />
            </div>
          )}
          <div className="score-viewport">
            {scoreView === "recognized" && song.musicXml ? (
              <RecognizedScore
                musicXml={song.musicXml}
                timeline={timeline}
                currentOccurrence={currentOccurrence}
                currentBeat={currentBeat}
                onMeasureClick={onMeasureClick}
              />
            ) : (
              <PdfScore
                pdfUrl={song.pdfUrl}
                pageUrls={song.pageUrls}
                measures={measureRects}
                currentMeasureId={currentOccurrence.printedMeasureId}
                progress={measureProgress}
                displayMode={displayMode}
                onMeasureClick={onMeasureClick}
                onPageCount={setPdfPageCount}
              />
            )}
          </div>
          {showTotalScore && song.totalPdfUrl && <TotalScoreReview title={song.title} pdfUrl={song.totalPdfUrl} onClose={() => setShowTotalScore(false)} />}
        </div>

        <aside className="control-panel">
          <section className="now-card local-transport-card">
            <div className="now-copy"><span>樂譜播放</span><strong>第 {currentOccurrence.printedNumber} 小節</strong><small>{currentOccurrence.pass > 1 ? `第 ${currentOccurrence.pass} 次` : "Clarinet 3"}</small></div>
            <div className="time-readout">
              <strong>{formatSeconds(localTime)}</strong>
              <span>/ {formatSeconds(localTotalTime)}</span>
            </div>
            <input id={`${idPrefix}-score-timeline`} name="scoreBeat" className="timeline-slider" type="range" min="0" max={song.totalBeats} step=".02" value={currentBeat} onChange={(event) => seekToBeat(Number(event.target.value))} aria-label="樂譜播放位置" />
            <div className="transport">
              <button type="button" onClick={() => seekToBeat(0)} aria-label="回到開頭">⏮</button>
              <button type="button" onClick={stepPrevMeasure} aria-label="上一小節">−1</button>
              <button
                type="button"
                className={`play-button${audioLoading ? " is-loading" : ""}${pendingPlay ? " is-waiting" : ""}`}
                onClick={() => void toggleLocalPlayback()}
                aria-busy={audioLoading}
                aria-label={audioLoading
                  ? pendingPlay ? "已排隊，載入完成後開始播放" : "載入完成後開始播放"
                  : localPlaying ? "暫停樂譜" : "播放樂譜"}
              >{audioLoading ? <span className="button-spinner" aria-hidden="true" /> : localPlaying ? "Ⅱ" : "▶"}</button>
              <button type="button" onClick={stepNextMeasure} aria-label="下一小節">+1</button>
            </div>
            <div className={`audio-status${audioLoading ? " is-loading" : audioReady ? " is-ready" : ""}`} role="status"><span />{audioLoading
              ? pendingPlay ? "載入完成就會自動開始播放" : "正在載入樂器聲音，請稍候…"
              : audioReady ? "樂譜聲音已啟動" : "聲音已準備好，按 ▶ 開始"}</div>
          </section>

          {practiceStatusError && <div className="player-message error" role="alert">{practiceStatusError}</div>}
          {youtubeError && <div className="player-message error" role="alert">{youtubeError}</div>}
          {youtubeNotice && <div className="player-message" role="status">{youtubeNotice}</div>}

          <section className="control-card">
            <div className="section-heading"><span>樂譜速度</span><output>{`${playbackBpm} BPM`}</output></div>
            <div className="bpm-controls">
              <button type="button" onClick={() => changeBpm(playbackBpm - 1)} aria-label="BPM 減一">−1</button>
              <input
                id={`${idPrefix}-bpm`}
                name="playbackBpm"
                className="speed-slider"
                type="range"
                min="30"
                max="240"
                step="1"
                value={playbackBpm}
                onChange={(event) => changeBpm(Number(event.target.value))}
                aria-label="樂譜 BPM"
              />
              <button type="button" onClick={() => changeBpm(playbackBpm + 1)} aria-label="BPM 加一">+1</button>
            </div>
            <div className="speed-ticks">
              <span>30 BPM</span>
              <button type="button" className="reset-bpm-button" onClick={() => changeBpm(song.bpm)}>原速 {song.bpm} BPM</button>
              <span>240 BPM</span>
            </div>
            <div className="speed-preserved"><span>✓</span>速度改變時音高保持不變</div>
          </section>

          <section className="control-card">
            <div className="section-heading"><span>樂譜混音</span><small>播放中可調整</small></div>
            <div className="slider-row">
              <div className="slider-head">
                <label htmlFor={`${idPrefix}-clarinet-volume`}><b className="track-dot clarinet" />Clarinet 3</label>
                <button
                  type="button"
                  className={`mute-button${clarinetVolume === 0 ? " is-muted" : ""}`}
                  aria-pressed={clarinetVolume === 0}
                  aria-label={clarinetVolume === 0 ? "取消靜音 Clarinet 3" : "靜音 Clarinet 3"}
                  onClick={toggleClarinetMute}
                >{clarinetVolume === 0 ? "已靜音" : "靜音"}</button>
                <output>{Math.round(clarinetVolume * 100)}%</output>
              </div>
              <input
                id={`${idPrefix}-clarinet-volume`}
                name="clarinetVolume"
                type="range"
                min="0"
                max="1"
                step=".01"
                value={clarinetVolume}
                aria-label="Clarinet 3 音量"
                onChange={(event) => {
                  const value = Number(event.target.value);
                  if (value > 0) lastClarinetVolumeRef.current = value;
                  setClarinetVolume(value);
                  saveSettings({ clarinetVolume: value });
                }}
              />
            </div>
            {song.hasBackground ? (
              <>
                <div className="slider-row">
                  <div className="slider-head">
                    <label htmlFor={`${idPrefix}-ensemble-volume`}><b className="track-dot ensemble" />樂團伴奏</label>
                    <button
                      type="button"
                      className={`mute-button${backgroundVolume === 0 ? " is-muted" : ""}`}
                      aria-pressed={backgroundVolume === 0}
                      aria-label={backgroundVolume === 0 ? "取消靜音樂團伴奏" : "靜音樂團伴奏"}
                      onClick={toggleBackgroundMute}
                    >{backgroundVolume === 0 ? "已靜音" : "靜音"}</button>
                    <output>{Math.round(backgroundVolume * 100)}%</output>
                  </div>
                  <input
                    id={`${idPrefix}-ensemble-volume`}
                    name="ensembleVolume"
                    type="range"
                    min="0"
                    max="1"
                    step=".01"
                    value={backgroundVolume}
                    aria-label="樂團伴奏音量"
                    onChange={(event) => {
                      const value = Number(event.target.value);
                      if (value > 0) lastBackgroundVolumeRef.current = value;
                      setBackgroundVolume(value);
                      saveSettings({ backgroundVolume: value });
                    }}
                  />
                </div>
                <div className="auto-lead-status"><span>自動突出旋律</span><b>{automaticLead ?? "此段為合奏"}</b></div>
              </>
            ) : <div className="track-unavailable">此曲尚未匯入樂團總譜</div>}
            <button type="button" className={`toggle-row${metronomeOn ? " is-on" : ""}`} onClick={() => {
              const next = !metronomeOn; setMetronomeOn(next); saveSettings({ metronomeOn: next });
              engineRef.current?.setVolumes(clarinetVolume, backgroundVolume, next ? 1 : 0);
            }} aria-pressed={metronomeOn}><span>跟譜打拍</span><b>{metronomeOn ? "開" : "關"}</b></button>
          </section>

          <section className="control-card loop-card">
            <div className="section-heading"><span>樂譜 A–B 循環</span><small>{loopStart !== null && loopEnd !== null ? "已啟用" : "選擇練習範圍"}</small></div>
            <div className="loop-actions">
              <button type="button" className={loopStart !== null ? "marked" : ""} aria-pressed={loopStart !== null} onClick={setA}><b>A</b><span>{loopStart === null ? "設為起點" : `第 ${occurrenceAt(loopStart).printedNumber} 小節`}</span></button>
              <div className="loop-connector" />
              <button type="button" className={loopEnd !== null ? "marked" : ""} aria-pressed={loopEnd !== null} onClick={setB}><b>B</b><span>{loopEnd === null ? "設為終點" : `第 ${occurrenceAt(Math.max(0, loopEnd - .01)).printedNumber} 小節`}</span></button>
            </div>
            <button type="button" className="clear-loop" onClick={clearLoop} disabled={loopStart === null && loopEnd === null}>清除循環</button>
          </section>

          <section className="control-card youtube-section" aria-label="YouTube 伴奏">
            <button
              type="button"
              className="youtube-section-toggle"
              aria-expanded={youtubeOpen}
              onClick={() => setYoutubeOpenOverride(!youtubeOpen)}
            >
              <span className="youtube-section-title">YouTube 伴奏</span>
              <span className={`youtube-status-pill${youtubeAvailable ? " is-paired" : ""}`}>
                {youtubeAvailable ? `已配對 ${scoreVideoIds.length} 支` : "尚未配對"}
              </span>
            </button>

            {youtubeOpen && (
              <div className="youtube-section-body">
                {youtubeAvailable && (
                  <>
                    <div className="video-picker">
                      <label className="top-search" htmlFor={`${idPrefix}-youtube-search`}>
                        <span>搜尋影片</span>
                        <input
                          id={`${idPrefix}-youtube-search`}
                          name="youtubeQuery"
                          type="search"
                          value={youtubeQuery}
                          onChange={(event) => setYouTubeQuery(event.target.value)}
                          placeholder="輸入影片名稱"
                          aria-label="搜尋 YouTube 影片"
                        />
                      </label>
                      <label className="top-select" htmlFor={`${idPrefix}-youtube-select`}>
                        <span>YouTube 影片{youtubeQuery.trim() ? `（${matchingVideoIds.length} 支）` : ""}</span>
                        <select
                          id={`${idPrefix}-youtube-select`}
                          name="selectedVideoId"
                          value={activeVideoId ?? ""}
                          onChange={(event) => onSelectVideo?.(event.target.value || null)}
                          aria-label="選擇 YouTube 影片"
                        >
                          {!activeVideoId && <option value="">{youtubeQuery.trim() && !matchingVideoIds.length ? "找不到符合的影片" : "請選擇影片"}</option>}
                          {visibleVideoIds.map((videoId) => {
                            const config = youtubeLibrary.videos[videoId];
                            const originalIndex = allVideoIds.indexOf(videoId);
                            const label = config?.title
                              || (config?.titleUnavailable ? "無公開標題（私人或已移除）" : `正在載入名稱 · 影片 ${originalIndex + 1}`);
                            return <option value={videoId} key={videoId}>{label}</option>;
                          })}
                        </select>
                      </label>
                    </div>
                    {youtubeQuery.trim() && !matchingVideoIds.length && (
                      <p className="mode-note" role="status">找不到符合「{youtubeQuery.trim()}」的已配對影片</p>
                    )}
                    <p className="mode-note">只顯示已配對這份樂譜的影片；按播放後才會開始</p>

                    {activeVideoId ? (
                      <>
                        <div className="youtube-card">
                          <div className="youtube-player-shell">
                            <YouTubePlayer
                              ref={youtubeRef}
                              videoId={activeVideoId}
                              playlistId={null}
                              knownPlaylistVideoIds={youtubeLibrary.playlistVideoIds}
                              startSeconds={0}
                              requestedRate={youtubeRate}
                              onReady={({ duration, rates, title }) => {
                                if (duration > 0) setYouTubeDuration(duration);
                                setYouTubeRates(rates.length ? rates : [1]);
                                if (title) setLiveVideoTitle(title);
                                setYouTubeError("");
                                setYouTubeLoading(false);
                              }}
                              onTime={handleYouTubeTime}
                              onState={handleYouTubeState}
                              onRate={(rate, rates) => {
                                setYouTubeRate(rate);
                                setYouTubeRates(rates.length ? rates : [1]);
                                if (activeVideoId) localStorage.setItem(`youtube-rate:${activeVideoId}`, String(rate));
                              }}
                              onVideo={handleYouTubeVideo}
                              onPlaylist={handlePlaylist}
                              onError={(code) => {
                                youtubeMayPlayRef.current = false;
                                confirmVideoPause.current?.(true);
                                setYouTubeError(youtubeErrorText(code));
                                setYouTubeLoading(false);
                              }}
                            />
                            {youtubeLoading && (
                              <div className="frame-loading" role="status"><span aria-hidden="true" />正在載入 YouTube 影片…</div>
                            )}
                          </div>
                          <small>{youtubeTitlesLoading
                            ? `正在載入 ${youtubeLibrary.playlistVideoIds.length || "播放清單"} 支影片名稱…`
                            : displayedVideoTitle ? `目前影片：${displayedVideoTitle}` : "正在載入影片資訊…"}</small>
                          {canManageLibrary && activeVideoId && onYouTubeAction && (
                            <button
                              type="button"
                              className="quiet-button"
                              disabled={unbindingVideo}
                              onClick={() => void unbindYouTubeVideo()}
                            >{unbindingVideo ? "正在解除配對…" : "解除配對"}</button>
                          )}
                        </div>

                        <div className="now-card youtube-transport-card">
                          <div className="now-copy"><span>YouTube 播放</span><strong>{displayedVideoTitle || "已選擇影片"}</strong><small>獨立控制，可和樂譜同時播放</small></div>
                          <div className="time-readout">
                            <strong>{formatSeconds(youtubeTime)}</strong>
                            <span>/ {formatSeconds(youtubeDuration)}</span>
                          </div>
                          <input
                            id={`${idPrefix}-youtube-timeline`}
                            name="youtubeTime"
                            className="timeline-slider"
                            type="range"
                            min="0"
                            max={youtubeDuration || 1}
                            step=".05"
                            value={Math.max(0, Math.min(youtubeDuration || 1, youtubeTime))}
                            disabled={youtubeLoading}
                            onChange={(event) => seekYouTube(Number(event.target.value))}
                            aria-label="YouTube 影片位置"
                          />
                          <div className="transport">
                            <button type="button" onClick={() => seekYouTube(Math.max(0, youtubeTime - 5))} disabled={youtubeLoading} aria-label="YouTube 倒退五秒">−5秒</button>
                            <button
                              type="button"
                              className={`play-button${youtubeLoading ? " is-loading" : ""}`}
                              onClick={toggleYouTubePlayback}
                              disabled={youtubeLoading}
                              aria-busy={youtubeLoading}
                              aria-label={youtubeLoading ? "YouTube 影片載入中" : youtubePlaying ? "暫停 YouTube" : "播放 YouTube"}
                            >{youtubeLoading ? <span className="button-spinner" aria-hidden="true" /> : youtubePlaying ? "Ⅱ" : "▶"}</button>
                            <button type="button" onClick={() => seekYouTube(youtubeTime + 5)} disabled={youtubeLoading} aria-label="YouTube 前進五秒">+5秒</button>
                          </div>
                          <div className={`audio-status${youtubeLoading ? " is-loading" : youtubePlaying ? " is-ready" : ""}`} role="status"><span />{youtubeLoading
                            ? "正在載入 YouTube 影片，請稍候…"
                            : "選影片不會自動播放，可與樂譜同時進行"}</div>
                        </div>

                        <div className="control-card youtube-speed-card">
                          <div className="section-heading"><span>YouTube 速度</span><output>{youtubeRate}×</output></div>
                          <div className="rate-options" role="group" aria-label="YouTube 播放速度">
                            {youtubeRates.map((rate) => (
                              <button
                                type="button"
                                className={Math.abs(rate - youtubeRate) < .001 ? "active" : ""}
                                aria-pressed={Math.abs(rate - youtubeRate) < .001}
                                disabled={youtubeLoading}
                                key={rate}
                                onClick={() => changeYouTubeRate(rate)}
                              >{rate}×</button>
                            ))}
                          </div>
                          <div className="speed-preserved"><span>✓</span>只調整 YouTube，不會改變樂譜播放</div>
                        </div>
                      </>
                    ) : (
                      <div className="player-message" role="status">請先選擇 YouTube 影片；選取後不會自動播放。</div>
                    )}
                  </>
                )}

                {!youtubeAvailable && !canManageLibrary && (
                  <div className="player-message" role="status">這份樂譜尚未配對 YouTube 影片。</div>
                )}

                {canManageLibrary && hasUnpairedVideos && (
                  youtubeAvailable && !showPairingForm ? (
                    <button
                      type="button"
                      className="quiet-button youtube-pair-toggle"
                      aria-expanded={false}
                      onClick={() => setShowPairingForm(true)}
                    >＋ 配對其他 YouTube 影片</button>
                  ) : (
                    <div className="control-card setup-card youtube-pairing-card">
                      <div className="section-heading">
                        <span>配對 YouTube 影片</span>
                        {youtubeAvailable ? (
                          <button type="button" className="quiet-button" onClick={() => setShowPairingForm(false)}>收合</button>
                        ) : <small>目前樂譜</small>}
                      </div>
                      <p className="setup-help">只有你在這裡確認的影片才會出現在播放區。配對代表同一曲目，不同錄音版本的起點仍可能不同。</p>
                      <form className="youtube-source-form" onSubmit={(event) => { event.preventDefault(); void pairYouTubeVideo(); }}>
                        <label htmlFor={`${idPrefix}-youtube-pairing-search`}>搜尋尚未配對的影片</label>
                        <input
                          id={`${idPrefix}-youtube-pairing-search`}
                          name="pairingQuery"
                          type="search"
                          value={pairingQuery}
                          onChange={(event) => setPairingQuery(event.target.value)}
                          placeholder="輸入曲名或影片名稱"
                          aria-label="搜尋要配對的 YouTube 影片"
                        />
                        <select
                          id={`${idPrefix}-youtube-pairing-select`}
                          name="pairingVideoId"
                          value={effectivePairingVideoId}
                          onChange={(event) => setPairingVideoId(event.target.value)}
                          aria-label="選擇要配對的 YouTube 影片"
                        >
                          <option value="">{unpairedVideoIds.length ? "請選擇影片" : "找不到尚未配對的影片"}</option>
                          {unpairedVideoIds.map((videoId) => (
                            <option value={videoId} key={videoId}>{youtubeLibrary.videos[videoId]?.title || videoId}</option>
                          ))}
                        </select>
                        <button className="primary-button" disabled={savingPairing || !effectivePairingVideoId}>
                          {savingPairing ? "正在配對…" : "配對到這份樂譜"}
                        </button>
                      </form>
                    </div>
                  )
                )}

                {!youtubeAvailable && canManageLibrary && (
                  <div className="control-card setup-card youtube-source-card">
                    <div className="section-heading"><span>加入 YouTube 影片</span><small>家用 Wi-Fi 設定</small></div>
                    <p className="setup-help">貼上單支影片或播放清單。加入後還要明確配對，才會成為這份樂譜的音檔。</p>
                    <form className="youtube-source-form" onSubmit={(event) => { event.preventDefault(); void addYouTubeSource(); }}>
                      <label htmlFor={`${idPrefix}-youtube-source-url`}>YouTube 連結</label>
                      <input
                        id={`${idPrefix}-youtube-source-url`}
                        name="youtubeSourceUrl"
                        type="url"
                        inputMode="url"
                        value={youtubeSourceUrl}
                        onChange={(event) => setYouTubeSourceUrl(event.target.value)}
                        placeholder="https://www.youtube.com/…"
                        required
                      />
                      <button className="primary-button" disabled={savingSetup}>{savingSetup ? "正在加入…" : "加入 YouTube 來源"}</button>
                    </form>
                  </div>
                )}
              </div>
            )}
          </section>

        </aside>
      </section>
      {playlistNeedsDiscovery && youtubeLibrary.playlist && (
        <div className="youtube-library-loader" aria-hidden="true">
          {/* Keep playlist discovery errors isolated from the visible player's youtubeError banner. */}
          <YouTubePlayer
            videoId=""
            playlistId={youtubeLibrary.playlist.playlistId}
            knownPlaylistVideoIds={[]}
            onPlaylist={handlePlaylist}
          />
        </div>
      )}
    </main>
  );
}
