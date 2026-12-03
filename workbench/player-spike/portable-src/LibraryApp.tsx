import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  apiErrorMessage,
  fetchSongAsset,
  fetchSongs,
  postImport,
  postImportBackground,
  postPair,
  postPracticeStatus,
  postRetrySong,
  postSelectClarinet,
  postSongAction,
  postYouTube,
  type ApiResult,
} from "../site/app/apiClient";
import { PracticePlayer, type PracticeSongData } from "../site/app/PracticePlayer";
import { useLayoutMode } from "../site/app/useLayoutMode";
import {
  normalizePracticeStatus,
  practiceStatusLabel,
  practiceStatusRank,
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
import { LibrarySongCard } from "./LibrarySongCard";
import { LibraryEmptyLibraryCard, LibraryNoMatchCard } from "./LibraryEmptyCard";
import { LibraryHelpDialog, LibraryImportDialog, LibraryYouTubeDialog } from "./LibraryDialogs";

type ApiSongs = {
  songs: SongManifest[];
  canWrite: boolean;
  canControlHost?: boolean;
  pairingCode?: string | null;
  ipadUrl?: string | null;
  port?: number | string | null;
  youtubeLibrary?: YouTubeLibrary;
};

type ApiError = {
  error?: string;
  pairingRequired?: boolean;
};

type ActiveSong = {
  data: PracticeSongData;
  manifest: SongManifest | null;
  videoId: string | null;
};

type SongCacheEntry = {
  manifestSignature: string;
  xmlEtag: string | null;
  xmlFingerprint: string;
  mapPresent: boolean;
  mapEtag: string | null;
  mapFingerprint: string | null;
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
    title: manifest.title,
    bpm: manifest.bpm,
    bpmIsFallback: Boolean(manifest.bpmIsFallback),
    musicXml: manifest.musicXml ?? null,
    measureMap: manifest.measureMap ?? null,
    totalMusicXml: manifest.totalMusicXml ?? null,
    clarinetPartId: manifest.clarinetPartId ?? null,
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

function cancelResponseBody(response: Response | null): void {
  const body = response?.body;
  if (body && typeof body.cancel === "function") {
    void body.cancel().catch(() => undefined);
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

const busyStatuses = new Set(["queued", "rendering", "recognizing"]);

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
  const [songs, setSongs] = useState<SongManifest[]>([]);
  const [youtubeLibrary, setYouTubeLibrary] = useState<YouTubeLibrary>(emptyYouTubeLibrary);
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
  const [readingPdf, setReadingPdf] = useState(false);
  const [sourcePageCount, setSourcePageCount] = useState<number | null>(null);
  const [pageStart, setPageStart] = useState("1");
  const [pageEnd, setPageEnd] = useState("");
  const [importingBackgroundId, setImportingBackgroundId] = useState<string | null>(null);
  const [savingYouTube, setSavingYouTube] = useState(false);
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const [openingSongId, setOpeningSongId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ songId: string; label: string } | null>(null);
  const [practiceFilter, setPracticeFilter] = useState<PracticeFilter>("all");
  const [savingPracticeStatus, setSavingPracticeStatus] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [importError, setImportError] = useState("");
  const [youtubeSourceError, setYouTubeSourceError] = useState("");
  // State updates are async, so a second tap can arrive before the button has
  // re-rendered as disabled.  These refs reject it in the same event turn.
  const openingRef = useRef(false);
  const pendingRef = useRef(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreMenuButtonRef = useRef<HTMLButtonElement>(null);
  const initialHashAppliedRef = useRef(false);
  const songsRef = useRef<SongManifest[]>([]);
  const activeSongIdRef = useRef<string | null>(null);
  const openingSongIdRef = useRef<string | null>(null);
  const openGenerationRef = useRef(0);
  const openAbortRef = useRef<AbortController | null>(null);
  const songCacheRef = useRef<SongDataLruCache<SongCacheEntry> | null>(null);
  if (!songCacheRef.current) {
    songCacheRef.current = new SongDataLruCache<SongCacheEntry>(DEFAULT_SONG_CACHE_LIMIT);
  }
  songsRef.current = songs;
  activeSongIdRef.current = activeSong?.manifest?.id ?? null;

  const invalidateSongCache = useCallback((songId: string) => {
    songCacheRef.current?.delete(songId);
  }, []);

  const cancelPendingOpen = useCallback(() => {
    openGenerationRef.current += 1;
    openAbortRef.current?.abort();
    openAbortRef.current = null;
    openingRef.current = false;
    openingSongIdRef.current = null;
    setOpeningSongId(null);
  }, []);

  const openImportModal = useCallback(() => {
    setImportError("");
    setShowImport(true);
  }, []);

  const closeImportModal = useCallback(() => {
    setShowImport(false);
    setSourcePageCount(null);
    setPageStart("1");
    setPageEnd("");
    setReadingPdf(false);
    setImportError("");
  }, []);

  const closeYouTubeSourceModal = useCallback(() => {
    setShowYouTubeSource(false);
    setYouTubeSourceError("");
  }, []);

  const openYouTubeSourceModal = useCallback(() => {
    setYouTubeSourceError("");
    setShowYouTubeSource(true);
  }, []);

  const refreshSongs = useCallback(async () => {
    try {
      const response = await fetchSongs<Partial<ApiSongs> & ApiError>();
      const data = response.data;
      if (response.status === 401 && data?.pairingRequired) {
        songCacheRef.current?.clear();
        setSongs([]);
        setCanWrite(false);
        setPairingRequired(true);
        setPairingCode(null);
        setIpadUrl(null);
        setApiAvailable(true);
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
      setCanWrite(Boolean(data.canWrite));
      setPairingRequired(false);
      setPairingCode(data.pairingCode ?? null);
      setIpadUrl(typeof data.ipadUrl === "string" && data.ipadUrl.trim() ? data.ipadUrl.trim() : null);
      const rawPort = data.port !== undefined && data.port !== null ? String(data.port).trim() : "";
      const fallbackPort = (typeof window !== "undefined" && window.location?.port) || "3000";
      setServerPort(/^\d+$/.test(rawPort) ? rawPort : fallbackPort);
      setYouTubeLibrary(normalizeYouTubeLibrary(data.youtubeLibrary));
      setApiAvailable(true);
    } catch {
      setApiAvailable(false);
    } finally {
      setLibraryLoaded(true);
    }
  }, []);

  const pairDevice = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pairing || pairingInput.length !== 6) return;
    setPairing(true); setError(""); setNotice("");
    try {
      const response = await postPair<ApiError>(pairingInput);
      if (!response.ok) throw new Error(apiErrorMessage(response, "無法配對"));
      setPairingInput("");
      setPairingRequired(false);
      await refreshSongs();
      setNotice("iPad 已配對；之後會自動連接這個私人曲庫");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法配對");
    } finally {
      setPairing(false);
    }
  };

  useEffect(() => { void refreshSongs(); }, [refreshSongs]);
  const hasBusySong = useMemo(() => songs.some((song) => busyStatuses.has(song.status)), [songs]);
  useEffect(() => {
    if (!hasBusySong) return;
    const timer = window.setInterval(() => void refreshSongs(), 2500);
    return () => window.clearInterval(timer);
  }, [hasBusySong, refreshSongs]);

  const loadSongData = useCallback(async (
    manifest: SongManifest,
    options?: { signal?: AbortSignal; isCurrent?: () => boolean },
  ): Promise<PracticeSongData | null> => {
    if (!manifest.musicXml || !["review", "confirmed"].includes(manifest.status)) {
      throw new Error("這份譜尚未完成 Clarinet 3 辨識");
    }
    const isCurrent = options?.isCurrent ?? (() => true);
    const musicXmlUrl = resolveSongAssetUrl(manifest.id, manifest.musicXml);
    const measureMapUrl = manifest.measureMap ? resolveSongAssetUrl(manifest.id, manifest.measureMap) : "";
    const totalMusicXmlUrl = manifest.totalMusicXml ? resolveSongAssetUrl(manifest.id, manifest.totalMusicXml) : "";

    const [xmlResponse, mapResponse, bgResponse] = await Promise.all([
      fetchSongAsset(musicXmlUrl, options?.signal),
      measureMapUrl
        ? fetchSongAsset(measureMapUrl, options?.signal).catch(() => null)
        : Promise.resolve(null),
      totalMusicXmlUrl
        ? fetchSongAsset(totalMusicXmlUrl, options?.signal).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!isCurrent()) {
      cancelResponseBody(xmlResponse);
      cancelResponseBody(mapResponse);
      cancelResponseBody(bgResponse);
      return null;
    }
    if (!xmlResponse.ok) {
      cancelResponseBody(mapResponse);
      cancelResponseBody(bgResponse);
      throw new Error("無法讀取辨識結果");
    }

    const cache = songCacheRef.current;
    const manifestSignature = manifestParseSignature(manifest);
    const cached = cache?.peek(manifest.id);
    const xmlEtag = readResponseEtag(xmlResponse);
    const mapPresent = Boolean(mapResponse?.ok);
    const bgPresent = Boolean(bgResponse?.ok);
    const mapEtag = mapPresent ? readResponseEtag(mapResponse) : null;
    const bgEtag = bgPresent ? readResponseEtag(bgResponse) : null;

    const etagFastHit = Boolean(
      cached
      && cached.manifestSignature === manifestSignature
      && xmlEtag !== null
      && cached.xmlEtag === xmlEtag
      && mapPresent === cached.mapPresent
      && (!mapPresent || (mapEtag !== null && cached.mapEtag === mapEtag))
      && bgPresent === cached.bgPresent
      && (!bgPresent || (bgEtag !== null && cached.bgEtag === bgEtag)),
    );
    if (etagFastHit && cached && cache) {
      cancelResponseBody(xmlResponse);
      cancelResponseBody(mapResponse);
      cancelResponseBody(bgResponse);
      cache.get(manifest.id);
      const synced = syncPracticeStatus(cached.data, manifest.practiceStatus);
      cached.data = synced;
      return synced;
    }

    const [xmlText, mapText, backgroundXmlText] = await Promise.all([
      xmlResponse.text(),
      mapPresent && mapResponse ? readTextSafe(mapResponse) : Promise.resolve(null),
      bgPresent && bgResponse ? readTextSafe(bgResponse) : Promise.resolve(null),
    ]);
    if (!isCurrent()) return null;

    const xmlFingerprint = contentFingerprint(xmlText);
    const mapFingerprint = mapText !== null ? contentFingerprint(mapText) : null;
    const bgFingerprint = backgroundXmlText !== null ? contentFingerprint(backgroundXmlText) : null;

    const contentHit = Boolean(
      cached
      && cached.manifestSignature === manifestSignature
      && cached.xmlFingerprint === xmlFingerprint
      && cached.mapPresent === mapPresent
      && cached.mapFingerprint === mapFingerprint
      && cached.bgPresent === bgPresent
      && cached.bgFingerprint === bgFingerprint,
    );
    if (contentHit && cached && cache) {
      cached.xmlEtag = xmlEtag;
      cached.mapEtag = mapEtag;
      cached.bgEtag = bgEtag;
      cache.get(manifest.id);
      const synced = syncPracticeStatus(cached.data, manifest.practiceStatus);
      cached.data = synced;
      return synced;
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
    const data = songDataFromMusicXml(xmlText, manifest, { measureMap, backgroundXmlText });
    cache?.set(manifest.id, {
      manifestSignature,
      xmlEtag,
      xmlFingerprint,
      mapPresent,
      mapEtag,
      mapFingerprint,
      bgPresent,
      bgEtag,
      bgFingerprint,
      data,
    });
    return data;
  }, []);

  const openImportedSong = useCallback(async (manifest: SongManifest) => {
    if (openingRef.current || pendingRef.current) return;
    const generation = openGenerationRef.current + 1;
    openGenerationRef.current = generation;
    openingRef.current = true;
    openingSongIdRef.current = manifest.id;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    openAbortRef.current = controller;
    setOpeningSongId(manifest.id);
    setError(""); setNotice("");
    try {
      const data = await loadSongData(manifest, {
        signal: controller?.signal,
        isCurrent: () => openGenerationRef.current === generation,
      });
      if (!data || openGenerationRef.current !== generation) return;
      setActiveSong({
        data,
        manifest,
        videoId: null,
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
      setError(reason instanceof Error ? reason.message : "無法開啟曲目");
    } finally {
      if (openGenerationRef.current === generation) {
        openingRef.current = false;
        openingSongIdRef.current = null;
        openAbortRef.current = null;
        setOpeningSongId(null);
      }
    }
  }, [loadSongData]);

  useEffect(() => {
    if (!libraryLoaded || pairingRequired || initialHashAppliedRef.current) return;
    initialHashAppliedRef.current = true;
    const targetId = readSongHash();
    if (!targetId) return;
    const match = songs.find((song) => (
      song.id === targetId && Boolean(song.musicXml) && ["review", "confirmed"].includes(song.status)
    ));
    if (match) void openImportedSong(match);
  }, [libraryLoaded, openImportedSong, pairingRequired, songs]);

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
        void openImportedSong(match);
      } else {
        setActiveSong(null);
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    window.addEventListener("popstate", handleHashChange);
    return () => {
      window.removeEventListener?.("hashchange", handleHashChange);
      window.removeEventListener?.("popstate", handleHashChange);
    };
  }, [cancelPendingOpen, openImportedSong]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (moreMenuOpen) {
        setMoreMenuOpen(false);
        moreMenuButtonRef.current?.focus();
      }
      if (showHelp) setShowHelp(false);
      if (showImport && !importing) closeImportModal();
      if (showYouTubeSource && !savingYouTube) closeYouTubeSourceModal();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [closeImportModal, closeYouTubeSourceModal, importing, moreMenuOpen, savingYouTube, showHelp, showImport, showYouTubeSource]);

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
    setImporting(true); setImportError(""); setNotice("");
    try {
      const response = await postImport<{ error?: string; existing?: boolean; youtubeLibrary?: unknown }>(new FormData(event.currentTarget));
      const result = response.data;
      if (!response.ok) throw new Error(apiErrorMessage(response, "新增失敗"));
      if (result?.youtubeLibrary) setYouTubeLibrary(normalizeYouTubeLibrary(result.youtubeLibrary));
      closeImportModal();
      setNotice(result?.existing ? "這份譜已經在曲庫裡" : "已加入曲庫，PC 正在辨識 Clarinet 3");
      await refreshSongs();
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : "新增失敗");
    } finally { setImporting(false); }
  };

  /**
   * Every card action goes through here so exactly one can be in flight, the
   * busy message always names what is happening, and a dropped Wi-Fi
   * connection shows an explanation instead of failing silently.
   */
  const runSongAction = useCallback(async (
    songId: string,
    label: string,
    request: () => Promise<ApiResult<{ error?: string }>>,
    onDone: (result: { error?: string }) => string,
    fallbackError: string,
  ) => {
    if (pendingRef.current || openingRef.current) return;
    pendingRef.current = true;
    setPendingAction({ songId, label });
    setError(""); setNotice("");
    try {
      const response = await request();
      const result = response.data;
      if (!response.ok) { setError(result?.error || fallbackError); return; }
      setNotice(onDone(result ?? {}));
      await refreshSongs();
    } catch {
      setError(`${fallbackError}；請確認 PC 的「單簧管練習室」還開著`);
    } finally {
      pendingRef.current = false;
      setPendingAction(null);
    }
  }, [refreshSongs]);

  const setPracticeStatus = (manifest: SongManifest, nextStatus: PracticeStatus) => runSongAction(
    manifest.id,
    `正在更新為「${practiceStatusLabel(nextStatus)}」…`,
    () => postPracticeStatus<{ error?: string }>(manifest.id, nextStatus),
    () => `已將「${manifest.title}」標記為「${practiceStatusLabel(nextStatus)}」`,
    "無法更新練習狀態",
  );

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
          : "無法更新練習狀態；請確認 PC 的「單簧管練習室」還開著",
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
    if (pendingRef.current || openingRef.current) return Promise.resolve();
    const question = action === "cancel"
      ? `要取消「${manifest.title}」的辨識嗎？`
      : `要刪除「${manifest.title}」與它的 PDF、辨識結果嗎？`;
    if (!window.confirm(question)) return Promise.resolve();
    return runSongAction(
      manifest.id,
      action === "cancel" ? "正在取消辨識，可能要等幾秒…" : "正在刪除曲目…",
      () => {
        if (action === "delete") invalidateSongCache(manifest.id);
        return postSongAction<{ error?: string }>(manifest.id, action);
      },
      () => {
        if (action === "delete") invalidateSongCache(manifest.id);
        return action === "cancel" ? `已取消辨識「${manifest.title}」` : `已刪除「${manifest.title}」`;
      },
      "操作失敗",
    );
  };

  const inspectPartPdf = async (file: File | undefined) => {
    setSourcePageCount(null); setPageStart("1"); setPageEnd(""); setImportError("");
    if (!file) return;
    setReadingPdf(true);
    try {
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      const document = await loadingTask.promise;
      setSourcePageCount(document.numPages);
      // Small part PDFs normally use every page.  Large books require an
      // explicit end page so a 100+ page bundle cannot start by accident.
      setPageEnd(document.numPages > 20 ? "" : String(document.numPages));
      await loadingTask.destroy();
    } catch {
      setImportError("無法讀取這份 PDF 的頁數，請重新選擇檔案");
    } finally {
      setReadingPdf(false);
    }
  };

  const importBackground = async (manifest: SongManifest, file: File) => {
    if (pendingRef.current || openingRef.current) return;
    pendingRef.current = true;
    setImportingBackgroundId(manifest.id); setError(""); setNotice("");
    invalidateSongCache(manifest.id);
    try {
      const form = new FormData();
      form.append("background", file);
      const response = await postImportBackground<Partial<SongManifest> & { error?: string }>(manifest.id, form);
      const result = response.data;
      if (!response.ok) throw new Error(apiErrorMessage(response, "無法匯入總譜"));
      invalidateSongCache(manifest.id);
      setNotice(result?.clarinetPartId
        ? `已為「${manifest.title}」加入總譜背景`
        : "總譜已匯入；請再選擇總譜裡的 Clarinet 3 聲部");
      await refreshSongs();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法匯入總譜");
    } finally {
      pendingRef.current = false;
      setImportingBackgroundId(null);
    }
  };

  const selectClarinetPart = (manifest: SongManifest, partId: string) => {
    if (!partId || partId === manifest.clarinetPartId) return Promise.resolve();
    return runSongAction(
      manifest.id,
      "正在設定 Clarinet 3 聲部…",
      () => {
        invalidateSongCache(manifest.id);
        return postSelectClarinet<{ error?: string }>(manifest.id, partId);
      },
      () => {
        invalidateSongCache(manifest.id);
        return `已設定「${manifest.title}」的 Clarinet 3 聲部，播放時不會重複`;
      },
      "無法設定 Clarinet 3 聲部",
    );
  };

  const youtubeAction = useCallback(async (action: string, payload: Record<string, unknown>) => {
    const response = await postYouTube<{ error?: string; youtubeLibrary?: unknown }>(action, payload);
    const result = response.data;
    if (!response.ok || !result?.youtubeLibrary) throw new Error(apiErrorMessage(response, "無法儲存 YouTube 設定"));
    const normalized = normalizeYouTubeLibrary(result.youtubeLibrary);
    setYouTubeLibrary(normalized);
    return normalized;
  }, []);

  const saveYouTubeSource = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingYouTube(true); setYouTubeSourceError(""); setNotice("");
    try {
      const form = new FormData(event.currentTarget);
      await youtubeAction("source", { url: String(form.get("youtubeUrl") || "") });
      closeYouTubeSourceModal();
      setNotice("YouTube 影片／播放清單已加入；開啟樂譜後請再確認配對");
    } catch (reason) {
      setYouTubeSourceError(reason instanceof Error ? reason.message : "無法儲存 YouTube 設定");
    } finally {
      setSavingYouTube(false);
    }
  };

  const selectVideo = useCallback((videoId: string | null) => {
    setActiveSong((current) => current ? { ...current, videoId } : current);
  }, []);

  const practiceCounts = useMemo(() => {
    const counts: Record<PracticeFilter, number> = { all: songs.length, practicing: 0, todo: 0, archived: 0 };
    for (const song of songs) {
      counts[normalizePracticeStatus(song.practiceStatus)] += 1;
    }
    return counts;
  }, [songs]);

  const visibleSongs = useMemo(() => {
    const filtered = practiceFilter === "all"
      ? songs
      : songs.filter((song) => normalizePracticeStatus(song.practiceStatus) === practiceFilter);
    return filtered
      .map((song, index) => ({ song, index }))
      .sort((left, right) => {
        const leftBusy = busyStatuses.has(left.song.status) ? 0 : 1;
        const rightBusy = busyStatuses.has(right.song.status) ? 0 : 1;
        if (leftBusy !== rightBusy) return leftBusy - rightBusy;
        const leftRank = practiceStatusRank(normalizePracticeStatus(left.song.practiceStatus));
        const rightRank = practiceStatusRank(normalizePracticeStatus(right.song.practiceStatus));
        if (leftRank !== rightRank) return leftRank - rightRank;
        return left.index - right.index;
      })
      .map((entry) => entry.song);
  }, [practiceFilter, songs]);

  // One place decides whether the screen is busy, so no async path can leave
  // the buttons live while work is still running.
  const busyMessage = openingSongId ? "正在開啟樂譜，請稍候…"
    : importingBackgroundId ? "正在匯入總譜…"
    : pendingAction?.label ?? "";
  const anyTaskRunning = Boolean(busyMessage);

  const exitActiveSong = useCallback(() => {
    cancelPendingOpen();
    setActiveSong(null);
    if (typeof window !== "undefined" && window.location && parseSongHash(window.location.hash)) {
      const base = `${window.location.pathname ?? "/"}${window.location.search ?? ""}`;
      if (typeof window.history?.replaceState === "function") {
        window.history.replaceState(null, "", base);
      } else if (typeof window.history?.pushState === "function") {
        window.history.pushState(null, "", base);
      } else {
        try { window.location.hash = ""; } catch { /* ignore */ }
      }
    }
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
        youtubeLibrary={youtubeLibrary}
        selectedVideoId={activeSong.videoId}
        onSelectVideo={selectVideo}
        onYouTubeAction={youtubeAction}
        onBack={exitActiveSong}
        layoutMode={layoutMode}
      />
    </ErrorBoundary>
  );

  const showHelpDialog = () => { setMoreMenuOpen(false); setShowHelp(true); };
  const openYouTubeFromHeader = () => { setMoreMenuOpen(false); openYouTubeSourceModal(); };

  return (
    <ErrorBoundary>
      <main className="library-app" data-layout={layoutMode}>
      <LibraryHeader
        pairingCode={pairingCode}
        canWrite={canWrite}
        busy={anyTaskRunning}
        moreMenuOpen={moreMenuOpen}
        moreMenuRef={moreMenuRef}
        moreMenuButtonRef={moreMenuButtonRef}
        onToggleMoreMenu={() => setMoreMenuOpen(!moreMenuOpen)}
        onShowHelp={showHelpDialog}
        onOpenYouTube={openYouTubeFromHeader}
        onOpenImport={openImportModal}
      />

      <section className="library-content">
        {!pairingRequired && <div className="library-intro">
          <div><span className="eyebrow">CLARINET 3</span><h2>選一首開始練習</h2></div>
          <p>點選曲目開始練習；可對照原譜與辨識譜，YouTube 伴奏獨立控制。</p>
        </div>}
        {!libraryLoaded && <div className="notice loading" role="status"><span className="busy-spinner" aria-hidden="true" />正在載入曲庫…</div>}
        {libraryLoaded && !apiAvailable && <div className="notice error" role="alert">曲庫服務尚未啟動。請在 Windows 通知區右鍵點選 C 圖示「啟動播放器」，或在工作排程器啟動 CueScore Player。</div>}
        {notice && (
          <div className="notice" role="status">
            {notice}
            <button type="button" className="notice-dismiss" aria-label="關閉訊息" onClick={() => setNotice("")}>×</button>
          </div>
        )}
        {error && (
          <div className="notice error" role="alert">
            {error}
            <button type="button" className="notice-dismiss" aria-label="關閉訊息" onClick={() => setError("")}>×</button>
          </div>
        )}

        {libraryLoaded && pairingRequired && <form className="pairing-panel" onSubmit={(event) => void pairDevice(event)}>
          <span className="eyebrow">第一次連接</span>
          <h2>配對這台 iPad</h2>
          <p>回到 PC 的曲庫畫面，輸入右上角顯示的六位數配對碼。Safari 配對一次後會記住。</p>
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

        {libraryLoaded && !pairingRequired && songs.length > 0 && (
          <LibraryFilterBar practiceFilter={practiceFilter} practiceCounts={practiceCounts} onPracticeFilter={setPracticeFilter} />
        )}

        {libraryLoaded && !pairingRequired && <div className="song-grid">
          {!songs.length && <LibraryEmptyLibraryCard canWrite={canWrite} busy={anyTaskRunning} onOpenImport={openImportModal} />}

          {songs.length > 0 && !visibleSongs.length && <LibraryNoMatchCard practiceFilter={practiceFilter} onShowAll={() => setPracticeFilter("all")} />}

          {visibleSongs.map((song) => (
            <LibrarySongCard
              key={song.id}
              song={song}
              canWrite={canWrite}
              locked={anyTaskRunning}
              busyMessage={pendingAction?.songId === song.id || importingBackgroundId === song.id ? busyMessage : null}
              opening={openingSongId === song.id}
              importingBackground={importingBackgroundId === song.id}
              onPracticeStatus={(status) => void setPracticeStatus(song, status)}
              onOpen={() => void openImportedSong(song)}
              onReviewScore={() => setReviewScore(song)}
              onSelectPart={(partId) => void selectClarinetPart(song, partId)}
              onImportBackground={(file) => void importBackground(song, file)}
              onCancel={() => void manageSong(song, "cancel")}
              onRetry={() => void retrySong(song)}
              onDelete={() => void manageSong(song, "delete")}
            />
          ))}
        </div>}
      </section>

      <footer className="app-footer"><span>私人曲庫</span> PDF 留在 PC · YouTube 播放需要網路 · <a href="/LICENSE.txt" target="_blank" rel="noreferrer">AGPL-3.0-only，無擔保</a> · <a href="/cuescore-source.tar.gz" download>原始碼</a></footer>

      {anyTaskRunning && (
        // Present from the first millisecond so stray taps land here rather
        // than on the app; the CSS only fades it in if the wait is real.
        <div className="busy-overlay" role="status" aria-live="polite">
          <div className="busy-card">
            <span className="busy-spinner" aria-hidden="true" />
            <strong>{busyMessage}</strong>
            <small>請稍等一下，不用重複點</small>
          </div>
        </div>
      )}

      {showImport && (
        <LibraryImportDialog
          importing={importing}
          readingPdf={readingPdf}
          sourcePageCount={sourcePageCount}
          pageStart={pageStart}
          pageEnd={pageEnd}
          importError={importError}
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

      {reviewScore?.totalPdf && <TotalScoreReview title={reviewScore.title} pdfUrl={`/library/${encodeURIComponent(reviewScore.id)}/${encodeURIComponent(reviewScore.totalPdf)}`} onClose={() => setReviewScore(null)} />}
      {showHelp && <LibraryHelpDialog serverPort={serverPort} ipadAccessUrl={ipadAccessUrl} onClose={() => setShowHelp(false)} />}
    </main>
    </ErrorBoundary>
  );
}
