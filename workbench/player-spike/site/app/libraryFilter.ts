/**
 * What the library list shows: the folder, practice-status and title-search filters,
 * the card order, the counts on the pills and folder tabs, and the folder a device
 * remembers.  Pure functions only (no React, no fetch), so the UI package wires them
 * up and the tests exercise them directly.
 */
import type { FoldersState } from "./apiClient";
import { parseInstrumentId, type InstrumentId } from "./instruments";
import {
  normalizePracticeStatus,
  practiceStatusRank,
  type PracticeFilter,
  type PracticeStatus,
} from "./practiceStatus";

/** "all" shows every song, "unfiled" the songs in no folder, anything else is a folder id. */
export type FolderSelection = string;
export const ALL_FOLDERS = "all";
export const UNFILED_FOLDER = "unfiled";

/** The least a song needs to be filtered and sorted (a SongManifest fits). */
export type ListedSong = {
  id: string;
  instrument?: InstrumentId;
  title?: string;
  status?: string;
  practiceStatus?: unknown;
};

/** Song id to folder id, as in the server's folders object. */
export type FolderAssignments = Readonly<Record<string, string>>;

/** The folders that exist, when the caller wants assignments to a missing folder treated as unfiled. */
export type KnownFolders = ReadonlyArray<{ id: string }>;

export type LibraryFilter = {
  folder: FolderSelection;
  practice: PracticeFilter;
  query: string;
};

/** Songs whose cards sit first: the server is still working on them. */
export const BUSY_SONG_STATUSES: ReadonlySet<string> = new Set(["queued", "rendering", "recognizing"]);

const hasOwn = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);

/** A well-formed folders object from whatever the server sent (or the empty one). */
export function normalizeFoldersState(value: unknown): FoldersState {
  const empty: FoldersState = { folders: [], assignments: {} };
  if (!value || typeof value !== "object") return empty;
  const raw = value as { schemaVersion?: unknown; folders?: unknown; assignments?: unknown };
  const folders: FoldersState["folders"] = [];
  if (Array.isArray(raw.folders)) {
    for (const entry of raw.folders) {
      if (!entry || typeof entry !== "object") continue;
      const { id, name, createdAt, instrument } = entry as { id?: unknown; name?: unknown; createdAt?: unknown; instrument?: unknown };
      if (typeof id !== "string" || !id || typeof name !== "string") continue;
      folders.push({
        id, name, createdAt: typeof createdAt === "string" ? createdAt : "", instrument: parseInstrumentId(instrument),
      });
    }
  }
  const assignments: Record<string, string> = {};
  if (raw.assignments && typeof raw.assignments === "object" && !Array.isArray(raw.assignments)) {
    for (const [songId, folderId] of Object.entries(raw.assignments)) {
      if (typeof folderId === "string" && folderId) assignments[songId] = folderId;
    }
  }
  const state: FoldersState = { folders, assignments };
  if (typeof raw.schemaVersion === "number") state.schemaVersion = raw.schemaVersion;
  return state;
}

/*
 * The library shows one instrument at a time: every filter, count and folder list below works on
 * that instrument's songs and folders, taken out by these two.
 */
export function instrumentSongs<S extends ListedSong>(songs: readonly S[], instrument: InstrumentId): S[] {
  return songs.filter((song) => parseInstrumentId(song.instrument) === instrument);
}

/** The instrument's folders.  Assignments stay whole: a song of another instrument is simply not listed. */
export function instrumentFolders(state: FoldersState, instrument: InstrumentId): FoldersState {
  return { ...state, folders: state.folders.filter((folder) => folder.instrument === instrument) };
}

/**
 * Normalize a raw song title for display by replacing underscores with spaces and collapsing runs of whitespace.
 */
export const cleanTitleText = (text: string): string => text.replace(/_/g, " ").replace(/\s{2,}/g, " ").trim();

/**
 * Format a song title for display as [piece, subtitle].
 * Underscores become spaces, and dash subtitles, parenthetical subtitles, or trailing
 * instrument/part suffixes (e.g. _Bb_Clarinet, -Bb-Clarinet-3, _CL3, _STRQ_vc, _Cello)
 * are split out for the metadata line. Search and aria-label keep the raw title.
 */
export function splitTitle(title: string): [piece: string, rest: string | null] {
  const [, piece, movement, part] = /^(.+?)(?: - (.+)| (\(.+\)))$/.exec(title) ?? [];
  if (piece) return [cleanTitleText(piece), cleanTitleText(movement ?? part)];
  // Only split an unambiguous trailing part separated by whitespace, "-" or "_".
  const match = /^(.+?)[\s-_]((?:B[b♭][\s-_])?(?:Clarinet(?:[\s-_]?\d+)?|CL[\s-_]?\d+)|(?:STRQ[\s-_])?(?:Cello|vc|Ce))$/i.exec(title);
  if (match) return [cleanTitleText(match[1]), match[2].replace(/[-_]+/g, " ").replace(/\s{2,}/g, " ").trim()];
  return [cleanTitleText(title), null];
}

/**
 * Format a song title as a single clean display string for headers and document.title.
 */
export function formatDisplayTitle(title: string): string {
  const [piece, rest] = splitTitle(title);
  return rest ? `${piece} · ${rest}` : piece;
}

/**
 * The text a title is searched by: NFKC (so full-width and half-width forms match),
 * lower case, and no whitespace at all (so "a b" finds "ab" and the other way round).
 */
export function normalizeSearch(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

/**
 * The folder a song is in, or null for unfiled.  An assignment to a folder that is not in
 * `folders` (when given) counts as unfiled, so a stale entry never hides a song.
 */
export function songFolderId(songId: string, assignments: FolderAssignments, folders?: KnownFolders): string | null {
  if (!hasOwn(assignments, songId)) return null;
  const folderId = assignments[songId];
  if (typeof folderId !== "string" || !folderId) return null;
  if (folders && !folders.some((folder) => folder.id === folderId)) return null;
  return folderId;
}

function inFolder(
  song: ListedSong,
  folder: FolderSelection,
  assignments: FolderAssignments,
  folders?: KnownFolders,
): boolean {
  if (folder === ALL_FOLDERS) return true;
  const assigned = songFolderId(song.id, assignments, folders);
  return folder === UNFILED_FOLDER ? assigned === null : assigned === folder;
}

/** `normalizedQuery` is already through normalizeSearch; an empty one matches every title. */
function titleMatches(song: ListedSong, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const raw = song.title ?? "";
  return normalizeSearch(raw).includes(normalizedQuery)
    || normalizeSearch(cleanTitleText(raw)).includes(normalizedQuery)
    || normalizeSearch(formatDisplayTitle(raw)).includes(normalizedQuery);
}

/** The songs that are in the folder AND have the practice status AND match the title search. */
export function filterSongs<S extends ListedSong>(
  songs: readonly S[],
  filter: LibraryFilter,
  assignments: FolderAssignments,
  folders?: KnownFolders,
): S[] {
  const query = normalizeSearch(filter.query);
  return songs.filter((song) => (
    inFolder(song, filter.folder, assignments, folders)
    && titleMatches(song, query)
    && (filter.practice === "all" || normalizePracticeStatus(song.practiceStatus) === filter.practice)
  ));
}

/**
 * The numbers on the practice-status pills: songs in the current folder that match the
 * search, split by status.  `all` is their total, whatever pill is selected.
 */
export function practiceCounts(
  songs: readonly ListedSong[],
  scope: Pick<LibraryFilter, "folder" | "query">,
  assignments: FolderAssignments,
  folders?: KnownFolders,
): Record<PracticeFilter, number> {
  const counts: Record<PracticeFilter, number> = { all: 0, practicing: 0, todo: 0, archived: 0 };
  for (const song of filterSongs(songs, { ...scope, practice: "all" }, assignments, folders)) {
    counts.all += 1;
    counts[normalizePracticeStatus(song.practiceStatus)] += 1;
  }
  return counts;
}

export type FolderCounts = {
  all: number;
  unfiled: number;
  /** Folder id to song count; every known folder has an entry, an empty one with 0. */
  byFolder: Record<string, number>;
};

/**
 * The numbers on the folder tabs.  With a `query`, only songs whose title matches it are
 * counted (the default counts every song).  Practice status never narrows these.
 */
export function folderCounts(
  songs: readonly ListedSong[],
  assignments: FolderAssignments,
  folders: KnownFolders,
  query = "",
): FolderCounts {
  const counts: FolderCounts = { all: 0, unfiled: 0, byFolder: {} };
  for (const folder of folders) counts.byFolder[folder.id] = 0;
  const normalizedQuery = normalizeSearch(query);
  for (const song of songs) {
    if (!titleMatches(song, normalizedQuery)) continue;
    counts.all += 1;
    const folderId = songFolderId(song.id, assignments, folders);
    if (folderId === null) counts.unfiled += 1;
    else counts.byFolder[folderId] += 1;
  }
  return counts;
}

/** The songs practised on this device first, the latest in front; the others stay in the order they came in. */
export function recentFirst<S extends Pick<ListedSong, "id">>(songs: readonly S[], playedAt: ReadonlyMap<string, number>): S[] {
  return [...songs].sort((left, right) => (playedAt.get(right.id) ?? 0) - (playedAt.get(left.id) ?? 0));
}

/**
 * The card order: songs the server is working on first, then practicing, to-practice,
 * archived, and within each group the order the songs came in.
 */
function compareBySongState(
  left: { song: ListedSong; index: number },
  right: { song: ListedSong; index: number },
): number {
  const leftBusy = BUSY_SONG_STATUSES.has(left.song.status ?? "") ? 0 : 1;
  const rightBusy = BUSY_SONG_STATUSES.has(right.song.status ?? "") ? 0 : 1;
  if (leftBusy !== rightBusy) return leftBusy - rightBusy;
  const leftRank = practiceStatusRank(normalizePracticeStatus(left.song.practiceStatus));
  const rightRank = practiceStatusRank(normalizePracticeStatus(right.song.practiceStatus));
  if (leftRank !== rightRank) return leftRank - rightRank;
  return left.index - right.index;
}

/**
 * Sort cards.  Without `frozenOrder` this is the full sort above.  With it (a list of song
 * ids, normally the order from the last full sort) songs already in the list keep that order
 * whatever their status is now, and songs not in it come after, in the full-sort order.  So a
 * practice-status change moves no card until the caller sorts again without `frozenOrder`.
 */
export function sortSongs<S extends ListedSong>(songs: readonly S[], frozenOrder?: readonly string[] | null): S[] {
  const entries = songs.map((song, index) => ({ song, index }));
  if (!frozenOrder) return entries.sort(compareBySongState).map((entry) => entry.song);
  const position = new Map<string, number>();
  frozenOrder.forEach((id, place) => { if (!position.has(id)) position.set(id, place); });
  const kept = entries.filter((entry) => position.has(entry.song.id));
  const added = entries.filter((entry) => !position.has(entry.song.id));
  kept.sort((left, right) => (position.get(left.song.id) as number) - (position.get(right.song.id) as number));
  added.sort(compareBySongState);
  return [...kept, ...added].map((entry) => entry.song);
}

/** The ids of songs in display order: store this to freeze the order later. */
export function songOrderIds(songs: readonly ListedSong[]): string[] {
  return songs.map((song) => song.id);
}

/** A group of the list under 全部: songs being processed, then one group per practice status. */
export type SongSectionKey = "busy" | PracticeStatus;

/** The groups in the order they are shown. */
export const SONG_SECTION_ORDER: readonly SongSectionKey[] = ["busy", "practicing", "todo", "archived"];

/** Song id to the group it was sorted into. */
export type SongSectionMap = Readonly<Record<string, SongSectionKey>>;

/** The group a song belongs in right now: processing songs first, the rest by practice status. */
export function songSectionKey(song: ListedSong): SongSectionKey {
  return BUSY_SONG_STATUSES.has(song.status ?? "") ? "busy" : normalizePracticeStatus(song.practiceStatus);
}

/** The group of each song as the list stands: store this with the order, so a held row keeps its group. */
export function songSectionKeys(songs: readonly ListedSong[]): SongSectionMap {
  const keys: Record<string, SongSectionKey> = {};
  for (const song of songs) keys[song.id] = songSectionKey(song);
  return keys;
}

export type SongSection<S extends ListedSong> = { key: SongSectionKey; songs: S[] };

/**
 * Split the visible list (already in display order) into its groups, in SONG_SECTION_ORDER, leaving
 * out the empty ones.  A song named in `held` stays in the group it was sorted into, whatever its
 * status is now; one that is not named (it arrived after the order was held) goes into the group its
 * current state gives, after the songs already there.  Within a group the list order is kept.
 */
export function sectionSongs<S extends ListedSong>(
  songs: readonly S[],
  held?: SongSectionMap | null,
): SongSection<S>[] {
  const groups = new Map<SongSectionKey, S[]>();
  for (const song of songs) {
    const key = held && hasOwn(held, song.id) ? held[song.id] : songSectionKey(song);
    const group = groups.get(key);
    if (group) group.push(song);
    else groups.set(key, [song]);
  }
  return SONG_SECTION_ORDER.flatMap((key) => {
    const group = groups.get(key);
    return group ? [{ key, songs: group }] : [];
  });
}

/** Filter then sort: the cards to show.  Pass `frozenOrder` to keep cards where they were. */
export function visibleSongs<S extends ListedSong>(
  songs: readonly S[],
  filter: LibraryFilter,
  assignments: FolderAssignments,
  options: { folders?: KnownFolders; frozenOrder?: readonly string[] | null } = {},
): S[] {
  return sortSongs(filterSongs(songs, filter, assignments, options.folders), options.frozenOrder);
}

/**
 * The cards to show when the list is held still (BUG-4): `shownIds` (normally the ids of the
 * last full visibleSongs) stay, in that order, as long as the song exists, even when it no
 * longer matches the filter, so changing a card's practice status or folder neither moves nor
 * removes any card.  Songs that match the filter but are not in `shownIds` (new imports) come
 * after them in the full-sort order.  With `shownIds` null this is plain visibleSongs.
 */
export function heldVisibleSongs<S extends ListedSong>(
  songs: readonly S[],
  filter: LibraryFilter,
  assignments: FolderAssignments,
  options: { folders?: KnownFolders; shownIds?: readonly string[] | null } = {},
): S[] {
  const { folders, shownIds } = options;
  if (!shownIds) return visibleSongs(songs, filter, assignments, { folders });
  const shown = new Set(shownIds);
  const matching = new Set(filterSongs(songs, filter, assignments, folders).map((song) => song.id));
  return sortSongs(songs.filter((song) => shown.has(song.id) || matching.has(song.id)), shownIds);
}

/**
 * The folder selection after the folder list changed: "all" and "unfiled" stay, a folder that
 * no longer exists (deleted here or on another device) falls back to "all".
 */
export function validFolderSelection(selection: FolderSelection, folders: KnownFolders): FolderSelection {
  if (selection === ALL_FOLDERS || selection === UNFILED_FOLDER) return selection;
  return folders.some((folder) => folder.id === selection) ? selection : ALL_FOLDERS;
}

/** How the library draws its songs: cards with the opening of each score, or the compact rows. */
export type LibraryView = "cards" | "list";

/** localStorage key for the view this device last chose. */
export const VIEW_STORAGE_KEY = "library-view";

/** The view remembered on this device; cards when nothing (or nothing known) is stored. */
export function readRememberedView(storage: FolderStorageRead | null | undefined): LibraryView {
  try {
    return storage?.getItem(VIEW_STORAGE_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
}

export function writeRememberedView(storage: FolderStorageWrite | null | undefined, view: LibraryView): void {
  try {
    storage?.setItem(VIEW_STORAGE_KEY, view);
  } catch { /* the choice still applies for this visit */ }
}

/**
 * Every song's place in the order the songs were added, oldest first. A card's colours follow it, so they stay the
 * song's own whatever the list shows and in whatever order; only deleting an older song moves the later ones up.
 */
export function addedPlaces(songs: readonly Pick<ListedSong & { createdAt: string }, "id" | "createdAt">[]): ReadonlyMap<string, number> {
  const oldestFirst = [...songs].sort((a, b) => (a.createdAt === b.createdAt
    ? (a.id < b.id ? -1 : 1)
    : (a.createdAt < b.createdAt ? -1 : 1)));
  return new Map(oldestFirst.map((song, place) => [song.id, place]));
}

/** localStorage key for the folder this device was last looking at. */
export const FOLDER_STORAGE_KEY = "library-folder";

type FolderStorageRead = Pick<Storage, "getItem">;
type FolderStorageWrite = Pick<Storage, "setItem">;

/**
 * The folder remembered on this device: "all", "unfiled", or a folder id that is still in
 * `folders`.  Anything else (nothing stored, a deleted folder, storage that throws or is
 * missing) is "all".
 */
export function readRememberedFolder(storage: FolderStorageRead | null | undefined, folders: KnownFolders): FolderSelection {
  try {
    const stored = storage?.getItem(FOLDER_STORAGE_KEY);
    if (stored === UNFILED_FOLDER) return UNFILED_FOLDER;
    if (typeof stored === "string" && folders.some((folder) => folder.id === stored)) return stored;
  } catch { /* storage blocked: fall through to "all" */ }
  return ALL_FOLDERS;
}

export function writeRememberedFolder(storage: FolderStorageWrite | null | undefined, value: FolderSelection): void {
  try {
    storage?.setItem(FOLDER_STORAGE_KEY, value);
  } catch { /* the choice still applies for this visit */ }
}

/**
 * The folder id a new import goes into: the folder being viewed, or null (no folder) when
 * viewing "all" or "unfiled".  With `folders`, a folder that no longer exists gives null.
 */
export function defaultImportFolderId(selection: FolderSelection, folders?: KnownFolders): string | null {
  if (selection === ALL_FOLDERS || selection === UNFILED_FOLDER) return null;
  if (folders && !folders.some((folder) => folder.id === selection)) return null;
  return selection;
}
