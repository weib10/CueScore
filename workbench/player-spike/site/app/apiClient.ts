/**
 * Every request the player makes to the CueScore server lives here, one named
 * function per endpoint.  Adding an endpoint means adding one small function
 * that calls `requestJson` (or `fetchSongAsset` for static files).
 *
 * This module has no run-time imports on purpose: the library UI (portable-src)
 * imports from site/app, never the other way around, so response shapes are
 * supplied by the caller as type parameters.
 */
import type { InstrumentId } from "./instruments";

export type ApiErrorBody = { error?: string };

/**
 * One library folder as the server stores it (ids are made by the server, 16 hex characters).
 * Each instrument has its own folders, and a song only goes into a folder of its own instrument.
 */
export type LibraryFolder = { id: string; name: string; createdAt: string; instrument: InstrumentId };

/**
 * The server's normalized folder state.  `folders` is in display order; `assignments`
 * maps a song id to the id of the one folder it is in (a song missing from it is unfiled).
 * Every folder endpoint answers with the whole object.
 */
export type FoldersState = {
  schemaVersion?: number;
  folders: LibraryFolder[];
  assignments: Record<string, string>;
};

/**
 * The folder fields GET /api/songs adds to its response.  `foldersError` is a one-line
 * message when folders.json could not be read; the listing is still complete.  `folders` is
 * null when that may pass (another program holds the file), and empty when the file is damaged.
 */
export type SongsFolderFields = { folders?: FoldersState | null; foldersError?: string };

/** A response whose body has already been read and parsed as JSON. */
export type ApiResult<T> = {
  ok: boolean;
  status: number;
  /** Parsed JSON body, or null when the body is empty or not valid JSON. */
  data: T | null;
};

/** null for a body that is empty or not JSON, and for one that breaks off unless `whole` asks for that to throw, as fetch does. */
async function readJsonSafe<T>(response: Response, whole: boolean): Promise<T | null> {
  try {
    if (typeof response.text === "function") {
      const text = await response.text();
      if (!text.trim()) return null;
      return JSON.parse(text) as T;
    }
    if (typeof response.json === "function") {
      return await response.json() as T;
    }
    return null;
  } catch (reason) {
    if (whole && reason instanceof TypeError) throw reason;
    return null;
  }
}

/** Send a request and read the JSON body.  Network failures still throw. */
async function requestJson<T>(url: string, init: RequestInit, whole = false): Promise<ApiResult<T>> {
  const response = await fetch(url, init);
  const data = await readJsonSafe<T>(response, whole);
  return { ok: response.ok, status: response.status, data };
}

/** An answer takes well under a second; without one after this long the connection is taken for dead. */
const ANSWER_MS = 15_000;

/**
 * For requests that may be given up. A browser itself gives up on a dead connection only after a minute or so.
 * An old browser has no AbortSignal.timeout: it waits as long as it always did.
 */
const givingUp = (): RequestInit => (
  typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? { signal: AbortSignal.timeout(ANSWER_MS) } : {}
);

const JSON_HEADERS = { "Content-Type": "application/json" };

function postJson<T>(url: string, payload: unknown, init: RequestInit = {}): Promise<ApiResult<T>> {
  return requestJson<T>(url, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
    ...init,
  });
}

/** The server's own message for a failed request, or `fallback` when it sent none. */
export function apiErrorMessage(result: ApiResult<ApiErrorBody>, fallback: string): string {
  return result.data?.error || fallback;
}

/** GET /api/health: server health, and which build is running (appVersion, appCommit). */
export const fetchHealth = <T>() => requestJson<T>("/api/health", { cache: "no-store" });

/** GET /api/songs: the library listing. */
export const fetchSongs = <T>() => requestJson<T>("/api/songs", { cache: "no-store", ...givingUp() });

/** POST /api/pair: pair this device using the 6-digit code. */
export const postPair = <T>(code: string) => postJson<T>("/api/pair", { code });

/**
 * POST /api/import: add a score of `instrument`.  `body` is the import form's FormData.
 * `folderId` puts the song in that folder (one of the instrument's); leave it out (or null)
 * for none.
 */
export function postImport<T>(body: FormData, instrument: InstrumentId, folderId?: string | null) {
  body.set("instrument", instrument);
  if (folderId) body.set("folderId", folderId);
  // Its answer says whether the song was new. Lost halfway, it can be sent again: the PC knows a score by its content.
  return requestJson<T>("/api/import", { method: "POST", body }, true);
}

/** POST /api/songs/<id>/practice: set the practice status. */
export const postPracticeStatus = <T>(songId: string, practiceStatus: string) => (
  postJson<T>(`/api/songs/${songId}/practice`, { practiceStatus })
);

/** One press on 「這小節怪怪的」. The server adds when it was, the song and its own version. */
export type MeasureReport = {
  /** The printed numbers of what had just sounded, in the order heard. */
  measures: number[];
  /** The same measures by the player's ids: where several movements share one PDF, the numbers start again. */
  measureIds: string[];
  /** Which time through, for the last of them. */
  pass: number;
  playing: boolean;
  /** What was playing. A video has no measures: these are then the ones the score sounded last. */
  led: "score" | "video";
  bpm: number;
  partVolume: number;
  backgroundVolume: number;
};

/** POST /api/songs/<id>/report: keep a press on 「這小節怪怪的」. Given up and pressed again, it is at worst kept twice. */
export const postReport = <T>(songId: string, report: MeasureReport) => (
  postJson<T>(`/api/songs/${songId}/report`, report, givingUp())
);

/** POST /api/songs/<id>/retry-song: start recognition again. */
export const postRetrySong = <T>(songId: string) => (
  requestJson<T>(`/api/songs/${songId}/retry-song`, { method: "POST" })
);

/** POST /api/songs/<id>/cancel or /delete. */
export const postSongAction = <T>(songId: string, action: "cancel" | "delete") => (
  requestJson<T>(`/api/songs/${songId}/${action}`, { method: "POST" })
);

/** POST /api/songs/<id>/import-background: attach a full score.  `body` is FormData. */
export const postImportBackground = <T>(songId: string, body: FormData) => (
  requestJson<T>(`/api/songs/${songId}/import-background`, { method: "POST", body })
);

/** POST /api/songs/<id>/select-part: choose which part of the full score is the song's own part. */
export const postSelectPart = <T>(songId: string, partId: string) => (
  postJson<T>(`/api/songs/${songId}/select-part`, { partId })
);

/** POST /api/folders/create: add a folder of `instrument` at the end of the list. */
export const createFolder = <T = FoldersState>(name: string, instrument: InstrumentId) => (
  postJson<T>("/api/folders/create", { name, instrument })
);

/** POST /api/folders/<id>/rename. */
export const renameFolder = <T = FoldersState>(folderId: string, name: string) => (
  postJson<T>(`/api/folders/${folderId}/rename`, { name })
);

/** POST /api/folders/<id>/delete: removes the folder and its assignments, never a song. */
export const deleteFolder = <T = FoldersState>(folderId: string) => postJson<T>(`/api/folders/${folderId}/delete`, {});

/**
 * POST /api/folders/reorder: `ids` must be every folder id of `instrument`, in the new order;
 * the other instruments' folders keep their places.
 */
export const reorderFolders = <T = FoldersState>(ids: string[], instrument: InstrumentId) => (
  postJson<T>("/api/folders/reorder", { ids, instrument })
);

/** POST /api/songs/<id>/folder: move a song into a folder, or to unfiled with null. */
export const setSongFolder = <T = FoldersState>(songId: string, folderId: string | null) => (
  postJson<T>(`/api/songs/${songId}/folder`, { folderId })
);

/** POST /api/youtube/<action>: change the YouTube settings. */
export const postYouTube = <T>(action: string, payload: Record<string, unknown>) => (
  postJson<T>(`/api/youtube/${action}`, payload)
);

/**
 * GET a static song file (MusicXML, measure map).  Returns the raw Response so
 * the caller can read headers and the body itself.  Deliberately not async:
 * the caller receives fetch's own promise.
 */
export function fetchSongAsset(url: string, signal?: AbortSignal, noteGeometry = false): Promise<Response> {
  if (noteGeometry) return fetch(url, { cache: "no-cache", signal, headers: { "X-CueScore-Note-Geometry": "1" } });
  return fetch(url, signal ? { cache: "no-cache", signal } : { cache: "no-cache" });
}
