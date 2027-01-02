"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { occurrenceForMeasureClick } from "../../portable-src/playbackOrder";
import type { MeasureReport } from "./apiClient";
import { getSharedAudioEngine, type ClarinetVoice, type PracticeAudioEngine } from "./audioEngine";
import { ColumnRail } from "./ColumnRail";
import { DevBuildStamp } from "./DevBuildStamp";
import type { DevBuild } from "./DevBuildStamp";
import { DevComparePanel } from "./DevComparePanel";
import { DrawerTabs } from "./DrawerTabs";
import { drawerPanelId, drawerTabId, type DrawerTab } from "./drawer";
import { createHeardMeasures } from "./heardMeasures";
import { useDrawerDrag } from "./useDrawerDrag";
import { IndependentMetronome } from "./IndependentMetronome";
import { INSTRUMENTS, type InstrumentId } from "./instruments";
import { formatDisplayTitle } from "./libraryFilter";
import { LocalTransportCard, ReportButton } from "./LocalTransportCard";
import type { ReportPress } from "./LocalTransportCard";
import { LoopCard } from "./LoopCard";
import { measureBoxes, printedNumbers, scoreLoopMarks, type DevBoxLayer } from "./measureBoxes";
import {
  changeRanges, compareBoxLayers, compareMeasureBoxes, compareMusicXml, jumpTarget,
  type CompareView, type DevBaseline, type MeasureChange,
} from "./measureCompare";
import { IndependentMetronomeAudio, scoreMetronomePattern, type MetronomeSettings } from "./metronome";
import { MixCard } from "./MixCard";
import { PdfScore } from "./PdfScore";
import { nextHalfPageTurn, nextOccurrenceOf, planHalfPageTurn, type PageTurnCommand } from "./pageTurn";
import { PlayerBarControls } from "./PlayerBarControls";
import { PlayerTopBar } from "./PlayerTopBar";
import { PlayheadLine } from "./PlayheadLine";
import { createPlayheadBeat, usePlayheadBeat } from "./playheadBeat";
import { boundedPlaybackBpm } from "./playbackTempo";
import {
  deviceStorage, openingBeat, readOpenAtLast, readPracticePlace, scoreShape, writeOpenAtLast, writePracticePlace,
} from "./practicePlace";
import { PracticeScorePanel } from "./PracticeScorePanel";
import { RecognizedScore } from "./RecognizedScore";
import {
  effectiveDisplayMode, practiceSettingsVersion, storedDisplayModeChoice, type DisplayMode,
} from "./scoreFit";
import { effectiveZoom, measureOccurrenceSpan, readStoredZoom, writeStoredZoom, zoomAttribute, type ScoreZoom } from "./scoreZoom";
import { ScoreHeader } from "./ScoreHeader";
import { ScoreToolbar } from "./ScoreToolbar";
import { ScoreViewMenu } from "./ScoreViewMenu";
import { ScreenAwakeTip } from "./ScreenAwakeTip";
import { ShortcutHelp } from "./ShortcutHelp";
import { TempoCard } from "./TempoCard";
import { TempoPopover } from "./TempoPopover";
import { TotalScoreReview } from "./TotalScoreReview";
import { normalizePracticeStatus, type PracticeStatus } from "./practiceStatus";
import {
  backgroundEvents,
  partEvents,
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
import { YouTubeSection } from "./YouTubeSection";
import {
  emptyYouTubeLibrary,
  orderedYouTubeVideoIds,
  videoSongIds,
  type YouTubeLibrary,
} from "./youtubeTypes";
import { useColumnCollapse } from "./useColumnCollapse";
import { useLandscape } from "./useLandscape";
import type { LayoutMode } from "./useLayoutMode";
import { usePlayerShortcuts } from "./usePlayerShortcuts";
import { useScreenAwake } from "./useScreenAwake";

export type PracticeSongData = {
  song: {
    songId: string;
    title: string;
    subtitle: string;
    /** The part being practised: it names the part's mix slider and picks nothing else here. */
    instrument: InstrumentId;
    bpm: number;
    /** False when the score gives no number for its tempo: bpm is then the player's default, not the song's. */
    scoreTempoAvailable?: boolean;
    /**
     * The first tempo mark as printed: "二分音符 = 108", when it is not in quarter notes like bpm, or the word that the
     * default speed was taken from ("Vivace").
     */
    printedTempo?: string;
    totalBeats: number;
    tempoMap?: TempoPoint[];
    pdfUrl: string;
    totalPdfUrl?: string;
    pageUrls?: string[];
    musicXml?: string;
    practiceStatus?: PracticeStatus;
    hasBackground?: boolean;
    backgroundLoading?: boolean;
    backgroundStatus?: string;
  };
  timeline: MeasureOccurrence[];
  measureRects: MeasureRect[];
  partEvents: NoteEvent[];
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
  /** Keep a press on 「這小節怪怪的」; answers whether it was kept. */
  onReport?: (report: MeasureReport) => Promise<boolean>;
  youtubeLibrary?: YouTubeLibrary;
  /** Why the YouTube settings cannot be read, if they cannot; youtubeLibrary is then what was known before. */
  youtubeLibraryError?: string;
  /** The library's songs of other instruments: a video paired with one of them can still be paired with this song. */
  otherInstrumentSongIds?: ReadonlySet<string>;
  selectedVideoId?: string | null;
  onSelectVideo?: (videoId: string | null) => void;
  onYouTubeAction?: (action: string, payload: Record<string, unknown>) => Promise<YouTubeLibrary>;
  /** Fires once the first score page is ready (or immediately when there are no score page images). */
  onInitialPageReady?: () => void;
  /** From useLayoutMode(), which LibraryApp calls once for both screens; written as data-layout. */
  layoutMode?: LayoutMode;
  /**
   * Developer mode (LibraryApp turns it on with `?dev=1`).  Only here is the recognized score offered: players
   * never need it, and without this flag there is no score-source switch and the recognized score never shows.
   */
  devMode?: boolean;
  /** Developer mode only: the build the server runs, shown in a corner. */
  devBuild?: DevBuild | null;
  /** Developer mode only: the baseline the measure boxes are compared with, read by the library when it opened the song. */
  devBaseline?: DevBaseline | null;
};

/**
 * Map linear beat progress `[0, 1]` inside a single measure onto its visual horizontal
 * position `[0, 1]` using the measure's engraving-law beat curve (falling back to linear).
 */
export function evalBeatCurve(
  beatCurve: Array<[number, number]> | undefined,
  linearProgress: number,
): number {
  const clamped = Number.isFinite(linearProgress)
    ? Math.max(0, Math.min(1, linearProgress))
    : 0;
  if (!beatCurve || beatCurve.length < 2) return clamped;
  if (clamped <= beatCurve[0][0]) return Math.max(0, Math.min(1, beatCurve[0][1]));
  for (let i = 0; i < beatCurve.length - 1; i += 1) {
    const [b0, x0] = beatCurve[i];
    const [b1, x1] = beatCurve[i + 1];
    if (clamped <= b1) {
      const span = b1 - b0;
      const ratio = span > 1e-6 ? (clamped - b0) / span : 0;
      return Math.max(0, Math.min(1, x0 + ratio * (x1 - x0)));
    }
  }
  return Math.max(0, Math.min(1, beatCurve[beatCurve.length - 1][1]));
}

const defaultSongData: PracticeSongData = {
  song: { ...testSong, hasBackground: true, practiceStatus: "practicing" },
  timeline,
  measureRects,
  partEvents,
  backgroundEvents,
  metronomeEvents,
};

const defaultBackgroundVolume = .7;
const emptyLibrary = emptyYouTubeLibrary();
const noSongIds: ReadonlySet<string> = new Set();
const metronomeSoundKey = "independent-metronome-sound";
const scoreCountInKey = "score-count-in";

function readScoreCountIn(): boolean {
  try { return localStorage.getItem(scoreCountInKey) === "1"; } catch { return false; }
}

const colorHeadsKey = "cuescore:color-noteheads";
function readColorHeads(): boolean {
  try { return localStorage.getItem(colorHeadsKey) !== "off"; } catch { return true; }
}

/** localStorage key for the half-page look-ahead on this device, for every song: "0" is off, anything else on. */
const halfPageTurnKey = "score-half-page-turn";
function readHalfPageTurn(): boolean {
  try { return localStorage.getItem(halfPageTurnKey) !== "0"; } catch { return true; }
}

/** localStorage key for the clarinet sound chosen on this device, for every song. */
const clarinetVoiceKey = "clarinet-voice";

function readClarinetVoice(): ClarinetVoice {
  try {
    return localStorage.getItem(clarinetVoiceKey) === "standard" ? "standard" : "recorded";
  } catch {
    return "recorded";
  }
}

function readStoredSongVolumes(songId: string): {
  partVolume: number;
  backgroundVolume: number;
  metronomeOn: boolean;
} {
  const defaults = { partVolume: 1, backgroundVolume: defaultBackgroundVolume, metronomeOn: false };
  try {
    const stored = localStorage.getItem(`practice-settings:${songId}`);
    if (!stored) return defaults;
    const value = JSON.parse(stored);
    // Settings saved before songs had an instrument call the part's volume clarinetVolume.
    const savedPart = typeof value.partVolume === "number" ? value.partVolume : value.clarinetVolume;
    return {
      partVolume: typeof savedPart === "number" ? savedPart : defaults.partVolume,
      backgroundVolume: typeof value.backgroundVolume === "number" ? value.backgroundVolume : defaults.backgroundVolume,
      metronomeOn: typeof value.metronomeOn === "boolean" ? value.metronomeOn : defaults.metronomeOn,
    };
  } catch {
    return defaults;
  }
}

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

/** How fast this BPM is. The song's own tempo is exactly 1, also when it is no whole number: nobody chose another. */
const speedForBpm = (bpm: number, songBpm: number): number =>
  bpm === boundedPlaybackBpm(songBpm, songBpm, songBpm) ? 1 : bpm / Math.max(1, songBpm);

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

/** Where there is no measure. One object, so that asking again does not look like a change. */
const noOccurrence: MeasureOccurrence = { occurrenceId: "none", printedMeasureId: "none", printedNumber: 0, startBeat: 0, endBeat: 1, pass: 1 };

export function PracticePlayer({
  data = defaultSongData,
  onBack,
  canManageLibrary = false,
  practiceStatus,
  savingPracticeStatus = false,
  onPracticeStatusChange,
  onReport,
  youtubeLibrary = emptyLibrary,
  youtubeLibraryError = "",
  otherInstrumentSongIds = noSongIds,
  selectedVideoId = null,
  onSelectVideo,
  onYouTubeAction,
  onInitialPageReady,
  layoutMode = "desktop",
  devMode = false,
  devBuild = null,
  devBaseline = null,
}: PracticePlayerProps) {
  const { song, timeline, measureRects, partEvents, backgroundEvents, metronomeEvents } = data;
  const displayTitle = useMemo(() => formatDisplayTitle(song.title), [song.title]);
  const instrument = INSTRUMENTS[song.instrument];
  const recognizedSubtitle = `${instrument.subtitle} · 辨識五線譜`;
  const idPrefix = useId();
  const activePracticeStatus = normalizePracticeStatus(practiceStatus ?? song.practiceStatus);
  const hasRecognizedScore = devMode && Boolean(song.musicXml?.trim());
  const primaryEvents = useMemo(
    () => [...partEvents, ...metronomeEvents],
    [partEvents, metronomeEvents],
  );
  const allEvents = useMemo(
    () => [...partEvents, ...backgroundEvents, ...metronomeEvents],
    [partEvents, backgroundEvents, metronomeEvents],
  );
  const engineRef = useRef<PracticeAudioEngine | null>(null);
  const youtubeRef = useRef<YouTubePlayerHandle | null>(null);
  const frameRef = useRef<number | null>(null);
  const localPlayingRef = useRef(false);
  const youtubePlayingRef = useRef(false);
  const [openAtLast, setOpenAtLast] = useState(() => readOpenAtLast(deviceStorage()));
  const [playhead] = useState(() => {
    const created = createPlayheadBeat();
    if (openAtLast) created.set(openingBeat(readPracticePlace(deviceStorage(), song.songId), timeline));
    return created;
  });
  // Opening a song to look at it is not practice: nothing is written before the score or its video has played.
  const practisedRef = useRef(false);
  const [heard] = useState(createHeardMeasures);
  const loopRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const speedRef = useRef(1);
  const playlistSyncRef = useRef("");
  const needsInitialAudioLoad = primaryEvents.length > 0 && !getSharedAudioEngine().isPrepared(primaryEvents);
  const audioLoadingRef = useRef(needsInitialAudioLoad);
  const pendingPlayRef = useRef(false);
  const scorePlayRequest = useRef(0);
  const countInActiveRef = useRef(false);
  const youtubeLoadingRef = useRef(false);
  const youtubeMayPlayRef = useRef(false);
  const confirmVideoPause = useRef<((confirmed: boolean) => void) | null>(null);
  const metronomeButtonRef = useRef<HTMLButtonElement>(null);
  const metronomeAudioRef = useRef<IndependentMetronomeAudio | null>(null);
  const metronomeRequest = useRef(0);
  const metronomeActiveRef = useRef(false);
  const metronomeSettingsRef = useRef<MetronomeSettings | null>(null);
  const [initialVolumes] = useState(() => readStoredSongVolumes(song.songId));
  const lastPartVolumeRef = useRef(initialVolumes.partVolume > 0 ? initialVolumes.partVolume : 1);
  const lastBackgroundVolumeRef = useRef(
    initialVolumes.backgroundVolume > 0 ? initialVolumes.backgroundVolume : defaultBackgroundVolume,
  );
  const loadedVolumeSongIdRef = useRef(song.songId);
  const drawerButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const scoreMenuButtonRef = useRef<HTMLButtonElement>(null);
  const scoreMenuPanelRef = useRef<HTMLDivElement>(null);
  const tempoPanelRef = useRef<HTMLDivElement>(null);
  const tempoButtonRef = useRef<HTMLButtonElement>(null);

  const allVideoIds = useMemo(() => orderedYouTubeVideoIds(youtubeLibrary), [youtubeLibrary]);
  const scoreVideoIds = useMemo(() => allVideoIds.filter((videoId) => (
    videoSongIds(youtubeLibrary.videos[videoId]).includes(song.songId)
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
  const [countInOn, setCountInOn] = useState(readScoreCountIn);
  const [countInRemaining, setCountInRemaining] = useState<number | null>(null);
  const [youtubePlaying, setYouTubePlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [partVolume, setPartVolume] = useState(initialVolumes.partVolume);
  const [backgroundVolume, setBackgroundVolume] = useState(initialVolumes.backgroundVolume);
  const [metronomeOn, setMetronomeOn] = useState(initialVolumes.metronomeOn);
  const [metronomeSession, setMetronomeSession] = useState<{ songId: string; settings: MetronomeSettings } | null>(null);
  const [metronomeOpen, setMetronomeOpen] = useState(false);
  const [metronomeBeat, setMetronomeBeat] = useState(-1);
  const [metronomeStatus, setMetronomeStatus] = useState<"stopped" | "starting" | "playing">("stopped");
  const [metronomeError, setMetronomeError] = useState("");
  const [loopStart, setLoopStart] = useState<number | null>(null);
  const [loopEnd, setLoopEnd] = useState<number | null>(null);
  // B alone plays one bar using an implied A. On the score it shows the endpoint actually selected.
  const [loopStartIsImplicit, setLoopStartIsImplicit] = useState(false);
  const loopMarks = useMemo(() => (
    scoreLoopMarks(timeline, loopStartIsImplicit ? null : loopStart, loopEnd)
  ), [timeline, loopStart, loopEnd, loopStartIsImplicit]);
  // The whole-page / fit-width mode the person chose for this song, or null: then the screen's default applies
  // (fit width on an iPad held sideways, whole page elsewhere), and it follows the device as it turns.
  const [displayModeChoice, setDisplayModeChoice] = useState<DisplayMode | null>(null);
  // Which popover of the iPad and phone layouts is open: the 譜面 menu or the bar's tempo panel; one at a time.
  const [openPopover, setOpenPopover] = useState<"score" | "tempo" | null>(null);
  const [savedZoom, setSavedZoom] = useState<ScoreZoom>(readStoredZoom);
  const [colorHeads, setColorHeads] = useState(readColorHeads);
  const [halfPageTurnOn, setHalfPageTurnOn] = useState(readHalfPageTurn);
  const [scoreView, setScoreView] = useState<"real" | "recognized">("real");
  // Developer mode: draw every measure rectangle on the original score.
  const [devBoxesOn, setDevBoxesOn] = useState(false);
  const [devCompareView, setDevCompareView] = useState<CompareView>("after");
  const [showTotalScore, setShowTotalScore] = useState(false);
  const [audioReady, setAudioReady] = useState(false);
  const [audioLoading, setAudioLoading] = useState(needsInitialAudioLoad);
  const [firstPageReady, setFirstPageReady] = useState(false);
  const onInitialPageReadyRef = useRef(onInitialPageReady);
  onInitialPageReadyRef.current = onInitialPageReady;
  const initialPageNotifiedRef = useRef(false);
  const handleInitialPageReady = useCallback(() => {
    setFirstPageReady(true);
    if (!initialPageNotifiedRef.current) {
      initialPageNotifiedRef.current = true;
      onInitialPageReadyRef.current?.();
    }
  }, []);
  const [pendingPlay, setPendingPlay] = useState(false);
  const [youtubeLoading, setYouTubeLoading] = useState(false);
  // The person has pressed play on the video, or the iframe reports it playing or buffering, until it reports
  // paused, ended or cued, errors, or the video is closed or changed. It covers the moment between the press and the
  // first state report, and the buffering that follows a seek, when youtubePlaying alone is false.
  const [youtubeWanted, setYouTubeWanted] = useState(false);
  // iOS allows one audible media session, so while YouTube plays or is about to, the No Sleep clip yields to it.
  const awake = useScreenAwake(true, layoutMode, { suspended: youtubePlaying || youtubeLoading || youtubeWanted });
  const [youtubeTime, setYouTubeTime] = useState(0);
  const [youtubeDuration, setYouTubeDuration] = useState(0);
  const [youtubeRates, setYouTubeRates] = useState<number[]>([1]);
  const [youtubeRate, setYouTubeRate] = useState(1);
  const [youtubeError, setYouTubeError] = useState("");
  const [youtubeNotice, setYouTubeNotice] = useState("");
  const [practiceStatusError, setPracticeStatusError] = useState("");
  const [reportPress, setReportPress] = useState<ReportPress | null>(null);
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
  const [pagerHost, setPagerHost] = useState<HTMLDivElement | null>(null);
  const [mobileFooterHost, setMobileFooterHost] = useState<HTMLDivElement | null>(null);
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  const [followRevision, setFollowRevision] = useState(0);
  const [pageTurnCommand, setPageTurnCommand] = useState<PageTurnCommand>(null);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  // The iPad and phone control drawer (the desktop side panel, restyled): open or closed, and its tab.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("mix");
  const touchLayout = layoutMode !== "desktop";
  // The recognized score is on screen (what the score-viewport below draws), not the original with its measure boxes.
  const recognizedShown = scoreView === "recognized" && hasRecognizedScore && Boolean(song.musicXml);
  const scoreZoom = effectiveZoom(savedZoom, layoutMode);
  const landscape = useLandscape();
  const displayMode = effectiveDisplayMode(displayModeChoice, layoutMode, landscape);
  // The popovers belong to the touch layouts' bar and score line, which the desktop hides.
  const popover = touchLayout ? openPopover : null;
  useLayoutEffect(() => {
    if (popover !== "score") return;
    const panel = scoreMenuPanelRef.current;
    const scorePanel = panel?.closest<HTMLElement>(".score-panel");
    const header = panel?.closest<HTMLElement>(".score-header");
    if (!panel || !scorePanel) return;
    const fit = () => {
      const visibleBottom = window.visualViewport
        ? window.visualViewport.offsetTop + window.visualViewport.height
        : window.innerHeight;
      const room = Math.min(scorePanel.getBoundingClientRect().bottom, visibleBottom)
        - panel.getBoundingClientRect().top - 8;
      panel.style.maxHeight = `${Math.max(0, room)}px`;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(scorePanel);
    if (header) observer.observe(header);
    window.visualViewport?.addEventListener("resize", fit);
    fit();
    return () => {
      observer.disconnect();
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [popover]);
  // What does not fit between the bar and the edge of the screen can be scrolled to. The phone's bar is at the bottom.
  const tempoOpensUpwards = layoutMode === "mobile";
  useLayoutEffect(() => {
    const panel = tempoPanelRef.current;
    const bar = panel?.closest<HTMLElement>(".topbar");
    if (popover !== "tempo" || !panel || !bar) return;
    const fit = () => {
      const top = window.visualViewport?.offsetTop ?? 0;
      const bottom = top + (window.visualViewport?.height ?? window.innerHeight);
      const edge = bar.getBoundingClientRect();
      const room = tempoOpensUpwards ? edge.top - top : bottom - edge.bottom;
      panel.style.maxHeight = `${Math.max(0, room - 16)}px`;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    window.visualViewport?.addEventListener("resize", fit);
    fit();
    return () => {
      observer.disconnect();
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [popover, tempoOpensUpwards]);
  // Desktop only: the collapsible right column and the keyboard shortcut help.
  const column = useColumnCollapse(layoutMode);
  const [helpOpen, setHelpOpen] = useState(false);
  const helpVisible = helpOpen && !touchLayout;
  const drawerId = `${idPrefix}-drawer`;
  const playbackBpm = boundedPlaybackBpm(song.bpm * speed, song.bpm, song.bpm);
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
  // A video can be paired with one song of each instrument, so another instrument's song does not take it.
  const pairableVideoIds = useMemo(() => allVideoIds.filter((videoId) => (
    videoSongIds(youtubeLibrary.videos[videoId]).every((id) => otherInstrumentSongIds.has(id))
  )), [allVideoIds, otherInstrumentSongIds, youtubeLibrary.videos]);
  const hasUnpairedVideos = pairableVideoIds.length > 0;
  const youtubeOpen = youtubeOpenOverride ?? (youtubeAvailable || (canManageLibrary && hasUnpairedVideos));
  const knownPageCount = song.pageUrls?.length
    ? song.pageUrls.length
    : /\.(png|jpe?g|webp)$/i.test(song.pdfUrl) ? 1 : pdfPageCount;
  const unpairedVideoIds = useMemo(() => {
    const query = pairingQuery.trim().toLocaleLowerCase();
    return pairableVideoIds.filter((videoId) => {
      const title = youtubeLibrary.videos[videoId]?.title ?? "";
      return !query || title.toLocaleLowerCase().includes(query) || videoId.toLocaleLowerCase().includes(query);
    });
  }, [pairableVideoIds, pairingQuery, youtubeLibrary.videos]);
  const effectivePairingVideoId = unpairedVideoIds.includes(pairingVideoId) ? pairingVideoId : "";

  const occurrenceAt = useCallback((beat: number) => (
    timeline.find((item) => beat >= item.startBeat && beat < item.endBeat)
    ?? timeline[timeline.length - 1]
    ?? noOccurrence
  ), [timeline]);
  // The player is drawn again when the measure changes; within one, only what shows the playhead is.
  const currentOccurrence = usePlayheadBeat(playhead, occurrenceAt);
  const shape = useMemo(() => scoreShape(timeline), [timeline]);
  // Written measure by measure, so nothing is lost when Safari drops the page.
  useEffect(() => {
    if (!practisedRef.current || !timeline.length) return;
    writePracticePlace(deviceStorage(), song.songId, { version: 1, playedAt: Date.now(), shape, occurrenceId: currentOccurrence.occurrenceId });
  }, [currentOccurrence, localPlaying, shape, song.songId, timeline, youtubePlaying]);
  // Developer mode: the measure boxes in use and how they, and the MusicXML, differ from the baseline (if any).
  const devCompare = useMemo(() => {
    if (!devMode) return null;
    const after = measureBoxes(measureRects, printedNumbers(timeline));
    const ready = devBaseline?.state === "ready" ? devBaseline : null;
    const before = ready ? measureBoxes(ready.rects, printedNumbers(ready.timeline)) : null;
    const boxChanges = before ? compareMeasureBoxes(after, before) : [];
    const xmlChanges = ready?.musicXml && song.musicXml ? compareMusicXml(song.musicXml, ready.musicXml) : null;
    return { after, before, boxChanges, xmlChanges, boxRanges: changeRanges(boxChanges), xmlRanges: xmlChanges && changeRanges(xmlChanges) };
  }, [devBaseline, devMode, measureRects, song.musicXml, timeline]);
  const devBoxLayers = useMemo<DevBoxLayer[] | undefined>(() => (
    devCompare && devBoxesOn ? compareBoxLayers(devCompare.after, devCompare.before, devCompare.boxChanges, devCompareView) : undefined
  ), [devBoxesOn, devCompare, devCompareView]);
  const measureBoxesProps = devMode ? { measureBoxes: devBoxesOn, onMeasureBoxesChange: setDevBoxesOn } : {};
  const colorSwitch = !recognizedShown && measureRects.some((measure) => measure.noteStops?.length) ? (
    <button type="button" role="switch" className="theme-switch" aria-checked={colorHeads}
      onClick={() => {
        setColorHeads(!colorHeads);
        try { localStorage.setItem(colorHeadsKey, colorHeads ? "off" : "on"); } catch { /* Keep this session's choice. */ }
      }}>
      音符變色<span className="theme-switch-track" aria-hidden="true" />
    </button>
  ) : null;
  // Only page images can lie over each other; the pdf.js fallback turns whole pages.
  const halfTurnOffered = !recognizedShown && displayMode === "page" && (song.pageUrls?.length ?? 0) > 1;
  // Enlarged, the view follows the systems being played and the top of the page is out of sight.
  const enlarged = scoreZoom > 100;
  const halfTurnSwitch = halfTurnOffered ? (
    <button type="button" role="switch" className="theme-switch half-turn-switch" aria-checked={halfPageTurnOn}
      disabled={enlarged} aria-label="半頁預翻" title={enlarged ? undefined : "播放到最後兩行時，上半頁先換成下一頁"}
      onClick={() => {
        setHalfPageTurnOn(!halfPageTurnOn);
        try { localStorage.setItem(halfPageTurnKey, halfPageTurnOn ? "0" : "1"); } catch { /* Keep this session's choice. */ }
      }}>
      <span>半頁<span className="half-turn-long">預翻</span></span><span className="theme-switch-track" aria-hidden="true" />
    </button>
  ) : null;
  const halfTurnNote = halfTurnOffered && enlarged
    ? `放大時整頁翻頁，調回 100% ${halfPageTurnOn ? "就恢復" : "才能開啟"}半頁預翻`
    : null;
  const toggleOpenAtLast = () => {
    setOpenAtLast(!openAtLast);
    writeOpenAtLast(deviceStorage(), !openAtLast);
  };
  const openAtLastSwitch = (
    <button type="button" role="switch" className="theme-switch open-at-last-switch" aria-checked={openAtLast} onClick={toggleOpenAtLast}>
      記住上次小節<span className="theme-switch-track" aria-hidden="true" />
    </button>
  );
  const independentVisible = metronomeOpen && metronomeSession?.songId === song.songId;
  const currentOccurrenceIndex = Math.max(0, timeline.findIndex((item) => item.occurrenceId === currentOccurrence.occurrenceId));
  const atStart = usePlayheadBeat(playhead, (beat) => beat <= 0);
  const inLastMeasure = currentOccurrenceIndex >= timeline.length - 1;
  const halfTurnPlans = useMemo(() => {
    if (!halfTurnOffered || enlarged || !halfPageTurnOn) return { now: null, next: null };
    const options = {
      timeline, measures: measureRects, currentIndex: currentOccurrenceIndex,
      loop: loopStart !== null && loopEnd !== null ? { startBeat: loopStart, endBeat: loopEnd } : null,
    };
    return { now: localPlaying ? planHalfPageTurn(options) : null, next: nextHalfPageTurn(options) };
  }, [halfTurnOffered, enlarged, halfPageTurnOn, localPlaying, timeline, measureRects, currentOccurrenceIndex, loopStart, loopEnd]);
  const currentRect = measureRects.find((measure) => (
    (measure.printedMeasureIds ?? [measure.printedMeasureId]).includes(currentOccurrence.printedMeasureId)
  ));
  const orderedIdsInRect = currentRect?.printedMeasureIds ?? [currentOccurrence.printedMeasureId];
  const { startIndex: rectStartIndex, endIndex: rectEndIndex, startBeat: rectStartBeat, endBeat: rectEndBeat } = (
    measureOccurrenceSpan(timeline, currentOccurrenceIndex, orderedIdsInRect)
  );
  const measureProgressAt = (beat: number) => {
    const linear = (beat - rectStartBeat) / Math.max(.001, rectEndBeat - rectStartBeat);
    return rectStartIndex === rectEndIndex ? evalBeatCurve(currentRect?.beatCurve, linear) : linear;
  };
  const automaticLead = useMemo(() => {
    if (!devMode) return undefined;
    const emphasized = backgroundEvents.filter((event) => (
      (event.ensembleGain ?? 1) > 1.01
      && event.startBeat < currentOccurrence.endBeat
      && event.startBeat + event.durationBeats > currentOccurrence.startBeat
    ));
    return emphasized.find((event) => event.startBeat >= currentOccurrence.startBeat)?.partName
      ?? emphasized[emphasized.length - 1]?.partName
      ?? null;
  }, [backgroundEvents, currentOccurrence, devMode]);

  const saveSettings = useCallback((next?: Partial<{
    speed: number; playbackBpm: number; partVolume: number; backgroundVolume: number;
    metronomeOn: boolean; displayMode: DisplayMode | null;
  }>) => {
    // displayMode is the person's choice only (null when they have not made one), never the screen's default.
    const value = {
      version: practiceSettingsVersion, speed, playbackBpm, partVolume, backgroundVolume, metronomeOn,
      displayMode: displayModeChoice, ...next,
    };
    localStorage.setItem(`practice-settings:${song.songId}`, JSON.stringify(value));
  }, [speed, playbackBpm, partVolume, backgroundVolume, metronomeOn, displayModeChoice, song.songId]);

  useEffect(() => {
    if (loadedVolumeSongIdRef.current !== song.songId) {
      loadedVolumeSongIdRef.current = song.songId;
      const storedVolumes = readStoredSongVolumes(song.songId);
      setPartVolume(storedVolumes.partVolume);
      if (storedVolumes.partVolume > 0) lastPartVolumeRef.current = storedVolumes.partVolume;
      setBackgroundVolume(storedVolumes.backgroundVolume);
      if (storedVolumes.backgroundVolume > 0) lastBackgroundVolumeRef.current = storedVolumes.backgroundVolume;
      setMetronomeOn(storedVolumes.metronomeOn);
      volumesRef.current = {
        part: storedVolumes.partVolume,
        background: storedVolumes.backgroundVolume,
        metronome: storedVolumes.metronomeOn ? 1 : 0,
      };
      engineRef.current?.setVolumes(
        storedVolumes.partVolume,
        storedVolumes.backgroundVolume,
        storedVolumes.metronomeOn ? 1 : 0,
      );
    }
    try {
      const stored = localStorage.getItem(`practice-settings:${song.songId}`);
      if (!stored) {
        setSpeed(1);
        speedRef.current = 1;
        setDisplayModeChoice(null);
        return;
      }
      const value = JSON.parse(stored);
      setDisplayModeChoice(storedDisplayModeChoice(value));
      // Saving any setting also saves the BPM. At speed 1 nobody chose it: follow the score, whose tempo may have been corrected.
      const savedBpm = value.speed === 1 ? song.bpm : typeof value.playbackBpm === "number"
        ? value.playbackBpm
        : typeof value.speed === "number" ? song.bpm * value.speed : song.bpm;
      const nextSpeed = speedForBpm(boundedPlaybackBpm(savedBpm, song.bpm, song.bpm), song.bpm);
      setSpeed(nextSpeed);
      speedRef.current = nextSpeed;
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
    setYouTubeWanted(false);
  }, [activeVideoId]);

  useEffect(() => {
    if (!youtubeOpen || !activeVideoId) {
      youtubePlayingRef.current = false;
      setYouTubePlaying(false);
      setYouTubeWanted(false);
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

  // The notice floats over the YouTube section, so it leaves by itself. An error stays until it is dealt with.
  useEffect(() => {
    if (!youtubeNotice) return;
    const timeoutId = window.setTimeout(() => setYouTubeNotice(""), 6_000);
    return () => window.clearTimeout(timeoutId);
  }, [youtubeNotice]);

  // What was kept is said for a moment. That it was not stays until the next press.
  useEffect(() => {
    if (reportPress?.state !== "kept") return;
    const timeoutId = window.setTimeout(() => setReportPress(null), 6_000);
    return () => window.clearTimeout(timeoutId);
  }, [reportPress]);

  const [clarinetVoice, setClarinetVoice] = useState<ClarinetVoice>(readClarinetVoice);

  // Samples can take a while to load, and the volumes may change meanwhile: what waits for them reads this.
  const volumesRef = useRef({ part: partVolume, background: backgroundVolume, metronome: metronomeOn ? 1 : 0 });
  volumesRef.current = { part: partVolume, background: backgroundVolume, metronome: metronomeOn ? 1 : 0 };

  const ensureEngine = useCallback(async () => {
    const engine = getSharedAudioEngine();
    engineRef.current = engine;
    const initialVolumes = volumesRef.current;
    engine.setVolumes(initialVolumes.part, initialVolumes.background, initialVolumes.metronome);
    // Only the first preparation downloads megabytes of samples.  Later calls
    // (seek, tempo change) resolve immediately and must not flash a spinner.
    const downloading = !engine.isPrepared(allEvents);
    if (downloading) { audioLoadingRef.current = true; setAudioLoading(true); }
    try {
      await engine.prepare(allEvents);
    } finally {
      if (downloading) { audioLoadingRef.current = false; setAudioLoading(false); }
    }
    const { part, background, metronome } = volumesRef.current;
    engine.setVolumes(part, background, metronome);
    setAudioReady(true);
    return engine;
  }, [allEvents]);

  const readyBackgroundRef = useRef<NoteEvent[]>(
    backgroundEvents.length > 0 && getSharedAudioEngine().isPrepared(backgroundEvents) ? backgroundEvents : [],
  );
  const joinedBackgroundRef = useRef<NoteEvent[]>([]);
  const preparedCountInEvents = useRef<NoteEvent[] | null>(null);
  const waitForInitialPage = !recognizedShown && Boolean(song.pageUrls?.length || song.pdfUrl);
  useEffect(() => {
    if (!waitForInitialPage && !initialPageNotifiedRef.current) {
      initialPageNotifiedRef.current = true;
      onInitialPageReadyRef.current?.();
    }
  }, [waitForInitialPage]);
  useEffect(() => {
    const engine = getSharedAudioEngine();
    engineRef.current = engine;
    engine.setClarinetVoice(clarinetVoice);
    const { part, background, metronome } = volumesRef.current;
    engine.setVolumes(part, background, metronome);
    // Wait until the first page image finishes loading so multi-megabyte WAV
    // preloads do not compete with the visible score on HTTP/1.1 connections.
    if (waitForInitialPage && !firstPageReady) return;
    engine.cancelUnusedPreloads(allEvents);
    const syncLateBackground = () => {
      if (backgroundEvents.length === 0) return;
      readyBackgroundRef.current = backgroundEvents;
      if (countInActiveRef.current) {
        if (joinedBackgroundRef.current !== backgroundEvents) {
          joinedBackgroundRef.current = backgroundEvents;
          preparedCountInEvents.current = allEvents;
          engine.updateCountInScore(allEvents);
        }
      } else if (localPlayingRef.current && joinedBackgroundRef.current !== backgroundEvents) {
        joinedBackgroundRef.current = backgroundEvents;
        engine.addBackgroundEvents(backgroundEvents);
      }
    };
    if (engine.isPrepared(allEvents)) {
      // Also clears the flag if an earlier score's preload was cancelled after
      // it had already finished, which would otherwise strand the spinner.
      audioLoadingRef.current = false;
      setAudioLoading(false);
      syncLateBackground();
      return;
    }
    let cancelled = false;
    const needsPrimary = !engine.isPrepared(primaryEvents);
    if (needsPrimary) {
      audioLoadingRef.current = true;
      setAudioLoading(true);
    } else if (audioLoadingRef.current) {
      audioLoadingRef.current = false;
      setAudioLoading(false);
    }
    void (async () => {
      try {
        if (needsPrimary) {
          await engine.preload(primaryEvents);
          if (cancelled) return;
          // Unlock playback immediately once the primary voice and metronome are ready
          // instead of waiting for multi-megabyte accompaniment WAVs.
          audioLoadingRef.current = false;
          setAudioLoading(false);
        }
        if (backgroundEvents.length > 0 && !engine.isPrepared(allEvents)) {
          await engine.preload(allEvents);
        }
        if (!cancelled) {
          syncLateBackground();
        }
      } finally {
        if (!cancelled) {
          audioLoadingRef.current = false;
          setAudioLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [allEvents, backgroundEvents, clarinetVoice, firstPageReady, primaryEvents, waitForInitialPage]);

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

  const startEngineAt = useCallback(async (beat: number, nextSpeed = speedRef.current, countIn = false) => {
    const request = ++scorePlayRequest.current;
    const engine = await ensureEngine();
    if (request !== scorePlayRequest.current) return false;
    const { start, end } = loopRef.current;
    const loop = start !== null && end !== null ? { startBeat: start, endBeat: end } : null;
    const startBeat = loop && beat >= loop.endBeat ? loop.startBeat : beat;
    await engine.play({
      bpm: song.bpm,
      speed: nextSpeed,
      startBeat,
      stopBeat: song.totalBeats,
      loop,
      events: allEvents,
      tempoMap: song.tempoMap,
      countIn: countIn ? { timeSignature: occurrenceAt(startBeat).timeSignature } : undefined,
    });
    if (request !== scorePlayRequest.current) return false;
    joinedBackgroundRef.current = backgroundEvents;
    // A band can finish loading while play() itself is awaiting the audio context.
    if (countIn) {
      if (preparedCountInEvents.current && preparedCountInEvents.current !== allEvents) {
        joinedBackgroundRef.current = readyBackgroundRef.current;
        engine.updateCountInScore(preparedCountInEvents.current);
      }
    } else if (readyBackgroundRef.current.length > 0 && readyBackgroundRef.current !== backgroundEvents) {
      joinedBackgroundRef.current = readyBackgroundRef.current;
      engine.addBackgroundEvents(readyBackgroundRef.current);
    }
    return true;
  }, [allEvents, backgroundEvents, ensureEngine, occurrenceAt, song.bpm, song.tempoMap, song.totalBeats]);

  const beginLocalPlayback = useCallback(() => {
    practisedRef.current = true;
    localPlayingRef.current = true;
    setLocalPlaying(true);
    setFollowRevision((revision) => revision + 1);
    heard.start(performance.now());
  }, [heard]);

  const animate = useCallback(function tick() {
    const engine = engineRef.current;
    if (!engine) return;
    if (countInActiveRef.current) {
      const remaining = engine.countInRemaining();
      setCountInRemaining(remaining);
      if (remaining !== null) {
        frameRef.current = requestAnimationFrame(tick);
        return;
      }
      countInActiveRef.current = false;
      beginLocalPlayback();
      preparedCountInEvents.current = null;
    }
    if (!localPlayingRef.current) return;
    const beat = engine.currentBeat();
    if (beat >= song.totalBeats) {
      engine.stop();
      localPlayingRef.current = false;
      joinedBackgroundRef.current = [];
      playhead.set(0);
      setLocalPlaying(false);
      return;
    }
    playhead.set(beat);
    heard.sounding(occurrenceAt(beat), performance.now());
    frameRef.current = requestAnimationFrame(tick);
  }, [beginLocalPlayback, heard, occurrenceAt, playhead, song.totalBeats]);

  const stopLocalPlayback = useCallback(() => {
    scorePlayRequest.current++;
    pendingPlayRef.current = false;
    setPendingPlay(false);
    countInActiveRef.current = false;
    preparedCountInEvents.current = null;
    setCountInRemaining(null);
    const engine = engineRef.current;
    if (localPlayingRef.current && engine) playhead.set(Math.min(engine.currentBeat(), song.totalBeats));
    engine?.stop();
    stopAnimation();
    localPlayingRef.current = false;
    joinedBackgroundRef.current = [];
    setLocalPlaying(false);
  }, [playhead, song.totalBeats, stopAnimation]);

  const toggleLocalPlayback = useCallback(async () => {
    if (localPlayingRef.current || countInActiveRef.current) {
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
    const beat = playhead.get();
    if (
      activeLoop.start !== null
      && activeLoop.end !== null
      && (beat < activeLoop.start || beat >= activeLoop.end - .01)
    ) {
      playhead.set(activeLoop.start);
    } else if (beat >= song.totalBeats - .01) {
      playhead.set(0);
    }
    countInActiveRef.current = countInOn;
    if (countInOn) {
      setCountInRemaining(0);
      // The count-in is for finding the place: show the bar it leads to, also after someone turned to another page.
      setFollowRevision((revision) => revision + 1);
    }
    const request = scorePlayRequest.current + 1;
    try {
      if (!await startEngineAt(playhead.get(), undefined, countInOn)) return;
    } catch (error) {
      if (request === scorePlayRequest.current) stopLocalPlayback();
      throw error;
    }
    if (countInOn) {
      setCountInRemaining(engineRef.current?.countInRemaining() ?? 0);
    } else {
      beginLocalPlayback();
    }
    frameRef.current = requestAnimationFrame(animate);
  }, [animate, beginLocalPlayback, countInOn, playhead, song.totalBeats, startEngineAt, stopIndependentMetronome, stopLocalPlayback]);

  useEffect(() => {
    if (audioLoading || !pendingPlay || !pendingPlayRef.current || localPlayingRef.current) return;
    pendingPlayRef.current = false;
    setPendingPlay(false);
    void toggleLocalPlayback();
  }, [audioLoading, pendingPlay, toggleLocalPlayback]);

  const seekToBeat = useCallback((beat: number) => {
    if (countInActiveRef.current) stopLocalPlayback();
    const bounded = Math.max(0, Math.min(Math.max(0, song.totalBeats - .001), beat));
    playhead.set(bounded);
    heard.moved();
    setFollowRevision((revision) => revision + 1);
    if (localPlayingRef.current) {
      void startEngineAt(bounded);
    }
  }, [heard, playhead, song.totalBeats, startEngineAt, stopLocalPlayback]);

  const stepPrevMeasure = useCallback(() => {
    if (!timeline.length) return;
    const beat = playhead.get();
    const occ = occurrenceAt(beat);
    const idx = Math.max(0, timeline.findIndex((item) => item.occurrenceId === occ.occurrenceId));
    if (localPlayingRef.current && beat > occ.startBeat + 0.5) {
      seekToBeat(occ.startBeat);
    } else {
      const prev = timeline[Math.max(0, idx - 1)];
      if (prev) seekToBeat(prev.startBeat);
    }
  }, [occurrenceAt, playhead, seekToBeat, timeline]);

  const stepNextMeasure = useCallback(() => {
    if (!timeline.length) return;
    const occ = occurrenceAt(playhead.get());
    const idx = Math.max(0, timeline.findIndex((item) => item.occurrenceId === occ.occurrenceId));
    const next = timeline[idx + 1];
    if (next) seekToBeat(next.startBeat);
  }, [occurrenceAt, playhead, seekToBeat, timeline]);

  const seekYouTube = useCallback((seconds: number) => {
    const bounded = Math.max(0, Math.min(youtubeDuration || seconds, seconds));
    youtubeRef.current?.seek(bounded);
    setYouTubeTime(bounded);
  }, [youtubeDuration]);

  const onMeasureClick = useCallback((measureId: string, upcoming = false) => {
    const { start, end } = loopRef.current;
    const ahead = upcoming ? nextOccurrenceOf(
      timeline, timeline.indexOf(occurrenceAt(playhead.get())),
      measureRects.find((measure) => (measure.printedMeasureIds ?? [measure.printedMeasureId]).includes(measureId)),
      start !== null && end !== null ? { startBeat: start, endBeat: end } : null,
    ) : undefined;
    const next = ahead ?? occurrenceForMeasureClick(timeline, playhead.get(), measureId);
    if (next) seekToBeat(next.startBeat);
  }, [measureRects, occurrenceAt, playhead, seekToBeat, timeline]);

  const changeBpm = useCallback((value: number) => {
    const nextBpm = boundedPlaybackBpm(value, playbackBpm, song.bpm);
    const next = speedForBpm(nextBpm, song.bpm);
    const changed = next !== speedRef.current;
    if (changed && countInActiveRef.current) stopLocalPlayback();
    if (changed && localPlayingRef.current && engineRef.current) playhead.set(engineRef.current.currentBeat());
    speedRef.current = next;
    setSpeed(next);
    saveSettings({ speed: next, playbackBpm: nextBpm });
    if (changed && localPlayingRef.current) void startEngineAt(playhead.get(), next);
  }, [playbackBpm, playhead, saveSettings, song.bpm, startEngineAt, stopLocalPlayback]);

  const toggleRecordedClarinet = useCallback(async () => {
    const next: ClarinetVoice = clarinetVoice === "recorded" ? "standard" : "recorded";
    setClarinetVoice(next);
    try { localStorage.setItem(clarinetVoiceKey, next); } catch { /* it then holds until the page is closed */ }
    getSharedAudioEngine().setClarinetVoice(next);
    if (!localPlayingRef.current && !countInActiveRef.current) return;
    // What sounds goes on while the samples load. The notes already scheduled are then played again with the new sound.
    const request = scorePlayRequest.current;
    const engine = await ensureEngine();
    if (request !== scorePlayRequest.current) return;
    if (countInActiveRef.current) {
      // The count goes on and the first beat stays when it was: only the notes waiting for it change.
      engine.updateCountInScore(preparedCountInEvents.current ?? allEvents);
    } else if (localPlayingRef.current) {
      playhead.set(engine.currentBeat());
      void startEngineAt(playhead.get());
    }
  }, [allEvents, clarinetVoice, ensureEngine, playhead, startEngineAt]);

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
    if (playing) practisedRef.current = true;
    setYouTubePlaying(playing);
    if (state === 1 || state === 3) setYouTubeWanted(true);
    else if (state === 0 || state === 2 || state === 5) setYouTubeWanted(false);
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
    setYouTubeWanted(true);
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
    const beat = localPlayingRef.current ? engineRef.current?.currentBeat() ?? playhead.get() : playhead.get();
    const hasTempo = song.scoreTempoAvailable !== false || song.printedTempo !== undefined || speedRef.current !== 1;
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
      // The link added a list only if it names the one the library now has: YouTube's own mixes (list=RD…) add just the video.
      setYouTubeNotice(nextLibrary.playlist && url.includes(`list=${nextLibrary.playlist.playlistId}`)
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

  const togglePartMute = () => {
    if (partVolume > 0) {
      lastPartVolumeRef.current = partVolume;
      setPartVolume(0);
      saveSettings({ partVolume: 0 });
    } else {
      const restored = lastPartVolumeRef.current > 0 ? lastPartVolumeRef.current : 1;
      setPartVolume(restored);
      saveSettings({ partVolume: restored });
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
    if (countInActiveRef.current) stopLocalPlayback();
    const start = currentOccurrence.startBeat;
    const retainedEnd = loopRef.current.end && loopRef.current.end > start ? loopRef.current.end : null;
    const wasLooping = loopRef.current.end !== null;
    setLoopStart(start); setLoopEnd(retainedEnd);
    setLoopStartIsImplicit(false);
    loopRef.current = { start, end: retainedEnd };
    if (wasLooping && localPlayingRef.current) void startEngineAt(playhead.get());
  };
  const setB = () => {
    if (countInActiveRef.current) stopLocalPlayback();
    const { start: existingStart, end: existingEnd } = loopRef.current;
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
    if (existingStart === null || start !== existingStart || end !== existingEnd) {
      setLoopStartIsImplicit(existingStart === null);
    }
    loopRef.current = { start, end };
    if (localPlayingRef.current) void startEngineAt(playhead.get());
  };
  const clearLoop = () => {
    if (countInActiveRef.current && loopRef.current.start !== null) stopLocalPlayback();
    setLoopStart(null); setLoopEnd(null);
    setLoopStartIsImplicit(false);
    loopRef.current = { start: null, end: null };
    if (localPlayingRef.current) void startEngineAt(playhead.get());
  };

  /** Close the open popover; `refocus` (完成, Escape) puts the focus back on the button that opened it. */
  const closePopover = (refocus = false) => {
    if (refocus) (popover === "tempo" ? tempoButtonRef : scoreMenuButtonRef).current?.focus({ preventScroll: true });
    setOpenPopover(null);
  };
  const togglePopover = (which: "score" | "tempo") => setOpenPopover(popover === which ? null : which);

  const closeDrawer = useCallback(() => {
    // The drawer turns inert once closed: hand the focus back to the bar's 控制 button first.
    if (typeof document !== "undefined" && drawerRef.current?.contains(document.activeElement)) {
      drawerButtonRef.current?.focus({ preventScroll: true });
    }
    setDrawerOpen(false);
  }, []);
  // Dragging the head of the open drawer down (sheets) or right (side panel) closes it.
  useDrawerDrag({ drawerRef, layoutMode, open: drawerOpen, onClose: closeDrawer });

  const selectDrawerTab = (tab: DrawerTab) => {
    setDrawerTab(tab);
    // Each tab starts at its top: the drawer is one scroller for all four, and the last tab's offset would cut this one off.
    if (drawerRef.current) drawerRef.current.scrollTop = 0;
    // The metronome tab shows the independent metronome itself, so choosing it opens one.
    if (tab === "metronome" && !independentVisible) openIndependentMetronome();
  };

  /** A tab panel of the drawer; on the desktop the wrapper is display: contents and carries no tab roles. */
  const drawerPanelProps = (tab: DrawerTab) => (touchLayout ? {
    id: drawerPanelId(idPrefix, tab),
    role: "tabpanel",
    "aria-labelledby": drawerTabId(idPrefix, tab),
    "data-active": drawerTab === tab,
    inert: drawerTab !== tab || undefined,
  } : {});

  const changePracticeStatus = (status: PracticeStatus) => {
    if (status === activePracticeStatus || !onPracticeStatusChange) return;
    setPracticeStatusError("");
    void Promise.resolve(onPracticeStatusChange(status)).catch((reason) => {
      setPracticeStatusError(reason instanceof Error ? reason.message : "無法更新練習狀態");
    });
  };

  const whatSounded = (): MeasureReport => {
    const measures = heard.justHeard(currentOccurrence);
    return {
      measures: measures.map((measure) => measure.printedNumber),
      measureIds: measures.map((measure) => measure.printedMeasureId),
      pass: measures[measures.length - 1].pass,
      playing: localPlaying || youtubePlaying,
      led: youtubePlaying && !localPlaying ? "video" : "score",
      bpm: playbackBpm,
      partVolume,
      backgroundVolume,
    };
  };

  const reportMeasures = async () => {
    if (!onReport || reportPress?.state === "sending") return;
    // What was not kept is sent again as it was: other measures have sounded since.
    const report = reportPress?.state === "lost" ? reportPress.report : whatSounded();
    setReportPress({ report, state: "sending" });
    setReportPress({ report, state: await onReport(report) ? "kept" : "lost" });
  };

  const changeDisplayMode = (mode: DisplayMode) => {
    setDisplayModeChoice(mode);
    saveSettings({ displayMode: mode });
  };

  const changeScoreZoom = (zoom: ScoreZoom) => {
    setSavedZoom(zoom);
    writeStoredZoom(zoom);
  };

  const changePartVolume = (value: number) => {
    if (value > 0) lastPartVolumeRef.current = value;
    setPartVolume(value);
    saveSettings({ partVolume: value });
  };

  const changeBackgroundVolume = (value: number) => {
    if (value > 0) lastBackgroundVolumeRef.current = value;
    setBackgroundVolume(value);
    saveSettings({ backgroundVolume: value });
  };

  const toggleScoreCountIn = () => {
    const enabled = !countInOn;
    setCountInOn(enabled);
    if (!enabled && countInActiveRef.current) stopLocalPlayback();
    try { localStorage.setItem(scoreCountInKey, enabled ? "1" : "0"); } catch { /* applies in this session */ }
  };

  const toggleScoreMetronome = () => {
    const next = !metronomeOn; setMetronomeOn(next); saveSettings({ metronomeOn: next });
    engineRef.current?.setVolumes(partVolume, backgroundVolume, next ? 1 : 0);
  };

  const handleYouTubeReady = ({ duration, rates, title }: { duration: number; rates: number[]; title: string }) => {
    if (duration > 0) setYouTubeDuration(duration);
    setYouTubeRates(rates.length ? rates : [1]);
    if (title) setLiveVideoTitle(title);
    setYouTubeError("");
    setYouTubeLoading(false);
  };

  const handleYouTubeRate = (rate: number, rates: number[]) => {
    setYouTubeRate(rate);
    setYouTubeRates(rates.length ? rates : [1]);
    if (activeVideoId) localStorage.setItem(`youtube-rate:${activeVideoId}`, String(rate));
  };

  const handleYouTubeError = (code: number | "network" | "autoplay") => {
    youtubeMayPlayRef.current = false;
    confirmVideoPause.current?.(true);
    setYouTubeError(youtubeErrorText(code));
    setYouTubeLoading(false);
    setYouTubeWanted(false);
  };

  useEffect(() => {
    engineRef.current?.setVolumes(partVolume, backgroundVolume, metronomeOn ? 1 : 0);
  }, [partVolume, backgroundVolume, metronomeOn]);

  useEffect(() => () => {
    scorePlayRequest.current++;
    pendingPlayRef.current = false;
    countInActiveRef.current = false;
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

  const countInVisible = countInRemaining !== null;
  useEffect(() => {
    if (!countInVisible) return;
    const cancel = () => {
      if (countInActiveRef.current) stopLocalPlayback();
    };
    const visibilityChanged = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("pagehide", cancel);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("pagehide", cancel);
    };
  }, [countInVisible, stopLocalPlayback]);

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

  const requestPageTurn = (direction: "prev" | "next") => {
    if (recognizedShown) return;
    if (displayMode === "page" && knownPageCount <= 1) return;
    setPageTurnCommand((prev) => ({ seq: (prev?.seq ?? 0) + 1, direction }));
  };

  // The one keydown listener (playerShortcuts.ts has the key map and its guards). The right column
  // and the help are desktop-only, so on the iPad and phone their keys do nothing.
  usePlayerShortcuts({
    blocked: showTotalScore,
    helpOpen: helpVisible,
    metronomeVisible: independentVisible,
    displayMode,
    onEscape: () => {
      if (popover) closePopover(true);
      else if (helpVisible) setHelpOpen(false);
      else if (countInActiveRef.current) stopLocalPlayback();
      else if (independentVisible) closeIndependentMetronome();
      else if (touchLayout && drawerOpen) closeDrawer();
    },
    actions: {
      togglePlay: () => void toggleLocalPlayback(),
      prevMeasure: stepPrevMeasure,
      nextMeasure: stepNextMeasure,
      prevPage: recognizedShown || (displayMode === "page" && knownPageCount <= 1) ? undefined : () => requestPageTurn("prev"),
      nextPage: recognizedShown || (displayMode === "page" && knownPageCount <= 1) ? undefined : () => requestPageTurn("next"),
      restart: () => seekToBeat(0),
      setA,
      setB,
      clearLoop,
      bpmDown: () => changeBpm(playbackBpm - 1),
      bpmUp: () => changeBpm(playbackBpm + 1),
      bpmReset: () => changeBpm(song.bpm),
      toggleBeat: toggleScoreMetronome,
      toggleColumn: column.collapsible ? column.toggle : undefined,
      showHelp: touchLayout ? undefined : () => setHelpOpen((open) => !open),
    },
  });

  useEffect(() => {
    // Opening the drawer puts the keyboard focus on its selected tab.
    if (!touchLayout || !drawerOpen || typeof document === "undefined") return;
    document.getElementById(drawerTabId(idPrefix, drawerTab))?.focus({ preventScroll: true });
  }, [drawerOpen, drawerTab, idPrefix, touchLayout]);

  const safeSpeed = Math.max(.05, speed);
  // What the reset buttons go back to: 原速 only when the score gives a tempo.
  const usesDefaultTempo = song.scoreTempoAvailable === false;
  const songTempo = {
    baseBpm: song.bpm,
    bpm: boundedPlaybackBpm(song.bpm, song.bpm, song.bpm),
    usesDefault: usesDefaultTempo,
    label: `${usesDefaultTempo ? "預設" : "原速"} ${Math.round(song.bpm)} BPM`,
    printed: song.printedTempo,
  };
  const secondsAt = (beat: number) => beatToScoreSeconds(beat, song.tempoMap, song.bpm) / safeSpeed;

  const loopStartMeasure = loopStart === null ? null : occurrenceAt(loopStart).printedNumber;
  const loopEndMeasure = loopEnd === null ? null : occurrenceAt(Math.max(0, loopEnd - .01)).printedNumber;

  const independentMetronome = independentVisible && metronomeSession ? (
    <IndependentMetronome
      id={`${idPrefix}-independent-metronome`} settings={metronomeSession.settings}
      beat={metronomeBeat} status={metronomeStatus} error={metronomeError}
      onClose={closeIndependentMetronome} onChange={changeIndependentSettings}
      onToggle={() => void toggleIndependentMetronome()}
    />
  ) : null;

  // Choosing which boxes to compare, or a changed measure, also turns the boxes on. The box switch is not offered while
  // the recognized score is shown; a MusicXML change chosen there leaves the boxes as they were, for the way back.
  const chooseCompareView = (view: CompareView) => {
    setDevCompareView(view);
    setDevBoxesOn(true);
  };
  const jumpToChange = (change: MeasureChange) => {
    if (!devCompare) return;
    if (!recognizedShown) setDevBoxesOn(true);
    const measureId = jumpTarget(change, devCompare.after, devCompare.before);
    if (measureId) onMeasureClick(measureId);
  };

  const reportButton = canManageLibrary && onReport
    ? <ReportButton reportPress={reportPress} onReport={() => void reportMeasures()} />
    : undefined;

  // Keep focus order aligned with the controls in both layouts. The mixer is stateless.
  const mixer = (
    <MixCard
      idPrefix={idPrefix}
      instrument={instrument.id}
      partVolume={partVolume}
      backgroundVolume={backgroundVolume}
      hasBackground={song.hasBackground}
      backgroundLoading={song.backgroundLoading}
      automaticLead={automaticLead}
      reportButton={touchLayout ? reportButton : undefined}
      metronomeOn={metronomeOn}
      countInOn={countInOn}
      onToggleCountIn={toggleScoreCountIn}
      onPartVolumeChange={changePartVolume}
      onBackgroundVolumeChange={changeBackgroundVolume}
      onTogglePartMute={togglePartMute}
      onToggleBackgroundMute={toggleBackgroundMute}
      onToggleMetronome={toggleScoreMetronome}
      recordedClarinet={clarinetVoice === "recorded"}
      onToggleRecordedClarinet={() => void toggleRecordedClarinet()}
      openAtLast={openAtLast}
      onToggleOpenAtLast={touchLayout ? undefined : toggleOpenAtLast}
    />
  );
  return (
    <main
      className="practice-app"
      data-layout={layoutMode}
      data-drawer={touchLayout ? (drawerOpen ? "open" : "closed") : undefined}
      data-column={column.collapsed ? "collapsed" : undefined}
    >
      <PlayerTopBar
        title={displayTitle}
        onBack={onBack}
        activePracticeStatus={activePracticeStatus}
        savingPracticeStatus={savingPracticeStatus}
        onChangePracticeStatus={canManageLibrary && onPracticeStatusChange ? changePracticeStatus : undefined}
        onShowShortcuts={touchLayout ? undefined : () => setHelpOpen(true)}
      >
        <PlayerBarControls
          measureNumber={currentOccurrence.printedNumber}
          localPlaying={localPlaying}
          countInRemaining={countInRemaining}
          audioLoading={audioLoading}
          pendingPlay={pendingPlay}
          onTogglePlay={toggleLocalPlayback}
          onPreviousMeasure={stepPrevMeasure}
          onNextMeasure={stepNextMeasure}
          atStart={atStart}
          inLastMeasure={inLastMeasure}
          playbackBpm={playbackBpm}
          onChangeBpm={changeBpm}
          loopStartMeasure={loopStartMeasure}
          loopEndMeasure={loopEndMeasure}
          onSetA={setA}
          onSetB={setB}
          onClearLoop={clearLoop}
          tempoOpen={popover === "tempo"}
          tempoId={`${idPrefix}-tempo`}
          tempoButtonRef={tempoButtonRef}
          onToggleTempo={() => togglePopover("tempo")}
          tempoPopover={popover === "tempo" && (
            <TempoPopover
              id={`${idPrefix}-tempo`} panelRef={tempoPanelRef} playbackBpm={playbackBpm} songTempo={songTempo}
              onChangeBpm={changeBpm} onClose={closePopover}
            />
          )}
          drawerOpen={drawerOpen}
          drawerId={drawerId}
          drawerButtonRef={drawerButtonRef}
          onToggleDrawer={() => {
            setOpenPopover(null);
            if (drawerOpen) closeDrawer();
            else {
              if (drawerTab === "mix" && drawerRef.current) drawerRef.current.scrollTop = 0;
              setDrawerOpen(true);
            }
          }}
        />
      </PlayerTopBar>

      {awake.showTip && <ScreenAwakeTip onDismiss={awake.dismissTip} />}

      <section className="workspace">
        <div className="score-panel">
          <ScoreHeader
            pagerRef={layoutMode === "tablet" ? setPagerHost : undefined}
            title={displayTitle}
            onBack={onBack}
            scoreView={scoreView}
            hasRecognizedScore={hasRecognizedScore}
            displayMode={displayMode}
            zoom={scoreZoom}
            menuOpen={popover === "score"}
            menuId={`${idPrefix}-score-menu`}
            menuButtonRef={scoreMenuButtonRef}
            onToggleMenu={() => togglePopover("score")}
          >
            {popover === "score" && (
              <ScoreViewMenu
                id={`${idPrefix}-score-menu`}
                panelRef={scoreMenuPanelRef}
                scoreView={scoreView}
                hasRecognizedScore={hasRecognizedScore}
                displayMode={displayMode}
                zoom={scoreZoom}
                onScoreViewChange={setScoreView}
                onDisplayModeChange={changeDisplayMode}
                onZoomChange={changeScoreZoom}
                onClose={closePopover}
                colorSwitch={colorSwitch}
                halfTurnSwitch={halfTurnSwitch}
                halfTurnNote={halfTurnNote}
                openAtLastSwitch={openAtLastSwitch}
                {...measureBoxesProps}
              />
            )}
          </ScoreHeader>
          <ScoreToolbar
            pagerRef={layoutMode === "desktop" ? setPagerHost : undefined}
            subtitle={devMode ? song.subtitle : instrument.subtitle}
            recognizedSubtitle={recognizedSubtitle}
            scoreView={scoreView}
            hasRecognizedScore={hasRecognizedScore}
            totalPdfUrl={song.totalPdfUrl}
            knownPageCount={knownPageCount}
            displayMode={displayMode}
            metronomeButtonRef={metronomeButtonRef}
            metronomeOpen={independentVisible}
            metronomeId={`${idPrefix}-independent-metronome`}
            onToggleMetronome={openIndependentMetronome}
            onShowTotalScore={() => setShowTotalScore(true)}
            onScoreViewChange={setScoreView}
            onDisplayModeChange={changeDisplayMode}
            colorSwitch={colorSwitch}
            halfTurnSwitch={halfTurnSwitch}
            {...measureBoxesProps}
          />
          {!touchLayout && independentMetronome && <div className="metronome-dock">{independentMetronome}</div>}
          {devCompare && devBaseline && (
            <DevComparePanel
              baseline={devBaseline}
              recognized={recognizedShown}
              originalName="原始 PDF"
              view={devCompareView}
              boxRanges={devCompare.boxRanges}
              boxCount={devCompare.boxChanges.length}
              xmlRanges={devCompare.xmlRanges}
              xmlCount={devCompare.xmlChanges?.length ?? 0}
              onViewChange={chooseCompareView}
              onJump={jumpToChange}
            />
          )}
          <div className="score-stage">
            <div className="score-viewport" data-score-zoom={zoomAttribute(scoreZoom)}>
              {recognizedShown && song.musicXml ? (
                <RecognizedScore
                  musicXml={song.musicXml}
                  timeline={timeline}
                  currentOccurrence={currentOccurrence}
                  loopMarks={loopMarks}
                  playhead={playhead}
                  onMeasureClick={onMeasureClick}
                />
              ) : (
                <PdfScore
                  pdfUrl={song.pdfUrl}
                  pageUrls={song.pageUrls}
                  measures={measureRects}
                  currentMeasureId={currentOccurrence.printedMeasureId}
                  currentMeasureNumber={currentOccurrence.printedNumber}
                  loopMarks={loopMarks}
                  playheadLine={(
                    <PlayheadLine playhead={playhead} progressAt={measureProgressAt}
                      noteStops={currentRect?.noteStops}
                      startBeat={rectStartBeat} colorHeads={colorHeads} />
                  )}
                  displayMode={displayMode}
                  zoom={scoreZoom}
                  onMeasureClick={onMeasureClick}
                  pagerHost={layoutMode === "mobile" ? mobileFooterHost : pagerHost}
                  overlayHost={overlayHost}
                  showSideButtons={layoutMode !== "mobile"}
                  inlinePageButtons={layoutMode === "mobile"}
                  onPageCount={setPdfPageCount}
                  onInitialPageReady={handleInitialPageReady}
                  devBoxes={devBoxLayers}
                  isPlaying={localPlaying}
                  followRevision={followRevision}
                  pageTurnCommand={pageTurnCommand}
                  halfPageTurn={halfTurnPlans.now}
                  nextHalfPageTurn={halfTurnPlans.next}
                />
              )}
            </div>
            <div className="score-overlay-host" ref={setOverlayHost} />
            {devMode && <DevBuildStamp build={devBuild} />}
          </div>
          {layoutMode === "mobile" && <div className="score-footer-host" ref={setMobileFooterHost} />}
          {showTotalScore && song.totalPdfUrl && <TotalScoreReview title={displayTitle} pdfUrl={song.totalPdfUrl} onClose={() => setShowTotalScore(false)} />}
        </div>

        {/* Bottom sheets (iPad portrait, phone) dim the score behind them; a tap there closes the drawer. */}
        {touchLayout && drawerOpen && <div className="drawer-scrim" role="presentation" onClick={closeDrawer} />}

        {/*
          The desktop side panel and the touch drawer are this one element. A closed drawer is moved off
          screen and made inert; nothing in it is unmounted or display:none, so the YouTube player keeps running.
          The desktop's collapsed column works the same way: the controls (control-panel-body) go inert and
          invisible but stay mounted at their full width; only ColumnRail shows, in the narrow aside.
        */}
        <aside
          className="control-panel"
          ref={drawerRef}
          id={drawerId}
          aria-label={touchLayout ? "控制抽屜" : undefined}
          aria-hidden={touchLayout && !drawerOpen ? true : undefined}
          inert={touchLayout && !drawerOpen ? true : undefined}
        >
          {column.collapsible && (
            <ColumnRail
              collapsed={column.collapsed}
              onToggleCollapsed={column.toggle}
              collapseRef={column.collapseRef}
              expandRef={column.expandRef}
              localPlaying={localPlaying}
              countInRemaining={countInRemaining}
              audioLoading={audioLoading}
              pendingPlay={pendingPlay}
              onTogglePlay={toggleLocalPlayback}
            />
          )}
          <div className="control-panel-body" inert={column.collapsed || undefined}>
          <DrawerTabs idPrefix={idPrefix} activeTab={drawerTab} onSelectTab={selectDrawerTab} onClose={closeDrawer} />

          <div className="drawer-panel" data-panel="mix" {...drawerPanelProps("mix")}>
          {touchLayout && mixer}
          <LocalTransportCard
            idPrefix={idPrefix}
            partLabel={instrument.label}
            currentOccurrence={currentOccurrence}
            playhead={playhead}
            totalBeats={song.totalBeats}
            secondsAt={secondsAt}
            localPlaying={localPlaying}
            countInRemaining={countInRemaining}
            audioReady={audioReady}
            audioLoading={audioLoading}
            pendingPlay={pendingPlay}
            onSeek={seekToBeat}
            onPreviousMeasure={stepPrevMeasure}
            onNextMeasure={stepNextMeasure}
            atStart={atStart}
            inLastMeasure={inLastMeasure}
            onTogglePlay={toggleLocalPlayback}
            reportButton={touchLayout ? undefined : reportButton}
            reportPress={reportPress}
          />

          {practiceStatusError && <div className="player-message error" role="alert">{practiceStatusError}</div>}
          {/* The YouTube section shows this too; the drawer's 混音 tab has it for a video that fails while that tab is open. */}
          {youtubeError && <div className="player-message error drawer-message" role="alert">{youtubeError}</div>}

          <TempoCard idPrefix={idPrefix} playbackBpm={playbackBpm} songTempo={songTempo} onChangeBpm={changeBpm} />

          {!touchLayout && mixer}
          </div>

          <LoopCard
            loopStartMeasure={loopStartMeasure}
            loopEndMeasure={loopEndMeasure}
            onSetA={setA}
            onSetB={setB}
            onClearLoop={clearLoop}
          />

          <div className="drawer-panel" data-panel="youtube" {...drawerPanelProps("youtube")}>
          <YouTubeSection
            idPrefix={idPrefix}
            error={youtubeError}
            notice={youtubeNotice}
            libraryError={youtubeLibraryError}
            youtubeLibrary={youtubeLibrary}
            canManageLibrary={canManageLibrary}
            youtubeOpen={youtubeOpen}
            onToggleOpen={() => setYoutubeOpenOverride(!youtubeOpen)}
            youtubeAvailable={youtubeAvailable}
            pairedCount={scoreVideoIds.length}
            youtubeQuery={youtubeQuery}
            onYouTubeQueryChange={setYouTubeQuery}
            matchingCount={matchingVideoIds.length}
            allVideoIds={allVideoIds}
            visibleVideoIds={visibleVideoIds}
            activeVideoId={activeVideoId}
            onSelectVideo={onSelectVideo}
            youtubeRef={youtubeRef}
            youtubeRate={youtubeRate}
            onPlayerReady={handleYouTubeReady}
            onPlayerTime={handleYouTubeTime}
            onPlayerState={handleYouTubeState}
            onPlayerRate={handleYouTubeRate}
            onPlayerVideo={handleYouTubeVideo}
            onPlaylist={handlePlaylist}
            onPlayerError={handleYouTubeError}
            youtubeLoading={youtubeLoading}
            youtubeTitlesLoading={youtubeTitlesLoading}
            displayedVideoTitle={displayedVideoTitle}
            canUnbind={Boolean(canManageLibrary && onYouTubeAction)}
            unbindingVideo={unbindingVideo}
            onUnbind={unbindYouTubeVideo}
            youtubeTime={youtubeTime}
            youtubeDuration={youtubeDuration}
            youtubePlaying={youtubePlaying}
            onSeekYouTube={seekYouTube}
            onToggleYouTubePlayback={toggleYouTubePlayback}
            youtubeRates={youtubeRates}
            onYouTubeRateChange={changeYouTubeRate}
            hasUnpairedVideos={hasUnpairedVideos}
            showPairingForm={showPairingForm}
            onShowPairingForm={setShowPairingForm}
            pairingQuery={pairingQuery}
            onPairingQueryChange={setPairingQuery}
            unpairedVideoIds={unpairedVideoIds}
            effectivePairingVideoId={effectivePairingVideoId}
            onPairingVideoChange={setPairingVideoId}
            savingPairing={savingPairing}
            onPairVideo={pairYouTubeVideo}
            youtubeSourceUrl={youtubeSourceUrl}
            onYouTubeSourceUrlChange={setYouTubeSourceUrl}
            savingSetup={savingSetup}
            onAddYouTubeSource={addYouTubeSource}
          />
          </div>

          <div className="drawer-panel" data-panel="status" {...drawerPanelProps("status")}>
            <PracticeScorePanel
              activePracticeStatus={activePracticeStatus}
              savingPracticeStatus={savingPracticeStatus}
              onChangePracticeStatus={canManageLibrary && onPracticeStatusChange ? changePracticeStatus : undefined}
              practiceStatusError={practiceStatusError}
              subtitle={song.subtitle}
              recognizedSubtitle={recognizedSubtitle}
              scoreView={scoreView}
              hasRecognizedScore={hasRecognizedScore}
              totalPdfUrl={song.totalPdfUrl}
              displayMode={displayMode}
              zoom={scoreZoom}
              onZoomChange={touchLayout ? changeScoreZoom : undefined}
              onShowTotalScore={() => setShowTotalScore(true)}
              onScoreViewChange={setScoreView}
              onDisplayModeChange={changeDisplayMode}
              colorSwitch={colorSwitch}
              halfTurnSwitch={halfTurnSwitch}
              halfTurnNote={halfTurnNote}
              openAtLastSwitch={openAtLastSwitch}
              {...measureBoxesProps}
            />
          </div>

          <div className="drawer-panel" data-panel="metronome" {...drawerPanelProps("metronome")}>
            {touchLayout && (independentMetronome ?? (
              <button type="button" className="quiet-button drawer-wide-button" onClick={openIndependentMetronome}>開啟獨立節拍器</button>
            ))}
          </div>
          </div>
        </aside>
      </section>
      {helpVisible && <ShortcutHelp onClose={() => setHelpOpen(false)} />}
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
