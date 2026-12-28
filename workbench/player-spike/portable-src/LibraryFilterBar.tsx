import type { LibraryView } from "../site/app/libraryFilter";
import { PRACTICE_STATUS_OPTIONS, type PracticeFilter } from "../site/app/practiceStatus";

type LibraryFilterBarProps = {
  /** What the search box shows; LibraryApp applies it to the list except while an IME is composing. */
  searchText: string;
  /** `composing` is the input event's own isComposing flag. */
  onSearchInput: (value: string, composing: boolean) => void;
  onSearchCompositionStart: () => void;
  onSearchCompositionEnd: (value: string) => void;
  onClearSearch: () => void;
  practiceFilter: PracticeFilter;
  /** Songs in the current folder that match the search, split by practice status. */
  practiceCounts: Record<PracticeFilter, number>;
  onPracticeFilter: (filter: PracticeFilter) => void;
  view: LibraryView;
  onView: (view: LibraryView) => void;
  /**
   * Given only while there is no folder row (no folders yet) and the device may write: 管理資料夾 then
   * sits at the right end of this row, so folders can still be made.
   */
  onManageFolders?: () => void;
  /** A blocking task is running: 管理資料夾 is disabled. */
  busy?: boolean;
};

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The title search, the list/cards switch and the practice-status pills, each pill with its count, and (with no folder row)
 * the quiet 管理資料夾 button. Holds no state.
 */
export function LibraryFilterBar({
  searchText,
  onSearchInput,
  onSearchCompositionStart,
  onSearchCompositionEnd,
  onClearSearch,
  practiceFilter,
  practiceCounts,
  onPracticeFilter,
  view,
  onView,
  onManageFolders,
  busy = false,
}: LibraryFilterBarProps) {
  return (
    <div className={`filter-row${onManageFolders ? " has-manage" : ""}`}>
      <div className="search-box" role="search">
        <SearchIcon />
        <input
          type="search"
          value={searchText}
          placeholder="搜尋曲名"
          aria-label="搜尋曲名"
          autoComplete="off"
          enterKeyHint="search"
          onChange={(event) => onSearchInput(event.currentTarget.value, (event.nativeEvent as InputEvent).isComposing === true)}
          onCompositionStart={onSearchCompositionStart}
          onCompositionEnd={(event) => onSearchCompositionEnd(event.currentTarget.value)}
          // The list already follows every keystroke; Enter only puts the on-screen keyboard away.
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
        />
        {searchText && <button type="button" className="search-clear" aria-label="清除搜尋" onClick={onClearSearch}>✕</button>}
      </div>
      <div className="segmented view-switch" role="group" aria-label="顯示方式">
        {([{ value: "list", label: "清單" }, { value: "cards", label: "卡片" }] as const).map((option) => (
          <button
            type="button"
            key={option.value}
            className={view === option.value ? "active" : ""}
            aria-pressed={view === option.value}
            onClick={() => onView(option.value)}
          >{option.label}</button>
        ))}
      </div>
      <div className="filter-row-end">
        <div className="practice-filter-wrap">
          <div className="practice-filter-bar" role="group" aria-label="依練習狀態篩選曲目">
            {([
              { value: "all" as const, label: "全部" },
              ...PRACTICE_STATUS_OPTIONS,
            ]).map((option) => (
              <button
                type="button"
                key={option.value}
                className={`practice-filter-pill${practiceFilter === option.value ? " active" : ""}`}
                aria-pressed={practiceFilter === option.value}
                onClick={() => onPracticeFilter(option.value)}
              >
                <span>{option.label}</span>
                <b>{practiceCounts[option.value]}</b>
              </button>
            ))}
          </div>
        </div>
        {onManageFolders && <button type="button" className="manage-folders-quiet" disabled={busy} onClick={onManageFolders}>管理資料夾</button>}
      </div>
    </div>
  );
}
