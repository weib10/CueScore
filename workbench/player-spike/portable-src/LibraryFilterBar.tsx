import { PRACTICE_STATUS_OPTIONS, type PracticeFilter } from "../site/app/practiceStatus";

type LibraryFilterBarProps = {
  practiceFilter: PracticeFilter;
  practiceCounts: Record<PracticeFilter, number>;
  onPracticeFilter: (filter: PracticeFilter) => void;
};

/** The practice-status pills above the cards, each with its count. Holds no state. */
export function LibraryFilterBar({ practiceFilter, practiceCounts, onPracticeFilter }: LibraryFilterBarProps) {
  return (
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
  );
}
