import { FormEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import { PcConnectionError, pcConnectionError, reachPc } from "../site/app/appBrand";
import {
  apiErrorMessage,
  createFolder,
  deleteFolder,
  fetchHealth,
  fetchSongAsset,
  fetchSongs,
  postImport,
  postImportBackground,
  postPair,
  postPracticeStatus,
  postReport,
  postRetrySong,
  postSelectPart,
  postSongAction,
  postYouTube,
  renameFolder,
  reorderFolders,
  setSongFolder,
  type ApiResult,
  type FoldersState,
  type SongsFolderFields,
} from "../site/app/apiClient";
import { DevBuildStamp, devBuildFromHealth, type DevBuild } from "../site/app/DevBuildStamp";
import {
  addedPlaces,
  ALL_FOLDERS,
  BUSY_SONG_STATUSES,
  defaultImportFolderId,
  folderCounts as countFolders,
  formatDisplayTitle,
  heldVisibleSongs,
  instrumentFolders,
  instrumentSongs,
  recentFirst,
  normalizeFoldersState,
  practiceCounts as countPractice,
  readRememberedFolder,
  readRememberedView,
  sectionSongs,
  songFolderId,
  songOrderIds,
  songSectionKeys,
  UNFILED_FOLDER,
  validFolderSelection,
  writeRememberedFolder,
  writeRememberedView,
  type FolderSelection,
  type LibraryView,
  type SongSectionKey,
  type SongSectionMap,
} from "../site/app/libraryFilter";
import {
  readRememberedInstrument,
  withPart,
  writeRememberedInstrument,
  type InstrumentId,
} from "../site/app/instruments";
import type { DevBaseline } from "../site/app/measureCompare";
import { PracticePlayer, type PracticeSongData } from "../site/app/PracticePlayer";
import { deviceStorage, forgetPracticePlace, readPracticePlace } from "../site/app/practicePlace";
import { useLayoutMode } from "../site/app/useLayoutMode";
import {
  normalizePracticeStatus,
  practiceStatusLabel,
  type PracticeFilter,
  type PracticeStatus,
} from "../site/app/practiceStatus";
import { TotalScoreReview } from "../site/app/TotalScoreReview";
import {
  emptyYouTubeLibrary,
  normalizeYouTubeLibrary,
  type YouTubeLibrary,
} from "../site/app/youtubeTypes";
import {
  normalizeSongManifest,
  resolveSongAssetUrl,
  songDataFromMusicXml,
  type OmrMeasureMap,
  type SongManifest,
} from "./songParser";
import { LibraryHeader } from "./LibraryHeader";
import { LibraryFilterBar } from "./LibraryFilterBar";
import { LibrarySongCard, songMenuButtonId } from "./LibrarySongCard";
import { LibrarySongSheet } from "./LibrarySongSheet";
import { LibraryEmptyLibraryCard, LibraryNoMatchCard } from "./LibraryEmptyCard";
import { LibraryHelpDialog, LibraryImportDialog, LibraryYouTubeDialog } from "./LibraryDialogs";
import { LibraryFolderBar } from "./LibraryFolderBar";
import { LibraryManageFolders } from "./LibraryManageFolders";
import { LibraryErrorNotice, keepLibraryErrorPlaced, type LibraryError } from "./LibraryErrorNotice";
import { LibraryToast } from "./LibraryToast";

type ApiSongs = SongsFolderFields & {
  songs: SongManifest[];
  /** A one-line message about the songs that are not in `songs` because their files cannot be read. */
  songsError?: string;
  canWrite: boolean;
  canControlHost?: boolean;
  pairingCode?: string | null;
  ipadUrl?: string | null;
  port?: number | string | null;
  /** null when the settings cannot be read; youtubeLibraryError then says why. */
  youtubeLibrary?: YouTubeLibrary | null;
  youtubeLibraryError?: string;
};

type ApiError = {
  error?: string;
  pairingRequired?: boolean;
};

type ActiveSong = {
  data: PracticeSongData;
  manifest: SongManifest | null;
  videoId: string | null;
  /** Developer mode only: the baseline copies next to the song's files, read when it was opened. */
  devBaseline?: DevBaseline | null;
};

type SongCacheEntry = {
  manifestSignature: string;
  xmlEtag: string | null;
  xmlFingerprint: string;
  xmlText: string;
  mapPresent: boolean;
  mapEtag: string | null;
  mapFingerprint: string | null;
  measureMap: OmrMeasureMap | null;
  bgLoaded: boolean;
  bgPresent: boolean;
  bgEtag: string | null;
  bgFingerprint: string | null;
  data: PracticeSongData;
};

export const DEFAULT_SONG_CACHE_LIMIT = 4;

export class SongDataLruCache<T> {
  private readonly entries = new Map<string, T>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_SONG_CACHE_LIMIT) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  peek(key: string): T | undefined {
    return this.entries.get(key);
  }

  get(key: string): T | undefined {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key)!;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: T): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): string[] {
    return Array.from(this.entries.keys());
  }
}

export function manifestParseSignature(manifest: SongManifest): string {
  return JSON.stringify({
    id: manifest.id,
    instrument: manifest.instrument,
    title: manifest.title,
    bpm: manifest.bpm,
    bpmIsFallback: Boolean(manifest.bpmIsFallback),
    musicXml: manifest.musicXml ?? null,
    measureMap: manifest.measureMap ?? null,
    totalMusicXml: manifest.totalMusicXml ?? null,
    partId: manifest.partId ?? null,
    partPdf: manifest.partPdf ?? "",
    totalPdf: manifest.totalPdf ?? null,
    pageUrls: Array.isArray(manifest.pageUrls) ? manifest.pageUrls : [],
    backgroundStatus: manifest.backgroundStatus ?? null,
  });
}

export function contentFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ ((code + i) & 0xffff), 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 15;
  return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function readResponseEtag(response: Response | null): string | null {
  if (!response?.headers || typeof response.headers.get !== "function") return null;
  const raw = response.headers.get("etag") ?? response.headers.get("ETag");
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || null;
}

/** "measure-map.json" becomes "measure-map.before.json": where a baseline copy of a song file is kept. */
const baselinePath = (path: string): string => path.replace(/(\.[^./]*)?$/, ".before$1");

/**
 * Developer mode only: read the baseline copies saved next to a song's measure map and MusicXML, if there are any,
 * and work out the baseline's measure rectangles the way the player works out its own (the current file stands in
 * for a copy that is missing). A copy that is not there (404) means no baseline; any other failure, an unreadable one.
 */
async function loadDevBaseline(manifest: SongManifest, signal?: AbortSignal): Promise<DevBaseline> {
  const read = async (path: string | null | undefined): Promise<string | null> => {
    if (!path) return null;
    const response = await fetchSongAsset(resolveSongAssetUrl(manifest.id, path), signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  };
  try {
    const [beforeMap, beforeXml] = await Promise.all([
      manifest.measureMap ? read(baselinePath(manifest.measureMap)) : null,
      manifest.musicXml ? read(baselinePath(manifest.musicXml)) : null,
    ]);
    if (beforeMap === null && beforeXml === null) return { state: "none" };
    const [xmlText, mapText] = await Promise.all([beforeXml ?? read(manifest.musicXml), beforeMap ?? read(manifest.measureMap)]);
    if (!xmlText) return { state: "error" };
    const measureMap = mapText ? JSON.parse(mapText) as OmrMeasureMap : null;
    const data = songDataFromMusicXml(xmlText, manifest, { measureMap });
    return { state: "ready", rects: data.measureRects, timeline: data.timeline, musicXml: beforeXml };
  } catch {
    return { state: "error" };
  }
}

function cancelResponseBody(response: Response | null): void {
  const body = response?.body;
  if (body && typeof body.cancel === "function") {
    void body.cancel().catch(() => undefined);
  }
}

function drainResponseBody(response: Response | null): void {
  if (!response || response.bodyUsed) return;
  if (typeof response.arrayBuffer === "function") {
    void response.arrayBuffer().catch(() => undefined);
  }
}

async function readTextSafe(response: Response): Promise<string | null> {
  try {
    if (typeof response.text === "function") {
      return await response.text();
    }
    if (typeof response.json === "function") {
      const parsed = await response.json();
      return parsed === null || parsed === undefined ? null : JSON.stringify(parsed);
    }
    return null;
  } catch {
    return null;
  }
}

function syncPracticeStatus(
  data: PracticeSongData,
  practiceStatus: PracticeStatus | undefined,
): PracticeSongData {
  const normalized = normalizePracticeStatus(practiceStatus);
  if (data.song.practiceStatus === normalized) return data;
  return {
    ...data,
    song: {
      ...data.song,
      practiceStatus: normalized,
    },
  };
}

/** How long the confirmation toast stays on screen. */
export const TOAST_MS = 3200;
/** The server's own limit (backend MAX_FOLDERS); the manage dialog stops offering 建立 there. */
const MAX_FOLDERS = 50;
const EMPTY_FOLDERS: FoldersState = { folders: [], assignments: {} };

/** localStorage, or null where it is missing or reading it throws (Safari private mode, blocked storage). */
function libraryStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage ?? null : null;
  } catch {
    return null;
  }
}

/**
 * The order the list is held in, the filter it was sorted for (see heldVisibleSongs), and the group
 * each song was sorted into under 全部, so a row whose status changes stays in its group.
 */
type HeldOrder = { key: string; ids: string[]; sections: SongSectionMap };

/** The heading of a group of the list under 全部. */
const sectionLabel = (key: SongSectionKey): string => (key === "busy" ? "處理中" : practiceStatusLabel(key));

const hostnameFromOrigin = (origin: string): string => {
  const match = origin.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(\[[^\]]+\]|[^:/?#]+)/);
  return match?.[1] ?? "";
};

const isLoopbackHostname = (host: string): boolean => {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized.endsWith(".localhost");
};

function getIpadAccessUrl(ipadUrl: string | null): string | undefined {
  const safeIpadUrl = ipadUrl && !isLoopbackHostname(hostnameFromOrigin(ipadUrl))
    ? ipadUrl
    : undefined;
  const origin = typeof window === "undefined" ? "" : window.location?.origin ?? "";
  const hostname = hostnameFromOrigin(origin);
  return hostname && !isLoopbackHostname(hostname) ? origin + "/" : safeIpadUrl;
}

const parseSongHash = (hash: string | undefined): string | null => {
  if (!hash || !hash.startsWith("#song=")) return null;
  const raw = hash.slice("#song=".length);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

const readSongHash = (): string | null => (
  typeof window !== "undefined" ? parseSongHash(window.location?.hash) : null
);

const clearSongHash = (): void => {
  if (typeof window === "undefined" || !window.location || !parseSongHash(window.location.hash)) return;
  const base = `${window.location.pathname ?? "/"}${window.location.search ?? ""}`;
  if (typeof window.history?.replaceState === "function") {
    window.history.replaceState(null, "", base);
  } else if (typeof window.history?.pushState === "function") {
    window.history.pushState(null, "", base);
  } else {
    try { window.location.hash = ""; } catch { /* ignore */ }
  }
};

const unopenableSongMessage = (existing: SongManifest | undefined): string => {
  if (!existing) return "找不到這首曲子，可能已被刪除";
  if (existing.status === "error") return `「${existing.title}」辨識失敗，暫時無法開啟`;
  if (existing.status === "cancelled") return `「${existing.title}」已取消辨識，暫時無法開啟`;
  return `「${existing.title}」尚未完成辨識，暫時無法開啟`;
};

/**
 * Developer mode is on while the URL has `?dev` or `?dev=1` and off for no `dev` or `dev=0`/`dev=false`.  It is read
 * once and kept nowhere, so a normal visit never shows developer-only views such as the recognized score.
 */
const devModeFromSearch = (search: string | undefined): boolean => {
  if (!search) return false;
  const value = new URLSearchParams(search).get("dev");
  return value !== null && value !== "0" && value !== "false";
};

/**
 * Parsing a full MusicXML score blocks the main thread for a moment.  Wait for
 * the browser to actually paint the busy overlay first, otherwise the screen
 * freezes with no explanation and invites another tap.
 */
const nextPaint = (): Promise<void> => new Promise((resolve) => {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    resolve();
    return;
  }
  // A backgrounded tab stops painting entirely, so never wait on the frame
  // alone: a quarter second is far longer than a real paint takes.
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(); } };
  window.requestAnimationFrame(() => window.setTimeout(finish, 0));
  window.setTimeout(finish, 250);
});

export function LibraryApp() {
  // The one layout decision for the whole app: LibraryApp stays mounted on both screens.
  const layoutMode = useLayoutMode();
  const [devMode] = useState(() => (
    typeof window !== "undefined" ? devModeFromSearch(window.location?.search) : false
  ));
  // Developer mode only: the build the server runs, shown in a corner of the library and the player.
  const [devBuild, setDevBuild] = useState<DevBuild | null>(null);
  // Every instrument's songs and folders, as the server lists them; `songs` and `folders` below are the shown instrument's.
  const [librarySongs, setSongs] = useState<SongManifest[]>([]);
  const [songsError, setSongsError] = useState("");
  const [youtubeLibrary, setYouTubeLibrary] = useState<YouTubeLibrary>(emptyYouTubeLibrary);
  const [youtubeLibraryError, setYouTubeLibraryError] = useState("");
  const [canWrite, setCanWrite] = useState(false);
  const [pairingRequired, setPairingRequired] = useState(false);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [ipadUrl, setIpadUrl] = useState<string | null>(null);
  const [serverPort, setServerPort] = useState<string>(() => (
    (typeof window !== "undefined" && window.location?.port) || "3000"
  ));
  const [pairingInput, setPairingInput] = useState("");
  const [pairing, setPairing] = useState(false);
  const [apiAvailable, setApiAvailable] = useState(true);
  const [activeSong, setActiveSong] = useState<ActiveSong | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [reviewScore, setReviewScore] = useState<SongManifest | null>(null);
  const [showYouTubeSource, setShowYouTubeSource] = useState(false);
  const [importing, setImporting] = useState(false);
  const importingRef = useRef(false);
  const [readingPdf, setReadingPdf] = useState(false);
  const pdfInspection = useRef(0);
  const [pdfName, setPdfName] = useState("");
  const [sourcePageCount, setSourcePageCount] = useState<number | null>(null);
  const [pageStart, setPageStart] = useState("1");
  const [pageEnd, setPageEnd] = useState("");
  const [importingBackgroundId, setImportingBackgroundId] = useState<string | null>(null);
  const [savingYouTube, setSavingYouTube] = useState(false);
  /** The PC has answered with the library, or with "pair first". Until then nothing is known about its songs. */
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  /** Requests for the library that failed since the last one that worked; while there are any, it is asked again. */
  const [failedLoads, setFailedLoads] = useState(0);
  const [openingSongId, setOpeningSongId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ songId: string; label: string } | null>(null);
  const [practiceFilter, setPracticeFilter] = useState<PracticeFilter>("all");
  const [savingPracticeStatus, setSavingPracticeStatus] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  // The song whose ⋯ sheet is open.
  const [menuSongId, setMenuSongId] = useState<string | null>(null);
  // The row whose ⋯ button gets the focus back once its sheet is closed and no task is running.
  const [returnFocusSongId, setReturnFocusSongId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ id: number; text: string; visible: boolean }>({ id: 0, text: "", visible: false });
  const [error, setError] = useState<LibraryError | null>(null);
  const errorNoticeRef = useRef<HTMLDivElement>(null);
  const [libraryFolders, setFoldersState] = useState<FoldersState>(EMPTY_FOLDERS);
  const [foldersError, setFoldersError] = useState("");
  // The instrument whose library this device shows (the switch in the header).
  const [instrument, setInstrument] = useState<InstrumentId>(() => readRememberedInstrument(libraryStorage()));
  const instrumentRef = useRef(instrument);
  instrumentRef.current = instrument;
  // When each song was last played on this device; read again when the player closes.
  // `round` goes up when one was played since: the list is then sorted again.
  const [played, setPlayed] = useState<{ at: ReadonlyMap<string, number>; round: number }>({ at: new Map(), round: 0 });
  const songs = useMemo(() => recentFirst(instrumentSongs(librarySongs, instrument), played.at), [instrument, librarySongs, played.at]);
  const folders = useMemo(() => instrumentFolders(libraryFolders, instrument), [instrument, libraryFolders]);
  const songPlaces = useMemo(() => addedPlaces(songs), [songs]);
  // Cards or rows: chosen on this device, for every instrument.
  const [view, setView] = useState<LibraryView>(() => readRememberedView(libraryStorage()));
  const [folderSelection, setFolderSelection] = useState<FolderSelection>(ALL_FOLDERS);
  // The search box text, and the query the list uses: the two differ only while an IME is composing.
  const [searchText, setSearchText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [heldOrder, setHeldOrder] = useState<HeldOrder | null>(null);
  // 已封存 starts folded under 全部; a search or a list of nothing but archived songs opens it whatever this says.
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [importFolderId, setImportFolderId] = useState<string | null>(null);
  const [showManageFolders, setShowManageFolders] = useState(false);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [confirmingFolderId, setConfirmingFolderId] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderDialogError, setFolderDialogError] = useState("");
  const [folderDialogMessage, setFolderDialogMessage] = useState("");
  const [importError, setImportError] = useState<LibraryError | null>(null);
  const [youtubeSourceError, setYouTubeSourceError] = useState("");
  // State updates are async, so a second tap can arrive before the button has
  // re-rendered as disabled.  These refs reject it in the same event turn.
  const openingRef = useRef(false);
  const pendingRef = useRef(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreMenuButtonRef = useRef<HTMLButtonElement>(null);
  const folderScrollRef = useRef<HTMLDivElement>(null);
  const manageListRef = useRef<HTMLOListElement>(null);
  const composingRef = useRef(false);
  const folderBusyRef = useRef(false);
  // The first listing restores this device's folder; that listing and the one after an import re-sort the cards.
  const folderRestoredRef = useRef(false);
  const resortOnLoadRef = useRef(true);
  const initialHashAppliedRef = useRef(false);
  const songsRef = useRef<SongManifest[]>([]);
  const activeSongIdRef = useRef<string | null>(null);
  const openingSongIdRef = useRef<string | null>(null);
  const openGenerationRef = useRef(0);
  const openAbortRef = useRef<AbortController | null>(null);
  const bgGenerationRef = useRef(0);
  const bgAbortRef = useRef<AbortController | null>(null);
  const pendingBackgroundRef = useRef<SongManifest | null>(null);
  const libraryScrollYRef = useRef(0);
  const wasInPlayerRef = useRef(false);
  const songCacheRef = useRef<SongDataLruCache<SongCacheEntry> | null>(null);
  if (!songCacheRef.current) {
    songCacheRef.current = new SongDataLruCache<SongCacheEntry>(DEFAULT_SONG_CACHE_LIMIT);
  }
  songsRef.current = librarySongs;
  activeSongIdRef.current = activeSong?.manifest?.id ?? null;

  const invalidateSongCache = useCallback((songId: string) => {
    songCacheRef.current?.delete(songId);
  }, []);

  const cancelPendingBackground = useCallback(() => {
    pendingBackgroundRef.current = null;
    bgGenerationRef.current += 1;
    bgAbortRef.current?.abort();
    bgAbortRef.current = null;
  }, []);

  const cancelPendingOpen = useCallback(() => {
    openGenerationRef.current += 1;
    openAbortRef.current?.abort();
    openAbortRef.current = null;
    cancelPendingBackground();
    openingRef.current = false;
    openingSongIdRef.current = null;
    setOpeningSongId(null);
  }, [cancelPendingBackground]);

  /** A confirmation at the bottom of the screen that hides itself (BUG-4: it never moves the cards). */
  const showToast = useCallback((text: string) => {
    setError(null); // an older failure is out of date, and both show at the foot of the screen
    setToast((current) => ({ id: current.id + 1, text, visible: true }));
  }, []);

  /** Take a folders object from the server; a selected folder that is gone falls back to 全部. */
  const applyFolders = useCallback((value: unknown) => {
    const next = normalizeFoldersState(value);
    setFoldersState(next);
    setFolderSelection((current) => validFolderSelection(current, instrumentFolders(next, instrumentRef.current).folders));
    return next;
  }, []);

  /** Show another instrument's library.  Its folders are its own, so the view starts at 全部. */
  const chooseInstrument = useCallback((next: InstrumentId) => {
    if (next === instrumentRef.current) return;
    instrumentRef.current = next;
    writeRememberedInstrument(libraryStorage(), next);
    setInstrument(next);
    setFolderSelection(ALL_FOLDERS);
    writeRememberedFolder(libraryStorage(), ALL_FOLDERS);
    setMenuSongId(null);
  }, []);

  const openSongMenu = useCallback((songId: string) => {
    cancelPendingOpen();
    setMoreMenuOpen(false);
    setMenuSongId(songId);
  }, [cancelPendingOpen]);

  /** Close the song sheet; the focus goes back to the row's ⋯ button (see the effect below). */
  const closeSongMenu = useCallback((songId: string) => {
    setMenuSongId(null);
    setReturnFocusSongId(songId);
  }, []);

  const openManageFolders = useCallback(() => {
    cancelPendingOpen();
    setMoreMenuOpen(false);
    setEditingFolderId(null);
    setConfirmingFolderId(null);
    setFolderDialogError("");
    setFolderDialogMessage("");
    setShowManageFolders(true);
  }, [cancelPendingOpen]);

  /** Leave renaming or the delete question without closing the dialog. */
  const cancelFolderEdit = useCallback(() => {
    setEditingFolderId(null);
    setConfirmingFolderId(null);
    setFolderDialogError("");
  }, []);

  const closeManageFolders = useCallback(() => {
    setShowManageFolders(false);
    setEditingFolderId(null);
    setConfirmingFolderId(null);
    setFolderDialogError("");
    setFolderDialogMessage("");
    // Like the wireframe: the cards are sorted again once the folders are settled.
    setHeldOrder(null);
  }, []);

  const openImportModal = useCallback(() => {
    cancelPendingOpen();
    setImportError(null);
    setImportFolderId(defaultImportFolderId(folderSelection, folders.folders));
    setShowImport(true);
  }, [cancelPendingOpen, folderSelection, folders.folders]);

  const closeImportModal = useCallback(() => {
    setShowImport(false);
    pdfInspection.current++;
    setPdfName("");
    setSourcePageCount(null);
    setPageStart("1");
    setPageEnd("");
    setReadingPdf(false);
    setImportError(null);
  }, []);

  const closeYouTubeSourceModal = useCallback(() => {
    setShowYouTubeSource(false);
    setYouTubeSourceError("");
  }, []);

  const openYouTubeSourceModal = useCallback(() => {
    cancelPendingOpen();
    setYouTubeSourceError("");
    setShowYouTubeSource(true);
  }, [cancelPendingOpen]);

  const refreshSongs = useCallback(async () => {
    try {
      const response = await fetchSongs<Partial<ApiSongs> & ApiError>();
      const data = response.data;
      if (response.status === 401 && data?.pairingRequired) {
        songCacheRef.current?.clear();
        setSongs([]);
        setSongsError("");
        setFoldersState(EMPTY_FOLDERS);
        setFoldersError("");
        setYouTubeLibraryError("");
        setCanWrite(false);
        setPairingRequired(true);
        setPairingCode(null);
        setIpadUrl(null);
        setApiAvailable(true);
        setFailedLoads(0);
        setLibraryLoaded(true);
        return;
      }
      if (response.status === 503 && typeof data?.error === "string") {
        // The PC answers, but cannot read a file it needs right now: say which, and keep what is shown.
        setSongsError(data.error);
        setApiAvailable(true);
        setFailedLoads((count) => count + 1);
        return;
      }
      if (!response.ok || !data || typeof data !== "object") throw new Error("API unavailable");
      const normalizedSongs = Array.isArray(data.songs)
        ? data.songs.map((song) => normalizeSongManifest(song))
        : [];
      const cache = songCacheRef.current;
      if (cache && cache.size > 0) {
        const readyIds = new Set(
          normalizedSongs
            .filter((song) => Boolean(song.musicXml) && ["review", "confirmed"].includes(song.status))
            .map((song) => song.id),
        );
        for (const cachedId of cache.keys()) {
          if (!readyIds.has(cachedId)) cache.delete(cachedId);
        }
      }
      setSongs(normalizedSongs);
      setSongsError(typeof data.songsError === "string" ? data.songsError : "");
      setFoldersError(typeof data.foldersError === "string" ? data.foldersError : "");
      // null: the folders cannot be read right now. The ones known so far stay, and so does the one being viewed.
      if (data.folders !== null) {
        const nextFolders = applyFolders(data.folders);
        if (!folderRestoredRef.current) {
          folderRestoredRef.current = true;
          setFolderSelection(readRememberedFolder(libraryStorage(), instrumentFolders(nextFolders, instrumentRef.current).folders));
        }
      }
      if (resortOnLoadRef.current) {
        resortOnLoadRef.current = false;
        setHeldOrder(null);
      }
      setCanWrite(Boolean(data.canWrite));
      setPairingRequired(false);
      setPairingCode(data.pairingCode ?? null);
      setIpadUrl(typeof data.ipadUrl === "string" && data.ipadUrl.trim() ? data.ipadUrl.trim() : null);
      const rawPort = data.port !== undefined && data.port !== null ? String(data.port).trim() : "";
      const fallbackPort = (typeof window !== "undefined" && window.location?.port) || "3000";
      setServerPort(/^\d+$/.test(rawPort) ? rawPort : fallbackPort);
      // Settings that cannot be read are unknown, not empty: the videos known so far stay.
      const unreadableSettings = typeof data.youtubeLibraryError === "string" ? data.youtubeLibraryError : "";
      setYouTubeLibraryError(unreadableSettings);
      if (!unreadableSettings) setYouTubeLibrary(normalizeYouTubeLibrary(data.youtubeLibrary));
      setApiAvailable(true);
      setFailedLoads(0);
      setLibraryLoaded(true);
    } catch {
      setApiAvailable(false);
      setFailedLoads((count) => count + 1);
    }
  }, [applyFolders]);

  const pairDevice = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pairing || pairingInput.length !== 6) return;
    setPairing(true); setError(null);
    try {
      const response = await reachPc(postPair<ApiError>(pairingInput), "無法配對");
      if (!response.ok) throw new Error(apiErrorMessage(response, "無法配對"));
      setPairingInput("");
      await refreshSongs(); // shows the library once its songs are known
      showToast("iPad 已配對；之後會自動連接這個私人曲庫");
    } catch (reason) {
      setError({ text: reason instanceof Error ? reason.message : "無法配對" });
    } finally {
      setPairing(false);
    }
  };

  useEffect(() => { void refreshSongs(); }, [refreshSongs]);
  useEffect(() => {
    if (!failedLoads) return;
    // The first failure is often a passing one (the iPad's Wi-Fi waking up); after that the PC may be off for a while.
    const timer = window.setTimeout(() => void refreshSongs(), failedLoads === 1 ? 1000 : 3000);
    return () => window.clearTimeout(timer);
  }, [failedLoads, refreshSongs]);
  useEffect(() => {
    if (!devMode) return;
    let cancelled = false;
    fetchHealth<unknown>()
      .then((response) => { if (!cancelled) setDevBuild(devBuildFromHealth(response.data)); })
      .catch(() => { if (!cancelled) setDevBuild(devBuildFromHealth(null)); });
    return () => { cancelled = true; };
  }, [devMode]);
  // Every instrument's songs: one still being recognized keeps the list refreshing whichever library shows.
  const hasBusySong = useMemo(() => librarySongs.some((song) => BUSY_SONG_STATUSES.has(song.status)), [librarySongs]);
  useEffect(() => {
    if (!hasBusySong) return;
    const timer = window.setInterval(() => void refreshSongs(), 2500);
    return () => window.clearInterval(timer);
  }, [hasBusySong, refreshSongs]);

  const loadBackgroundSongData = useCallback(async (manifest: SongManifest) => {
    const totalMusicXmlUrl = manifest.totalMusicXml ? resolveSongAssetUrl(manifest.id, manifest.totalMusicXml) : "";
    if (!totalMusicXmlUrl) return;
    cancelPendingBackground();
    const bgGeneration = bgGenerationRef.current;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    bgAbortRef.current = controller;
    const isCurrent = () => bgGenerationRef.current === bgGeneration && activeSongIdRef.current === manifest.id;
    const manifestSignature = manifestParseSignature(manifest);
    try {
      const bgResponse = await fetchSongAsset(totalMusicXmlUrl, controller?.signal).catch(() => null);
      if (!isCurrent()) {
        cancelResponseBody(bgResponse);
        return;
      }
      const cache = songCacheRef.current;
      const cached = cache?.peek(manifest.id);
      if (!cached || cached.manifestSignature !== manifestSignature) {
        cancelResponseBody(bgResponse);
        return;
      }
      if (!bgResponse?.ok) {
        cancelResponseBody(bgResponse);
        if (!cached.bgLoaded) {
          const cleared: PracticeSongData = {
            ...cached.data,
            song: {
              ...cached.data.song,
              backgroundLoading: false,
              backgroundStatus: "總譜背景載入失敗",
            },
          };
          cached.bgLoaded = true;
          cached.bgPresent = false;
          cached.data = cleared;
          setActiveSong((current) => (
            current && current.manifest?.id === manifest.id
              ? { ...current, data: syncPracticeStatus(cleared, current.manifest.practiceStatus) }
              : current
          ));
        }
        return;
      }
      const bgEtag = readResponseEtag(bgResponse);
      if (cached.bgLoaded && cached.bgPresent && bgEtag !== null && cached.bgEtag === bgEtag) {
        drainResponseBody(bgResponse);
        return;
      }
      const backgroundXmlText = await readTextSafe(bgResponse);
      if (!isCurrent()) return;
      const bgFingerprint = backgroundXmlText !== null ? contentFingerprint(backgroundXmlText) : null;
      if (cached.bgLoaded && cached.bgPresent && cached.bgFingerprint === bgFingerprint) {
        cached.bgEtag = bgEtag;
        return;
      }
      await nextPaint();
      if (!isCurrent()) return;
      const merged = songDataFromMusicXml(cached.xmlText, manifest, {
        measureMap: cached.measureMap,
        backgroundXmlText,
      });
      const nextData: PracticeSongData = {
        ...merged,
        song: { ...merged.song, backgroundLoading: false },
      };
      cached.bgLoaded = true;
      cached.bgPresent = true;
      cached.bgEtag = bgEtag;
      cached.bgFingerprint = bgFingerprint;
      cached.data = nextData;
      setActiveSong((current) => (
        current && current.manifest?.id === manifest.id
          ? { ...current, data: syncPracticeStatus(nextData, current.manifest.practiceStatus) }
          : current
      ));
    } finally {
      if (bgGenerationRef.current === bgGeneration) bgAbortRef.current = null;
    }
  }, [cancelPendingBackground]);

  const loadSongData = useCallback(async (
    manifest: SongManifest,
    options?: { signal?: AbortSignal; isCurrent?: () => boolean },
  ): Promise<{ data: PracticeSongData; needsBackgroundLoad: boolean } | null> => {
    if (!manifest.musicXml || !["review", "confirmed"].includes(manifest.status)) {
      throw new Error(withPart("這份譜尚未完成{part}辨識", manifest.instrument));
    }
    const isCurrent = options?.isCurrent ?? (() => true);
    const musicXmlUrl = resolveSongAssetUrl(manifest.id, manifest.musicXml);
    const measureMapUrl = manifest.measureMap ? resolveSongAssetUrl(manifest.id, manifest.measureMap) : "";
    const hasTotalXml = Boolean(manifest.totalMusicXml);

    const unreachable = `目前連不上 PC，無法開啟「${manifest.title}」`;
    const [xmlResponse, mapResponse] = await reachPc(Promise.all([
      fetchSongAsset(musicXmlUrl, options?.signal),
      measureMapUrl
        ? fetchSongAsset(measureMapUrl, options?.signal, true).catch(() => null)
        : Promise.resolve(null),
    ]), unreachable);
    if (!isCurrent()) {
      cancelResponseBody(xmlResponse);
      cancelResponseBody(mapResponse);
      return null;
    }
    if (!xmlResponse.ok) {
      cancelResponseBody(mapResponse);
      throw new Error("無法讀取辨識結果");
    }

    const cache = songCacheRef.current;
    const manifestSignature = manifestParseSignature(manifest);
    const cached = cache?.peek(manifest.id);
    const xmlEtag = readResponseEtag(xmlResponse);
    const mapPresent = Boolean(mapResponse?.ok);
    const mapEtag = mapPresent ? readResponseEtag(mapResponse) : null;

    const etagFastHit = Boolean(
      cached
      && cached.manifestSignature === manifestSignature
      && xmlEtag !== null
      && cached.xmlEtag === xmlEtag
      && mapPresent === cached.mapPresent
      && (!mapPresent || (mapEtag !== null && cached.mapEtag === mapEtag)),
    );
    if (etagFastHit && cached && cache) {
      drainResponseBody(xmlResponse);
      drainResponseBody(mapResponse);
      cache.get(manifest.id);
      const synced = syncPracticeStatus(cached.data, manifest.practiceStatus);
      cached.data = synced;
      return { data: synced, needsBackgroundLoad: hasTotalXml };
    }

    const [xmlText, mapText] = await reachPc(Promise.all([
      xmlResponse.text(),
      mapPresent && mapResponse ? readTextSafe(mapResponse) : Promise.resolve(null),
    ]), unreachable);
    if (!isCurrent()) return null;

    const xmlFingerprint = contentFingerprint(xmlText);
    const mapFingerprint = mapText !== null ? contentFingerprint(mapText) : null;

    const contentHit = Boolean(
      cached
      && cached.manifestSignature === manifestSignature
      && cached.xmlFingerprint === xmlFingerprint
      && cached.mapPresent === mapPresent
      && cached.mapFingerprint === mapFingerprint,
    );
    if (contentHit && cached && cache) {
      cached.xmlEtag = xmlEtag;
      cached.mapEtag = mapEtag;
      cache.get(manifest.id);
      const synced = syncPracticeStatus(cached.data, manifest.practiceStatus);
      cached.data = synced;
      return { data: synced, needsBackgroundLoad: hasTotalXml };
    }

    let measureMap: OmrMeasureMap | null = null;
    if (mapText && mapText.trim()) {
      try {
        measureMap = JSON.parse(mapText) as OmrMeasureMap;
      } catch {
        measureMap = null;
      }
    }

    await nextPaint();
    if (!isCurrent()) return null;
    const parsed = songDataFromMusicXml(xmlText, manifest, { measureMap, backgroundXmlText: null });
    const data: PracticeSongData = hasTotalXml
      ? {
        ...parsed,
        song: {
          ...parsed.song,
          backgroundLoading: true,
          backgroundStatus: "正在載入總譜背景…",
        },
      }
      : parsed;
    cache?.set(manifest.id, {
      manifestSignature,
      xmlEtag,
      xmlFingerprint,
      xmlText,
      mapPresent,
      mapEtag,
      mapFingerprint,
      measureMap,
      bgLoaded: !hasTotalXml,
      bgPresent: false,
      bgEtag: null,
      bgFingerprint: null,
      data,
    });
    return { data, needsBackgroundLoad: hasTotalXml };
  }, []);

  const openImportedSong = useCallback(async (manifest: SongManifest) => {
    if (pendingRef.current) return;
    if (openingRef.current) {
      if (openingSongIdRef.current === manifest.id) return;
      cancelPendingOpen();
    }
    const generation = openGenerationRef.current + 1;
    openGenerationRef.current = generation;
    openingRef.current = true;
    openingSongIdRef.current = manifest.id;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    openAbortRef.current = controller;
    setOpeningSongId(manifest.id);
    setError(null);
    try {
      // Developer mode reads the baseline before the player opens, so its comparison strip never appears late.
      const [loaded, devBaseline] = await Promise.all([
        loadSongData(manifest, {
          signal: controller?.signal,
          isCurrent: () => openGenerationRef.current === generation,
        }),
        devMode ? loadDevBaseline(manifest, controller?.signal) : null,
      ]);
      if (!loaded || openGenerationRef.current !== generation) return;
      if (!activeSongIdRef.current && typeof window !== "undefined") {
        libraryScrollYRef.current = window.scrollY ?? 0;
      }
      activeSongIdRef.current = manifest.id;
      pendingBackgroundRef.current = loaded.needsBackgroundLoad ? manifest : null;
      setActiveSong({
        data: loaded.data,
        manifest,
        videoId: null,
        devBaseline,
      });
      const nextHash = `#song=${encodeURIComponent(manifest.id)}`;
      if (typeof window !== "undefined" && window.location && window.location.hash !== nextHash) {
        if (typeof window.history?.pushState === "function") {
          window.history.pushState({ songId: manifest.id }, "", nextHash);
        } else {
          try { window.location.hash = nextHash; } catch { /* ignore */ }
        }
      }
    } catch (reason) {
      if (openGenerationRef.current !== generation) return;
      setError({
        text: reason instanceof Error ? reason.message : "無法開啟曲目",
        songId: manifest.id,
        retry: reason instanceof PcConnectionError,
      });
    } finally {
      if (openGenerationRef.current === generation) {
        openingRef.current = false;
        openingSongIdRef.current = null;
        openAbortRef.current = null;
        setOpeningSongId(null);
      }
    }
  }, [cancelPendingOpen, devMode, loadSongData]);

  const retryOpening = (songId: string) => {
    const song = songsRef.current.find((candidate) => candidate.id === songId);
    if (song) void openImportedSong(song);
    else setError({ text: unopenableSongMessage(undefined) });
  };

  const handlePlayerInitialPageReady = useCallback(() => {
    const manifest = pendingBackgroundRef.current;
    if (!manifest || activeSongIdRef.current !== manifest.id) return;
    pendingBackgroundRef.current = null;
    void loadBackgroundSongData(manifest);
  }, [loadBackgroundSongData]);

  useEffect(() => {
    if (!libraryLoaded || pairingRequired || initialHashAppliedRef.current) return;
    initialHashAppliedRef.current = true;
    const targetId = readSongHash();
    if (!targetId) return;
    // A link to a song opens it whichever instrument's library is showing, and shows that library.
    const match = librarySongs.find((song) => (
      song.id === targetId && Boolean(song.musicXml) && ["review", "confirmed"].includes(song.status)
    ));
    if (!match) {
      const existing = librarySongs.find((song) => song.id === targetId);
      setError({ text: unopenableSongMessage(existing) });
      clearSongHash();
      return;
    }
    chooseInstrument(match.instrument);
    void openImportedSong(match);
  }, [chooseInstrument, libraryLoaded, librarySongs, openImportedSong, pairingRequired]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const handleHashChange = () => {
      const targetId = readSongHash();
      if (!targetId) {
        cancelPendingOpen();
        setActiveSong(null);
        return;
      }
      if (activeSongIdRef.current === targetId || openingSongIdRef.current === targetId) return;
      const match = songsRef.current.find((song) => (
        song.id === targetId && Boolean(song.musicXml) && ["review", "confirmed"].includes(song.status)
      ));
      cancelPendingOpen();
      if (match) {
        chooseInstrument(match.instrument);
        void openImportedSong(match);
      } else {
        const existing = songsRef.current.find((song) => song.id === targetId);
        setActiveSong(null);
        setError({ text: unopenableSongMessage(existing) });
        clearSongHash();
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    window.addEventListener("popstate", handleHashChange);
    return () => {
      window.removeEventListener?.("hashchange", handleHashChange);
      window.removeEventListener?.("popstate", handleHashChange);
    };
  }, [cancelPendingOpen, chooseInstrument, openImportedSong]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (moreMenuOpen) {
        setMoreMenuOpen(false);
        moreMenuButtonRef.current?.focus();
      }
      if (menuSongId) closeSongMenu(menuSongId);
      if (showHelp) setShowHelp(false);
      if (showImport && !importing) closeImportModal();
      if (showYouTubeSource && !savingYouTube) closeYouTubeSourceModal();
      if (showManageFolders && !folderBusyRef.current) {
        // Esc first leaves renaming or the delete question, then closes the dialog.
        if (editingFolderId || confirmingFolderId) cancelFolderEdit();
        else closeManageFolders();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [cancelFolderEdit, closeImportModal, closeManageFolders, closeSongMenu, closeYouTubeSourceModal, confirmingFolderId, editingFolderId, importing, menuSongId, moreMenuOpen, savingYouTube, showHelp, showImport, showManageFolders, showYouTubeSource]);

  useEffect(() => {
    if (!moreMenuOpen || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    // A tap anywhere outside the ⋯ menu closes it.
    const onPointerDown = (event: PointerEvent) => {
      if (!moreMenuRef.current?.contains(event.target as Node | null)) setMoreMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener?.("pointerdown", onPointerDown);
  }, [moreMenuOpen]);

  const submitImport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (importingRef.current) return; // a second press before the buttons are drawn disabled
    importingRef.current = true;
    setImporting(true); setImportError(null);
    try {
      const folderId = importFolderId && folders.folders.some((folder) => folder.id === importFolderId) ? importFolderId : null;
      const folderName = folders.folders.find((folder) => folder.id === folderId)?.name;
      const form = new FormData(event.currentTarget);
      const response = await reachPc(
        postImport<{ error?: string; existing?: boolean; youtubeLibrary?: unknown; youtubeLibraryError?: string }>(form, instrument, folderId),
        "目前連不上 PC，無法匯入樂譜",
      );
      const result = response.data;
      if (!response.ok) throw new Error(apiErrorMessage(response, "新增失敗"));
      if (result?.youtubeLibrary) setYouTubeLibrary(normalizeYouTubeLibrary(result.youtubeLibrary));
      closeImportModal();
      showToast(result?.existing
        ? (folderName ? `這份譜已經在曲庫裡，已放進「${folderName}」` : "這份譜已經在曲庫裡")
        : `${folderName ? `已加入「${folderName}」` : "已加入曲庫"}，${withPart("PC 正在辨識{part}", instrument)}`);
      if (result?.youtubeLibraryError && String(form.get("youtubeUrl") ?? "").trim()) {
        setError({ text: `YouTube 連結沒有存到：${result.youtubeLibraryError}` });
      }
      // A new song is sorted into place rather than appended after the held cards.
      resortOnLoadRef.current = true;
      await refreshSongs();
    } catch (reason) {
      setImportError({
        text: reason instanceof Error ? reason.message : "新增失敗",
        retry: reason instanceof PcConnectionError,
      });
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  };

  /**
   * Every card action goes through here so exactly one can be in flight, the
   * busy message always names what is happening, and a dropped Wi-Fi
   * connection shows an explanation instead of failing silently.
   */
  const runSongAction = useCallback(async <T extends { error?: string }>(
    songId: string,
    label: string,
    request: () => Promise<ApiResult<T>>,
    onDone: (result: Partial<T>) => string,
    fallbackError: string,
  ) => {
    if (pendingRef.current) return;
    if (openingRef.current && openingSongIdRef.current === songId) {
      cancelPendingOpen();
    }
    pendingRef.current = true;
    setPendingAction({ songId, label });
    setError(null);
    try {
      const response = await request();
      const result = response.data;
      if (!response.ok) { setError({ text: result?.error || fallbackError, songId }); return; }
      showToast(onDone(result ?? {}));
      await refreshSongs();
    } catch {
      setError({ text: pcConnectionError(fallbackError), songId });
    } finally {
      pendingRef.current = false;
      setPendingAction(null);
    }
  }, [cancelPendingOpen, refreshSongs, showToast]);

  const setPracticeStatus = (manifest: SongManifest, nextStatus: PracticeStatus) => runSongAction(
    manifest.id,
    `正在更新為「${practiceStatusLabel(nextStatus)}」…`,
    () => postPracticeStatus<{ error?: string }>(manifest.id, nextStatus),
    () => `已將「${manifest.title}」標記為「${practiceStatusLabel(nextStatus)}」`,
    "無法更新練習狀態",
  );

  /** The card's folder menu. The card stays where it is, even when it leaves the folder being viewed. */
  const moveSongToFolder = (manifest: SongManifest, folderId: string | null) => {
    const name = folderId ? folders.folders.find((folder) => folder.id === folderId)?.name ?? "未分類" : "未分類";
    return runSongAction<FoldersState & { error?: string }>(
      manifest.id,
      "正在移動曲目…",
      () => setSongFolder<FoldersState & { error?: string }>(manifest.id, folderId),
      (result) => {
        applyFolders(result);
        return `已把「${manifest.title}」放進「${name}」`;
      },
      "無法移動曲目",
    );
  };

  const updateActivePracticeStatus = useCallback(async (nextStatus: PracticeStatus) => {
    const manifest = activeSong?.manifest;
    if (!manifest || pendingRef.current || openingRef.current) return;
    const label = `正在更新為「${practiceStatusLabel(nextStatus)}」…`;
    pendingRef.current = true;
    setSavingPracticeStatus(true);
    setPendingAction({ songId: manifest.id, label });
    try {
      const response = await postPracticeStatus<Partial<SongManifest> & { error?: string }>(manifest.id, nextStatus);
      const result = response.data;
      if (!response.ok) throw new Error(apiErrorMessage(response, "無法更新練習狀態"));
      const savedStatus = normalizePracticeStatus(result?.practiceStatus ?? nextStatus);
      const cached = songCacheRef.current?.peek(manifest.id);
      if (cached) cached.data = syncPracticeStatus(cached.data, savedStatus);
      setActiveSong((current) => (current?.manifest?.id === manifest.id ? {
        ...current,
        manifest: { ...current.manifest, practiceStatus: savedStatus },
        data: { ...current.data, song: { ...current.data.song, practiceStatus: savedStatus } },
      } : current));
      setSongs((current) => current.map((song) => (
        song.id === manifest.id ? { ...song, practiceStatus: savedStatus } : song
      )));
    } catch (reason) {
      // fetch rejects with a TypeError when it cannot reach the PC at all; the wording is the
      // browser's own ("Failed to fetch" in Chrome, "Load failed" in Safari), so never match on it.
      throw new Error(
        reason instanceof Error && !(reason instanceof TypeError)
          ? reason.message
          : pcConnectionError("無法更新練習狀態"),
      );
    } finally {
      pendingRef.current = false;
      setSavingPracticeStatus(false);
      setPendingAction(null);
      void refreshSongs();
    }
  }, [activeSong?.manifest, refreshSongs]);

  const retrySong = (manifest: SongManifest) => runSongAction(
    manifest.id,
    "正在重新開始辨識…",
    () => {
      invalidateSongCache(manifest.id);
      return postRetrySong<{ error?: string }>(manifest.id);
    },
    () => {
      invalidateSongCache(manifest.id);
      return `已重新開始辨識「${manifest.title}」`;
    },
    "無法重新辨識",
  );

  const manageSong = (manifest: SongManifest, action: "cancel" | "delete") => {
    if (pendingRef.current) return Promise.resolve();
    const question = action === "cancel"
      ? `要取消「${manifest.title}」的辨識嗎？`
      : `要刪除「${manifest.title}」與它的 PDF、辨識結果嗎？`;
    if (!window.confirm(question)) return Promise.resolve();
    if (openingRef.current && openingSongIdRef.current === manifest.id) {
      cancelPendingOpen();
    }
    return runSongAction(
      manifest.id,
      action === "cancel" ? "正在取消辨識，可能要等幾秒…" : "正在刪除曲目…",
      () => {
        if (action === "delete") invalidateSongCache(manifest.id);
        return postSongAction<{ error?: string }>(manifest.id, action);
      },
      () => {
        if (action === "delete") { invalidateSongCache(manifest.id); forgetPracticePlace(deviceStorage(), manifest.id); }
        return action === "cancel" ? `已取消辨識「${manifest.title}」` : `已刪除「${manifest.title}」`;
      },
      "操作失敗",
    );
  };

  const inspectPartPdf = async (file: File | undefined) => {
    const inspection = ++pdfInspection.current;
    setPdfName(file?.name ?? "");
    setSourcePageCount(null); setPageStart("1"); setPageEnd(""); setImportError(null);
    if (!file) return;
    setReadingPdf(true);
    try {
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      const document = await loadingTask.promise;
      // The picker may have been closed and reopened while this document was loading.
      if (inspection !== pdfInspection.current) {
        await loadingTask.destroy();
        return;
      }
      setSourcePageCount(document.numPages);
      // Small part PDFs normally use every page.  Large books require an
      // explicit end page so a 100+ page bundle cannot start by accident.
      setPageEnd(document.numPages > 20 ? "" : String(document.numPages));
      await loadingTask.destroy();
    } catch {
      if (inspection === pdfInspection.current) {
        setSourcePageCount(null);
        setImportError({ text: "無法讀取這份 PDF 的頁數，請重新選擇檔案" });
      }
    } finally {
      if (inspection === pdfInspection.current) setReadingPdf(false);
    }
  };

  const importBackground = async (manifest: SongManifest, file: File) => {
    if (pendingRef.current) return;
    if (openingRef.current && openingSongIdRef.current === manifest.id) {
      cancelPendingOpen();
    }
    pendingRef.current = true;
    setImportingBackgroundId(manifest.id); setError(null);
    invalidateSongCache(manifest.id);
    try {
      const form = new FormData();
      form.append("background", file);
      const response = await reachPc(
        postImportBackground<Partial<SongManifest> & { error?: string }>(manifest.id, form),
        "無法匯入總譜",
      );
      const result = response.data;
      if (!response.ok) throw new Error(apiErrorMessage(response, "無法匯入總譜"));
      invalidateSongCache(manifest.id);
      showToast(result?.partId
        ? `已為「${manifest.title}」加入總譜背景`
        : withPart("總譜已匯入；請再選擇總譜裡的{part}聲部", manifest.instrument));
      await refreshSongs();
    } catch (reason) {
      setError({ text: reason instanceof Error ? reason.message : "無法匯入總譜", songId: manifest.id });
    } finally {
      pendingRef.current = false;
      setImportingBackgroundId(null);
    }
  };

  /** Choose which part of the full score is the song's own, so the background leaves it out. */
  const selectPart = (manifest: SongManifest, partId: string) => {
    if (!partId || partId === manifest.partId) return Promise.resolve();
    return runSongAction(
      manifest.id,
      withPart("正在設定{part}聲部…", manifest.instrument),
      () => {
        invalidateSongCache(manifest.id);
        return postSelectPart<{ error?: string }>(manifest.id, partId);
      },
      () => {
        invalidateSongCache(manifest.id);
        return `已設定「${manifest.title}」${withPart("的{part}聲部，播放時不會重複", manifest.instrument)}`;
      },
      withPart("無法設定{part}聲部", manifest.instrument),
    );
  };

  const youtubeAction = useCallback(async (action: string, payload: Record<string, unknown>) => {
    const response = await reachPc(
      postYouTube<{ error?: string; youtubeLibrary?: unknown }>(action, payload),
      "無法儲存 YouTube 設定",
    );
    const result = response.data;
    if (!response.ok || !result?.youtubeLibrary) throw new Error(apiErrorMessage(response, "無法儲存 YouTube 設定"));
    const normalized = normalizeYouTubeLibrary(result.youtubeLibrary);
    setYouTubeLibrary(normalized);
    setYouTubeLibraryError("");
    return normalized;
  }, []);

  const saveYouTubeSource = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingYouTube(true); setYouTubeSourceError("");
    try {
      const form = new FormData(event.currentTarget);
      await youtubeAction("source", { url: String(form.get("youtubeUrl") || "") });
      closeYouTubeSourceModal();
      showToast("YouTube 影片／播放清單已加入；開啟樂譜後請再確認配對");
    } catch (reason) {
      setYouTubeSourceError(reason instanceof Error ? reason.message : "無法儲存 YouTube 設定");
    } finally {
      setSavingYouTube(false);
    }
  };

  const selectVideo = useCallback((videoId: string | null) => {
    setActiveSong((current) => current ? { ...current, videoId } : current);
  }, []);

  const activeInstrument = activeSong?.data.song.instrument;
  const activeSongTitle = activeSong ? (activeSong.manifest?.title || activeSong.data.song.title || "").trim() : "";
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = activeSongTitle ? `${formatDisplayTitle(activeSongTitle)} · CueScore` : "CueScore";
  }, [activeSongTitle]);
  useLayoutEffect(() => {
    const inPlayer = Boolean(activeSong);
    if (wasInPlayerRef.current && !inPlayer && typeof window !== "undefined") {
      window.scrollTo?.({ top: libraryScrollYRef.current, behavior: "instant" });
    }
    wasInPlayerRef.current = inPlayer;
  }, [activeSong]);
  // Before the list is painted, so the song just practised is never seen at its old place. Only practice sorts the
  // list again: a song merely opened leaves every card where it was.
  const inPlayer = Boolean(activeSong);
  useLayoutEffect(() => {
    if (inPlayer) return;
    const storage = deviceStorage();
    const next = new Map(librarySongs.flatMap(({ id }) => {
      const place = readPracticePlace(storage, id);
      return place ? [[id, place.playedAt] as const] : [];
    }));
    const newer = [...next].some(([id, at]) => at > (played.at.get(id) ?? 0));
    if (newer || next.size !== played.at.size) setPlayed({ at: next, round: played.round + (newer ? 1 : 0) });
  }, [inPlayer, librarySongs, played]);
  // The song just practised has moved to the front of its group: bring its card back on the screen. Chrome follows a
  // card that moves, Safari stays where it was.
  const leftSongRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (activeSong) {
      leftSongRef.current = activeSong.manifest?.id ?? null;
      return;
    }
    const card = leftSongRef.current && typeof document !== "undefined"
      ? document.getElementById(songMenuButtonId(leftSongRef.current))?.closest?.(".song-card") : null;
    if (!card) return;
    const { top, bottom } = card.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) card.scrollIntoView({ block: "center", behavior: "instant" });
  }, [activeSong, played.round]);
  const otherInstrumentSongIds = useMemo(
    () => new Set(librarySongs.filter((song) => song.instrument !== activeInstrument).map((song) => song.id)),
    [activeInstrument, librarySongs],
  );

  // ---- What the list shows: folder ∧ practice status ∧ title search (libraryFilter.ts) ----
  const assignments = folders.assignments;
  const folderList = folders.folders;
  const listFilter = useMemo(() => ({ folder: folderSelection, practice: practiceFilter, query: searchQuery }), [folderSelection, practiceFilter, searchQuery]);
  // The round is part of it: an order held from before the last practice was known is not used.
  const listKey = `${played.round}\n${instrument}\n${folderSelection}\n${practiceFilter}\n${searchQuery}`;
  // BUG-4: the cards stay where they are while the filter is unchanged, so a practice-status or folder
  // change on a card moves no card. A new folder, pill or search (a new listKey), an import and a reload
  // sort the list again; heldOrder is then re-taken from that sort by the effect below.
  const activeHeldIds = heldOrder && heldOrder.key === listKey ? heldOrder.ids : null;
  const activeHeldSections = heldOrder && heldOrder.key === listKey ? heldOrder.sections : null;
  const visibleSongs = useMemo(
    () => heldVisibleSongs(songs, listFilter, assignments, { folders: folderList, shownIds: activeHeldIds }),
    [activeHeldIds, assignments, folderList, listFilter, songs],
  );
  useEffect(() => {
    if (!libraryLoaded || activeHeldIds) return;
    setHeldOrder({ key: listKey, ids: songOrderIds(visibleSongs), sections: songSectionKeys(visibleSongs) });
  }, [activeHeldIds, libraryLoaded, listKey, visibleSongs]);
  // Under 全部 the list is groups (processing, 練習中, 待練, 已封存), each row in the group it was sorted into.
  const sections = useMemo(
    () => (practiceFilter === "all" ? sectionSongs(visibleSongs, activeHeldSections) : []),
    [activeHeldSections, practiceFilter, visibleSongs],
  );
  const archivedExpanded = archivedOpen
    || searchQuery.trim() !== ""
    || (sections.length > 0 && sections.every((section) => section.key === "archived"));
  // The pills count the songs in this folder that match the search; the folder buttons count every song.
  const practiceCounts = useMemo(
    () => countPractice(songs, { folder: folderSelection, query: searchQuery }, assignments, folderList),
    [assignments, folderList, folderSelection, searchQuery, songs],
  );
  const folderSongCounts = useMemo(() => countFolders(songs, assignments, folderList), [assignments, folderList, songs]);
  const selectedFolderName = folderSelection === ALL_FOLDERS ? null
    : folderSelection === UNFILED_FOLDER ? "未分類"
    : folderList.find((folder) => folder.id === folderSelection)?.name ?? null;

  const chooseView = (next: LibraryView) => {
    setView(next);
    writeRememberedView(libraryStorage(), next);
  };

  const selectFolder = (selection: FolderSelection) => {
    setFolderSelection(selection);
    writeRememberedFolder(libraryStorage(), selection);
  };

  // The search follows every keystroke, but not the keystrokes an IME (Zhuyin, Pinyin…) is still
  // composing: those apply on compositionend. Chrome sends the last input event before compositionend
  // and Safari after it, so both are handled.
  const searchInput = (value: string, composing: boolean) => {
    setSearchText(value);
    if (!composing && !composingRef.current) setSearchQuery(value);
  };
  const searchCompositionStart = () => { composingRef.current = true; };
  const searchCompositionEnd = (value: string) => {
    composingRef.current = false;
    setSearchText(value);
    setSearchQuery(value);
  };
  const clearSearch = () => {
    composingRef.current = false;
    setSearchText("");
    setSearchQuery("");
  };

  // The phone's folder row scrolls sideways: keep the selected folder in view and fade the edge that
  // has more folders beyond it. Desktop and iPad wrap the row, so there is nothing to scroll there.
  useEffect(() => {
    const scroller = folderScrollRef.current;
    if (!scroller || typeof window === "undefined") return;
    const updateFades = () => {
      scroller.dataset.fadeStart = String(scroller.scrollLeft > 2);
      scroller.dataset.fadeEnd = String(scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2);
    };
    const active = scroller.querySelector<HTMLElement>("[aria-pressed=\"true\"]");
    if (active && scroller.scrollWidth > scroller.clientWidth) {
      const left = active.offsetLeft;
      if (left < scroller.scrollLeft || left + active.offsetWidth > scroller.scrollLeft + scroller.clientWidth) {
        scroller.scrollLeft = Math.max(0, left - 16);
      }
    }
    updateFades();
    scroller.addEventListener("scroll", updateFades, { passive: true });
    window.addEventListener("resize", updateFades);
    return () => {
      scroller.removeEventListener("scroll", updateFades);
      window.removeEventListener("resize", updateFades);
    };
  }, [folderSelection, folderList, layoutMode, libraryLoaded]);

  // The toast hides itself; a newer message restarts the clock.
  useEffect(() => {
    if (!toast.visible || typeof window === "undefined" || typeof window.setTimeout !== "function") return;
    const id = toast.id;
    const timer = window.setTimeout(() => {
      setToast((current) => (current.id === id ? { ...current, visible: false } : current));
    }, TOAST_MS);
    return () => window.clearTimeout?.(timer);
  }, [toast.id, toast.visible]);

  // ---- 管理資料夾 ----
  /** Run one folder request from the dialog: one at a time, the answer replaces the folders. */
  const runFolderRequest = async (
    request: () => Promise<ApiResult<FoldersState & { error?: string }>>,
    success: (next: FoldersState) => string,
    fallbackError: string,
  ): Promise<boolean> => {
    if (folderBusyRef.current) return false;
    folderBusyRef.current = true;
    setFolderBusy(true);
    setFolderDialogError("");
    setFolderDialogMessage("");
    try {
      const response = await request();
      if (!response.ok || !response.data) {
        setFolderDialogError(apiErrorMessage(response, fallbackError));
        // Another device may have changed the folders (a 404, or a reorder of a stale list): catch up.
        void refreshSongs();
        return false;
      }
      setFolderDialogMessage(success(applyFolders(response.data)));
      return true;
    } catch {
      setFolderDialogError(pcConnectionError(fallbackError));
      return false;
    } finally {
      folderBusyRef.current = false;
      setFolderBusy(false);
    }
  };

  const folderNameField = (form: HTMLFormElement) => String(new FormData(form).get("name") ?? "").trim();

  const createFolderFromForm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const name = folderNameField(form);
    if (!name) { setFolderDialogMessage(""); setFolderDialogError("請輸入資料夾名稱"); return; }
    const created = await runFolderRequest(() => createFolder<FoldersState & { error?: string }>(name, instrument), () => `已建立「${name}」`, "無法建立資料夾");
    if (!created) return;
    form.reset();
    const list = manageListRef.current;
    if (list && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
    }
  };

  const renameFolderFromForm = async (event: FormEvent<HTMLFormElement>, folderId: string) => {
    event.preventDefault();
    const name = folderNameField(event.currentTarget);
    const current = folderList.find((folder) => folder.id === folderId);
    if (!name) { setFolderDialogMessage(""); setFolderDialogError("請輸入資料夾名稱"); return; }
    if (current && current.name === name) { setEditingFolderId(null); return; }
    if (await runFolderRequest(() => renameFolder<FoldersState & { error?: string }>(folderId, name), () => `已改名為「${name}」`, "無法改名")) {
      setEditingFolderId(null);
    }
  };

  const deleteFolderConfirmed = async (folderId: string) => {
    const name = folderList.find((folder) => folder.id === folderId)?.name ?? "";
    const count = folderSongCounts.byFolder[folderId] ?? 0;
    if (await runFolderRequest(() => deleteFolder<FoldersState & { error?: string }>(folderId), () => `已刪除「${name}」，${count} 首歌回到「未分類」`, "無法刪除資料夾")) {
      setConfirmingFolderId(null);
    }
  };

  const moveFolder = (folderId: string, step: -1 | 1) => {
    const ids = folderList.map((folder) => folder.id);
    const from = ids.indexOf(folderId);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    void runFolderRequest(() => reorderFolders<FoldersState & { error?: string }>(ids, instrument), () => "", "無法調整順序");
  };

  // One place decides whether the screen is busy, so no async path can leave
  // the buttons live while work is still running.
  const blockingTaskMessage = importingBackgroundId ? "正在匯入總譜…"
    : pendingAction?.label ?? "";
  const otherTaskRunning = Boolean(blockingTaskMessage);
  const openingMessage = openingSongId ? "正在開啟樂譜，請稍候…" : "";
  const busyMessage = openingMessage || blockingTaskMessage;
  const anyTaskRunning = otherTaskRunning;

  // A ⋯ button that is disabled (a task is running) cannot take the focus, so this waits for the task to end.
  // Without scrolling the page: BUG-4 (the rows hold still).
  useEffect(() => {
    if (!returnFocusSongId || menuSongId || anyTaskRunning) return;
    setReturnFocusSongId(null);
    if (typeof document !== "undefined") document.getElementById(songMenuButtonId(returnFocusSongId))?.focus({ preventScroll: true });
  }, [anyTaskRunning, menuSongId, returnFocusSongId]);

  const playerShown = Boolean(activeSong);
  useLayoutEffect(() => {
    if (!error || playerShown || !errorNoticeRef.current) return;
    return keepLibraryErrorPlaced(errorNoticeRef.current, error.songId);
  }, [error, playerShown]);

  const exitActiveSong = useCallback(() => {
    cancelPendingOpen();
    setActiveSong(null);
    clearSongHash();
    if (!pendingRef.current) void refreshSongs();
  }, [cancelPendingOpen, refreshSongs]);

  const ipadAccessUrl = showHelp ? getIpadAccessUrl(ipadUrl) : undefined;

  if (activeSong) return (
    <ErrorBoundary key={`player-${activeSong.data.song.songId}`} onReset={exitActiveSong}>
      <PracticePlayer
        key={activeSong.data.song.songId}
        data={activeSong.data}
        canManageLibrary={canWrite}
        practiceStatus={normalizePracticeStatus(activeSong.manifest?.practiceStatus ?? activeSong.data.song.practiceStatus)}
        savingPracticeStatus={savingPracticeStatus}
        onPracticeStatusChange={activeSong.manifest ? updateActivePracticeStatus : undefined}
        onReport={(report) => postReport(activeSong.data.song.songId, report).then(({ ok }) => ok, () => false)}
        youtubeLibrary={youtubeLibrary}
        youtubeLibraryError={youtubeLibraryError}
        otherInstrumentSongIds={otherInstrumentSongIds}
        selectedVideoId={activeSong.videoId}
        onSelectVideo={selectVideo}
        onYouTubeAction={youtubeAction}
        onInitialPageReady={handlePlayerInitialPageReady}
        onBack={exitActiveSong}
        layoutMode={layoutMode}
        devMode={devMode}
        devBuild={devMode ? devBuild : null}
        devBaseline={devMode ? activeSong.devBaseline ?? null : null}
      />
    </ErrorBoundary>
  );

  // `impliedStatus`: the practice status the row's place in the list tells (see LibrarySongCard).
  const renderSongCard = (song: SongManifest, impliedStatus: PracticeStatus | null) => (
    <LibrarySongCard
      key={song.id}
      song={song}
      view={view}
      place={songPlaces.get(song.id) ?? 0}
      canWrite={canWrite}
      locked={anyTaskRunning}
      busyMessage={pendingAction?.songId === song.id || importingBackgroundId === song.id ? busyMessage : null}
      opening={openingSongId === song.id}
      impliedStatus={impliedStatus}
      folders={folderList}
      folderId={songFolderId(song.id, assignments, folderList)}
      menuOpen={menuSongId === song.id}
      onOpen={() => void openImportedSong(song)}
      onOpenMenu={() => openSongMenu(song.id)}
    />
  );

  const gridClass = `song-grid${view === "cards" ? " is-cards" : ""}`;
  const menuSong = menuSongId ? songs.find((song) => song.id === menuSongId) ?? null : null;
  const showHelpDialog = () => { cancelPendingOpen(); setMoreMenuOpen(false); setShowHelp(true); };
  const openYouTubeFromHeader = () => { setMoreMenuOpen(false); openYouTubeSourceModal(); };

  // While pairing, the message belongs to the form above the on-screen keyboard, and the page has nothing to scroll.
  const errorInPage = libraryLoaded && pairingRequired;
  const retrySongId = error?.retry ? error.songId : undefined;
  const errorNotice = error && (
    <LibraryErrorNotice
      noticeRef={errorNoticeRef}
      text={error.text}
      floating={!errorInPage}
      onRetry={retrySongId ? () => retryOpening(retrySongId) : undefined}
      onDismiss={() => setError(null)}
    />
  );

  return (
    <ErrorBoundary>
      <main className="library-app" data-layout={layoutMode}>
      <LibraryHeader
        instrument={instrument}
        onInstrumentChange={(next) => { setMoreMenuOpen(false); chooseInstrument(next); }}
        pairingCode={pairingCode}
        canWrite={canWrite}
        busy={anyTaskRunning}
        moreMenuOpen={moreMenuOpen}
        moreMenuRef={moreMenuRef}
        moreMenuButtonRef={moreMenuButtonRef}
        onToggleMoreMenu={() => setMoreMenuOpen(!moreMenuOpen)}
        onManageFolders={layoutMode === "mobile" ? openManageFolders : undefined}
        onShowHelp={showHelpDialog}
        onOpenYouTube={openYouTubeFromHeader}
        onOpenImport={openImportModal}
      />

      <section className="library-content">
        {openingSongId && !otherTaskRunning && (
          <div className="opening-banner" role="status" aria-live="polite">
            <span className="opening-banner-status">
              <span className="busy-spinner" aria-hidden="true" />
              <span>{openingMessage}</span>
            </span>
            <button type="button" className="quiet-button opening-banner-cancel" onClick={cancelPendingOpen}>取消</button>
          </div>
        )}
        {!libraryLoaded && !failedLoads && <div className="notice loading" role="status"><span className="busy-spinner" aria-hidden="true" />正在載入曲庫…</div>}
        {!apiAvailable && <div className="notice error" role="alert">連不上曲庫，正在自動重試。如果一直連不上，請在 Windows 通知區右鍵點選 C 圖示「啟動播放器」，或在工作排程器啟動 CueScore Player。</div>}
        {[songsError, foldersError, youtubeLibraryError].filter(Boolean).map((message) => (
          <div className="notice error" role="alert" key={message}>{message}</div>
        ))}
        {errorInPage && errorNotice}

        {libraryLoaded && pairingRequired && <form className="pairing-panel" onSubmit={(event) => void pairDevice(event)}>
          <span className="eyebrow">第一次連接</span>
          <h2>配對這台裝置</h2>
          <p>在 PC 曲庫右上角打開「更多」，將裡面的六位數配對碼填在這裡。</p>
          <label htmlFor="cuescore-pairing-code">
            <span>六位數配對碼</span>
            <input
              id="cuescore-pairing-code"
              name="pairingCode"
              value={pairingInput}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              aria-label="六位數配對碼"
              onChange={(event) => setPairingInput(event.target.value.replace(/\D/g, "").slice(0, 6))}
            />
          </label>
          <button className="primary-button" disabled={pairing || pairingInput.length !== 6}>{pairing ? "正在配對…" : "配對並開啟曲庫"}</button>
        </form>}

        {libraryLoaded && !pairingRequired && folderList.length > 0 && (
          <LibraryFolderBar
            folders={folderList}
            counts={folderSongCounts}
            selection={folderSelection}
            canWrite={canWrite && layoutMode !== "mobile"}
            busy={anyTaskRunning}
            scrollRef={folderScrollRef}
            onSelect={selectFolder}
            onManage={openManageFolders}
          />
        )}
        {libraryLoaded && !pairingRequired && songs.length > 0 && (
          <LibraryFilterBar
            searchText={searchText}
            onSearchInput={searchInput}
            onSearchCompositionStart={searchCompositionStart}
            onSearchCompositionEnd={searchCompositionEnd}
            onClearSearch={clearSearch}
            practiceFilter={practiceFilter}
            practiceCounts={practiceCounts}
            onPracticeFilter={setPracticeFilter}
            view={view}
            onView={chooseView}
            onManageFolders={layoutMode !== "mobile" && folderList.length === 0 && canWrite ? openManageFolders : undefined}
            busy={anyTaskRunning}
          />
        )}

        {libraryLoaded && !pairingRequired && sections.length > 0 && (
          <div className={`song-sections${view === "cards" ? " is-cards" : ""}`}>
            {sections.map((section) => {
              const folded = section.key === "archived" && !archivedExpanded;
              return (
                <section className="song-section" key={section.key} data-section={section.key}>
                  <h2 className="song-section-title">
                    {section.key === "archived" ? (
                      <button
                        type="button"
                        className="song-section-toggle"
                        aria-expanded={!folded}
                        aria-controls={folded ? undefined : "song-section-archived"}
                        onClick={() => setArchivedOpen(!archivedExpanded)}
                      >
                        <svg className="song-section-chevron" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                          <path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        <span>{sectionLabel(section.key)}</span>{" "}
                        <span className="song-section-count">{section.songs.length}</span>
                      </button>
                    ) : (
                      <>
                        <span>{sectionLabel(section.key)}</span>{" "}
                        <span className="song-section-count">{section.songs.length}</span>
                      </>
                    )}
                  </h2>
                  {!folded && (
                    <div className={gridClass} id={`song-section-${section.key}`}>
                      {section.songs.map((song) => renderSongCard(song, section.key === "busy" ? null : section.key))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

        {libraryLoaded && !pairingRequired && sections.length === 0 && <div className={gridClass}>
          {!songs.length && !songsError && apiAvailable && <LibraryEmptyLibraryCard instrument={instrument} canWrite={canWrite} busy={anyTaskRunning} onOpenImport={openImportModal} />}

          {songs.length > 0 && !visibleSongs.length && (
            <LibraryNoMatchCard
              folderName={selectedFolderName}
              practiceFilter={practiceFilter}
              query={searchQuery}
              canWrite={canWrite}
              onSearchAllFolders={() => selectFolder(ALL_FOLDERS)}
              onClearSearch={clearSearch}
              onShowAllStatuses={() => setPracticeFilter("all")}
              onShowAllSongs={() => selectFolder(ALL_FOLDERS)}
            />
          )}

          {visibleSongs.map((song) => renderSongCard(song, practiceFilter === "all" ? null : practiceFilter))}
        </div>}
      </section>

      <footer className="app-footer"><span>私人曲庫</span> PDF 留在 PC · YouTube 播放需要網路 · <a href="/LICENSE.txt" target="_blank" rel="noreferrer">AGPL-3.0-only，無擔保</a> · <a href="/cuescore-source.tar.gz" download>原始碼</a></footer>

      {otherTaskRunning && (
        <div className="busy-overlay" role="status" aria-live="polite">
          <div className="busy-card">
            <span className="busy-spinner" aria-hidden="true" />
            <strong>{blockingTaskMessage}</strong>
            <small>請稍等一下，不用重複點</small>
          </div>
        </div>
      )}

      {showImport && (
        <LibraryImportDialog
          instrument={instrument}
          importing={importing}
          pdfName={pdfName}
          readingPdf={readingPdf}
          sourcePageCount={sourcePageCount}
          pageStart={pageStart}
          pageEnd={pageEnd}
          importError={importError}
          folders={folderList}
          folderId={importFolderId}
          onFolderChange={setImportFolderId}
          onPickPdf={(file) => void inspectPartPdf(file)}
          onPageStart={setPageStart}
          onPageEnd={setPageEnd}
          onSubmit={(event) => void submitImport(event)}
          onClose={closeImportModal}
        />
      )}

      {showYouTubeSource && (
        <LibraryYouTubeDialog
          playlistUrl={youtubeLibrary.playlist?.url ?? ""}
          saving={savingYouTube}
          error={youtubeSourceError}
          onSubmit={(event) => void saveYouTubeSource(event)}
          onClose={closeYouTubeSourceModal}
        />
      )}

      {menuSong && (
        <LibrarySongSheet
          song={menuSong}
          canWrite={canWrite}
          locked={anyTaskRunning}
          importingBackground={importingBackgroundId === menuSong.id}
          folders={folderList}
          folderId={songFolderId(menuSong.id, assignments, folderList)}
          onClose={() => closeSongMenu(menuSong.id)}
          onPracticeStatus={(status) => { closeSongMenu(menuSong.id); void setPracticeStatus(menuSong, status); }}
          onFolderChange={(folderId) => { closeSongMenu(menuSong.id); void moveSongToFolder(menuSong, folderId); }}
          onReviewScore={() => { closeSongMenu(menuSong.id); setReviewScore(menuSong); }}
          onSelectPart={(partId) => { closeSongMenu(menuSong.id); void selectPart(menuSong, partId); }}
          onImportBackground={(file) => { closeSongMenu(menuSong.id); void importBackground(menuSong, file); }}
          onCancel={() => { closeSongMenu(menuSong.id); void manageSong(menuSong, "cancel"); }}
          onRetry={() => { closeSongMenu(menuSong.id); void retrySong(menuSong); }}
          onDelete={() => { closeSongMenu(menuSong.id); void manageSong(menuSong, "delete"); }}
        />
      )}
      {reviewScore?.totalPdf && <TotalScoreReview title={reviewScore.title} pdfUrl={`/library/${encodeURIComponent(reviewScore.id)}/${encodeURIComponent(reviewScore.totalPdf)}`} onClose={() => setReviewScore(null)} />}
      {showManageFolders && (
        <LibraryManageFolders
          folders={folderList}
          counts={folderSongCounts.byFolder}
          maxFolders={MAX_FOLDERS}
          editingId={editingFolderId}
          confirmingId={confirmingFolderId}
          busy={folderBusy}
          error={folderDialogError}
          message={folderDialogMessage}
          listRef={manageListRef}
          onCreate={(event) => void createFolderFromForm(event)}
          onStartRename={(folderId) => { setConfirmingFolderId(null); setFolderDialogError(""); setEditingFolderId(folderId); }}
          onRename={(event, folderId) => void renameFolderFromForm(event, folderId)}
          onAskDelete={(folderId) => { setEditingFolderId(null); setFolderDialogError(""); setConfirmingFolderId(folderId); }}
          onDelete={(folderId) => void deleteFolderConfirmed(folderId)}
          onCancel={cancelFolderEdit}
          onMove={moveFolder}
          onClose={closeManageFolders}
        />
      )}
      {showHelp && <LibraryHelpDialog serverPort={serverPort} ipadAccessUrl={ipadAccessUrl} onClose={() => setShowHelp(false)} />}
      {!errorInPage && errorNotice}
      <LibraryToast text={toast.text} visible={toast.visible} />
      {devMode && <DevBuildStamp build={devBuild} />}
    </main>
    </ErrorBoundary>
  );
}
