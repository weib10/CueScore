import { PRACTICE_STATUS_OPTIONS, practiceStatusLabel, type PracticeStatus } from "./practiceStatus";
import { ThemeSwitch } from "./ThemeSwitch";

type PlayerTopBarProps = {
  title: string;
  onBack?: () => void;
  activePracticeStatus: PracticeStatus;
  savingPracticeStatus: boolean;
  /** Given only when this device may change the status; otherwise a read-only badge shows it. */
  onChangePracticeStatus?: (status: PracticeStatus) => void;
};

/** The player's top bar: back to the library, song title, practice status and theme. Holds no state. */
export function PlayerTopBar({
  title,
  onBack,
  activePracticeStatus,
  savingPracticeStatus,
  onChangePracticeStatus,
}: PlayerTopBarProps) {
  return (
    <header className="topbar">
      {onBack && <button className="back-button" type="button" onClick={onBack} aria-label="返回曲庫">‹ 曲庫</button>}
      <div className="brand-mark" aria-hidden="true">♬</div>
      <div className="title-block"><p>單簧管練習室</p><h1>{title}</h1></div>
      {onChangePracticeStatus ? (
        <div className="segmented practice-status-switch topbar-practice-switch" role="group" aria-label="練習狀態">
          {PRACTICE_STATUS_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              className={activePracticeStatus === option.value ? `active is-${option.value}` : ""}
              aria-pressed={activePracticeStatus === option.value}
              disabled={savingPracticeStatus}
              onClick={() => onChangePracticeStatus(option.value)}
            >{option.label}</button>
          ))}
        </div>
      ) : (
        <div className={`practice-badge is-${activePracticeStatus}`}><span />{practiceStatusLabel(activePracticeStatus)}</div>
      )}
      <ThemeSwitch />
    </header>
  );
}
