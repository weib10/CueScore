/**
 * Every request the player makes to the CueScore server lives here, one named
 * function per endpoint.  Adding an endpoint means adding one small function
 * that calls `requestJson` (or `fetchSongAsset` for static files).
 *
 * This module has no imports on purpose: the library UI (portable-src) imports
 * from site/app, never the other way around, so response shapes are supplied
 * by the caller as type parameters.
 */

export type ApiErrorBody = { error?: string };

/** A response whose body has already been read and parsed as JSON. */
export type ApiResult<T> = {
  ok: boolean;
  status: number;
  /** Parsed JSON body, or null when the body is empty or not valid JSON. */
  data: T | null;
};

async function readJsonSafe<T>(response: Response): Promise<T | null> {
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
  } catch {
    return null;
  }
}

/** Send a request and read the JSON body.  Network failures still throw. */
async function requestJson<T>(url: string, init: RequestInit): Promise<ApiResult<T>> {
  const response = await fetch(url, init);
  const data = await readJsonSafe<T>(response);
  return { ok: response.ok, status: response.status, data };
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function postJson<T>(url: string, payload: unknown): Promise<ApiResult<T>> {
  return requestJson<T>(url, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

/** The server's own message for a failed request, or `fallback` when it sent none. */
export function apiErrorMessage(result: ApiResult<ApiErrorBody>, fallback: string): string {
  return result.data?.error || fallback;
}

/** GET /api/songs: the library listing. */
export const fetchSongs = <T>() => requestJson<T>("/api/songs", { cache: "no-store" });

/** POST /api/pair: pair this device using the 6-digit code. */
export const postPair = <T>(code: string) => postJson<T>("/api/pair", { code });

/** POST /api/import: add a score.  `body` is the import form's FormData. */
export const postImport = <T>(body: FormData) => requestJson<T>("/api/import", { method: "POST", body });

/** POST /api/songs/<id>/practice: set the practice status. */
export const postPracticeStatus = <T>(songId: string, practiceStatus: string) => (
  postJson<T>(`/api/songs/${songId}/practice`, { practiceStatus })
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

/** POST /api/songs/<id>/select-clarinet: choose the Clarinet 3 part in the full score. */
export const postSelectClarinet = <T>(songId: string, partId: string) => (
  postJson<T>(`/api/songs/${songId}/select-clarinet`, { partId })
);

/** POST /api/youtube/<action>: change the YouTube settings. */
export const postYouTube = <T>(action: string, payload: Record<string, unknown>) => (
  postJson<T>(`/api/youtube/${action}`, payload)
);

/** POST /api/shutdown: stop the service. */
export const postShutdown = <T>() => requestJson<T>("/api/shutdown", { method: "POST" });

/**
 * GET a static song file (MusicXML, measure map).  Returns the raw Response so
 * the caller can read headers and the body itself.  Deliberately not async:
 * the caller receives fetch's own promise.
 */
export function fetchSongAsset(url: string, signal?: AbortSignal): Promise<Response> {
  return fetch(url, signal ? { cache: "no-cache", signal } : { cache: "no-cache" });
}
