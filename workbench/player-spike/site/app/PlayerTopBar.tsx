import type { ReactNode } from "react";
import { PRACTICE_STATUS_OPTIONS, practiceStatusLabel, type PracticeStatus } from "./practiceStatus";
import { ThemeSwitch } from "./ThemeSwitch";
import { BrandTitle } from "./appBrand";

type PlayerTopBarProps = {
  title: string;
  onBack?: () => void;
  activePracticeStatus: PracticeStatus;
  savingPracticeStatus: boolean;
  /** Given only when this device may change the status; otherwise a read-only badge shows it. */
  onChangePracticeStatus?: (status: PracticeStatus) => void;
  /** Given only in the desktop layout: opens the keyboard shortcut help. */
  onShowShortcuts?: () => void;
  /** The iPad and phone bar controls (PlayerBarControls); the desktop layout hides them. */
  children?: ReactNode;
};

/**
 * The player's top bar: back to the library, song title, practice status and theme. On the iPad
 * and phone it is the always-visible play bar instead (children). Holds no state.
 */
export function PlayerTopBar({
  title,
  onBack,
  activePracticeStatus,
  savingPracticeStatus,
  onChangePracticeStatus,
  onShowShortcuts,
  children,
}: PlayerTopBarProps) {
  return (
    <header className="topbar">
      {onBack && <button className="back-button" type="button" onClick={onBack} aria-label="返回曲庫">‹ 曲庫</button>}
      <BrandTitle heading={title} />
      {children}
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
      {onShowShortcuts && (
        <button type="button" className="quiet-button shortcut-button" aria-label="快捷鍵說明" aria-haspopup="dialog" onClick={onShowShortcuts}>快捷鍵 <kbd className="kbd" aria-hidden="true">?</kbd></button>
      )}
      <ThemeSwitch />
    </header>
  );
}
