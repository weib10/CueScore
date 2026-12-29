import type { LibraryFolder } from "../site/app/apiClient";
import { withPart } from "../site/app/instruments";
import { BUSY_SONG_STATUSES, type LibraryView } from "../site/app/libraryFilter";
import { normalizePracticeStatus, practiceStatusLabel, type PracticeStatus } from "../site/app/practiceStatus";
import { LibrarySongScene, sceneColours } from "./LibrarySongScene";
import type { SongManifest } from "./songParser";

/**
 * The chip a row carries, or null for none: what the row is doing (opening, failed, processing)
 * always shows; the practice status shows only when it is not the one the row's position in the
 * list already tells (`impliedStatus`: its group's status, or the selected pill's).
 */
function rowStatusChip(
  song: SongManifest,
  opening: boolean,
  impliedStatus: PracticeStatus | null,
): { tone: string; label: string } | null {
  if (opening) return { tone: "busy", label: "開啟中…" };
  if (song.status === "error" || song.status === "cancelled") return { tone: "error", label: "需要處理" };
  if (BUSY_SONG_STATUSES.has(song.status)) return { tone: "busy", label: "處理中" };
  const practiceStatus = normalizePracticeStatus(song.practiceStatus);
  if (practiceStatus === impliedStatus) return null;
  return { tone: practiceStatus, label: practiceStatusLabel(practiceStatus) };
}

/** The id of a row's ⋯ button: the library puts the focus back on it when the song's sheet closes. */
export const songMenuButtonId = (songId: string) => `cuescore-song-menu-${songId}`;

/** "Suite - II. Song" and "Suite (2nd Part)" in two: on a card the piece is large and its movement or part small. */
function splitTitle(title: string): [piece: string, rest: string | null] {
  const [, piece, movement, part] = /^(.+?)(?: - (.+)| (\(.+\)))$/.exec(title) ?? [];
  if (piece) return [piece, movement ?? part];
  // Only split an unambiguous trailing part. Keep the full title for search and the accessible name.
  const match = /^(.+?)[-_]((?:B[b♭][-_])?Clarinet[-_]\d+|Cello)$/i.exec(title);
  return match ? [match[1], match[2].replace(/[-_]/g, " ")] : [title, null];
}

type LibrarySongCardProps = {
  song: SongManifest;
  view: LibraryView;
  /** The song's place in the order its library's songs were added: it chooses the card's colours and hills. */
  place: number;
  canWrite: boolean;
  /** A blocking task is running somewhere: every button on the row is disabled. */
  locked: boolean;
  /** The busy message, given only when the running task is this row's. */
  busyMessage: string | null;
  opening: boolean;
  /**
   * The practice status the row's place in the list already tells: its group's under 全部, the selected
   * pill's otherwise; null where the place says none (the group of songs being processed). A row whose
   * status differs shows it as a chip.
   */
  impliedStatus: PracticeStatus | null;
  /** Every folder, in order; with none the row shows no folder name. */
  folders: readonly LibraryFolder[];
  /** The folder this song is in, or null for 未分類. */
  folderId: string | null;
  /** This song's ⋯ sheet is open. */
  menuOpen: boolean;
  onOpen: () => void;
  onOpenMenu: () => void;
};

/**
 * One song in the library: a card with the song's opening staves, or a compact row. Both have the same
 * parts, and library.css and library-cards.css lay them out. The title opens the song (the whole card or row is its tap
 * area); a chip appears only when the song is opening, processing or failed, or when its practice
 * status is not the one its place in the list tells; ⋯ opens the song's sheet (LibrarySongSheet)
 * with everything else. A line of text appears only while the song is processing, failed or waits
 * for a choice. Holds no state.
 */
export function LibrarySongCard({
  song,
  view,
  place,
  canWrite,
  locked,
  busyMessage,
  opening,
  impliedStatus,
  folders,
  folderId,
  menuOpen,
  onOpen,
  onOpenMenu,
}: LibrarySongCardProps) {
  const busy = BUSY_SONG_STATUSES.has(song.status);
  const failed = song.status === "error" || song.status === "cancelled";
  const practiceStatus = normalizePracticeStatus(song.practiceStatus);
  const chip = rowStatusChip(song, opening, impliedStatus);
  const folderName = folders.find((folder) => folder.id === folderId)?.name ?? "未分類";
  const pageCount = song.pageUrls?.length ?? 0;
  const asCard = view === "cards";
  const [piece, rest] = asCard ? splitTitle(song.title) : [song.title, null];
  const metaParts = [
    rest,
    folders.length > 0 ? folderName : null,
    pageCount > 0 ? `${pageCount} 頁` : null,
    song.totalMusicXml ? "有總譜" : null,
  ].filter((part): part is string => Boolean(part));
  const needsPart = canWrite && Boolean(song.totalMusicXml) && Boolean(song.detectedParts?.length) && !song.partId;
  // What the song is doing is told only when it is not simply ready.
  const note = busy || failed || !song.musicXml ? song.statusText : "";
  const hasMenu = canWrite || Boolean(song.totalPdf);
  return (
    <article
      className={`song-card ${asCard ? "song-tile" : "song-row"}${practiceStatus === "archived" ? " is-archived" : ""}${busy || failed || !song.musicXml ? " is-unready" : ""}`}
      style={asCard ? sceneColours(place) : undefined}
    >
      {asCard && <LibrarySongScene place={place} openingUrl={song.openingUrl ?? null} />}
      <div className="song-row-body">
        <h3 className="song-row-title">
          <button
            type="button"
            className={`song-row-open${opening ? " is-loading" : ""}`}
            disabled={!song.musicXml || busy || locked}
            aria-busy={opening}
            aria-label={rest ? song.title : undefined}
            onClick={onOpen}
          ><span>{piece}</span></button>
        </h3>
        {metaParts.length > 0 && <p className="song-row-meta">{metaParts.join(" · ")}</p>}
        {note && <p className={`song-row-note${failed ? " is-error" : ""}`}>{note}</p>}
        {song.error && <p className="song-row-note is-error song-error">{song.error}</p>}
        {needsPart && <p className="song-row-note is-warning">{withPart("請在「⋯」選單選出總譜裡的{part}聲部", song.instrument)}</p>}
        {busy && <div className="processing-line"><span /></div>}
      </div>
      {chip && <span className={`song-status ${chip.tone}`}>{chip.label}</span>}
      {hasMenu && (
        <button
          type="button"
          id={songMenuButtonId(song.id)}
          className="song-row-more"
          aria-label={`${song.title} 的操作`}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          disabled={locked}
          onClick={onOpenMenu}
        >⋯</button>
      )}
      {busyMessage && <p className="card-busy" role="status">{busyMessage}</p>}
    </article>
  );
}
