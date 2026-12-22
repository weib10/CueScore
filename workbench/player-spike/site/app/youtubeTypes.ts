export type YouTubeSegment = {
  id: string;
  name: string;
  startSeconds: number;
  endSeconds: number;
  scoreStartOccurrenceId: string;
  scoreEndOccurrenceId: string;
  confirmed: boolean;
  updatedAt?: string;
};

export type YouTubeVideoConfig = {
  videoId: string;
  /** The first song the video is paired with; the segments are timed against it. */
  songId: string | null;
  /** Songs of other instruments it is paired with as well (at most one song per instrument). */
  otherSongIds?: string[];
  title?: string;
  titleUnavailable?: boolean;
  segments: YouTubeSegment[];
  updatedAt?: string;
};

export type YouTubePlaylistSource = {
  playlistId: string;
  url: string;
};

export type YouTubeLibrary = {
  schemaVersion: 1;
  playlist: YouTubePlaylistSource | null;
  playlistVideoIds: string[];
  standaloneVideoIds: string[];
  videos: Record<string, YouTubeVideoConfig>;
};

export const emptyYouTubeLibrary = (): YouTubeLibrary => ({
  schemaVersion: 1,
  playlist: null,
  playlistVideoIds: [],
  standaloneVideoIds: [],
  videos: {},
});

/** Every song a video is paired with. */
export function videoSongIds(video: YouTubeVideoConfig | null | undefined): string[] {
  return [video?.songId, ...(video?.otherSongIds ?? [])].filter((id): id is string => Boolean(id));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean),
  ));
}

function parseFiniteNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

function normalizeYouTubeSegment(raw: unknown): YouTubeSegment | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const scoreStartOccurrenceId = typeof raw.scoreStartOccurrenceId === "string" ? raw.scoreStartOccurrenceId.trim() : "";
  const scoreEndOccurrenceId = typeof raw.scoreEndOccurrenceId === "string" ? raw.scoreEndOccurrenceId.trim() : "";
  const startSeconds = parseFiniteNumber(raw.startSeconds);
  const endSeconds = parseFiniteNumber(raw.endSeconds);
  if (
    !id
    || !scoreStartOccurrenceId
    || !scoreEndOccurrenceId
    || !Number.isFinite(startSeconds)
    || !Number.isFinite(endSeconds)
    || startSeconds < 0
    || endSeconds <= startSeconds
  ) {
    return null;
  }
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "練習片段";
  const confirmed = typeof raw.confirmed === "boolean" ? raw.confirmed : true;
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : undefined;
  return {
    id,
    name,
    startSeconds,
    endSeconds,
    scoreStartOccurrenceId,
    scoreEndOccurrenceId,
    confirmed,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function normalizeYouTubeLibrary(raw: unknown): YouTubeLibrary {
  if (!isPlainObject(raw)) return emptyYouTubeLibrary();

  let playlist: YouTubePlaylistSource | null = null;
  if (isPlainObject(raw.playlist)) {
    const playlistId = typeof raw.playlist.playlistId === "string" ? raw.playlist.playlistId.trim() : "";
    const url = typeof raw.playlist.url === "string" ? raw.playlist.url.trim() : "";
    if (playlistId) {
      playlist = {
        playlistId,
        url: url || `https://www.youtube.com/playlist?list=${playlistId}`,
      };
    }
  }

  const playlistVideoIds = normalizeIdList(raw.playlistVideoIds);
  const standaloneVideoIds = normalizeIdList(raw.standaloneVideoIds);
  const videos: Record<string, YouTubeVideoConfig> = {};

  if (isPlainObject(raw.videos)) {
    for (const [rawKey, rawVideo] of Object.entries(raw.videos)) {
      if (!isPlainObject(rawVideo)) continue;
      const videoId = (typeof rawVideo.videoId === "string" && rawVideo.videoId.trim())
        ? rawVideo.videoId.trim()
        : rawKey.trim();
      if (!videoId) continue;
      const songId = typeof rawVideo.songId === "string" && rawVideo.songId.trim()
        ? rawVideo.songId.trim()
        : null;
      const title = typeof rawVideo.title === "string" ? rawVideo.title.trim() : undefined;
      const titleUnavailable = Boolean(rawVideo.titleUnavailable) && !title;
      const rawSegments = Array.isArray(rawVideo.segments) ? rawVideo.segments : [];
      const segments = rawSegments
        .map(normalizeYouTubeSegment)
        .filter((segment): segment is YouTubeSegment => segment !== null);
      const updatedAt = typeof rawVideo.updatedAt === "string" && rawVideo.updatedAt ? rawVideo.updatedAt : undefined;
      videos[videoId] = {
        videoId,
        songId,
        otherSongIds: normalizeIdList(rawVideo.otherSongIds),
        ...(title !== undefined ? { title } : {}),
        titleUnavailable,
        segments,
        ...(updatedAt ? { updatedAt } : {}),
      };
    }
  }

  return {
    schemaVersion: 1,
    playlist,
    playlistVideoIds,
    standaloneVideoIds,
    videos,
  };
}

export function orderedYouTubeVideoIds(library: YouTubeLibrary | null | undefined): string[] {
  const playlistIds = normalizeIdList(library?.playlistVideoIds);
  const standaloneIds = normalizeIdList(library?.standaloneVideoIds);
  const videos = isPlainObject(library?.videos) ? library.videos : {};
  return Array.from(new Set([
    ...playlistIds,
    ...standaloneIds,
    ...Object.entries(videos)
      .filter(([, video]) => Boolean(
        video
        && typeof video === "object"
        && (videoSongIds(video).length || (Array.isArray(video.segments) && video.segments.length)),
      ))
      .map(([videoId]) => videoId),
  ]));
}
