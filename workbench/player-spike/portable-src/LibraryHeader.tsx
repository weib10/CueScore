import type { RefObject } from "react";
import { ThemeSwitch } from "../site/app/ThemeSwitch";

type LibraryHeaderProps = {
  pairingCode: string | null;
  canWrite: boolean;
  /** A blocking task is running: the buttons that start another one are disabled. */
  busy: boolean;
  moreMenuOpen: boolean;
  moreMenuRef: RefObject<HTMLDivElement | null>;
  moreMenuButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleMoreMenu: () => void;
  /** These three also close the ⋯ menu. */
  onShowHelp: () => void;
  onOpenYouTube: () => void;
  onOpenImport: () => void;
};

/**
 * The library's top bar: name, pairing code, help, YouTube list, import and theme. The phone
 * layout folds the pairing code, help, the YouTube list and the theme into the ⋯ menu; the CSS
 * shows one or the other. Holds no state.
 */
export function LibraryHeader({
  pairingCode,
  canWrite,
  busy,
  moreMenuOpen,
  moreMenuRef,
  moreMenuButtonRef,
  onToggleMoreMenu,
  onShowHelp,
  onOpenYouTube,
  onOpenImport,
}: LibraryHeaderProps) {
  return (
    <header className="library-header">
      <div className="brand-mark" aria-hidden="true">♬</div>
      <div className="title-block"><p>單簧管練習室</p><h1>我的曲庫</h1></div>
      <div className="library-actions">
        {pairingCode && <div className="pairing-code"><span>iPad 配對碼</span><strong>{pairingCode}</strong></div>}
        <button className="help-button" onClick={onShowHelp}>？ 使用說明</button>
        {canWrite && <button className="quiet-button" disabled={busy} onClick={onOpenYouTube}>YouTube 清單</button>}
        {canWrite && <button className="primary-button" disabled={busy} onClick={onOpenImport}>＋ 新增樂譜</button>}
        <ThemeSwitch />
        {/* The phone layout folds the pairing code, help, the YouTube list and the theme into this disclosure; CSS shows one or the other. */}
        <div className="more-menu" ref={moreMenuRef}>
          <button
            type="button"
            className="quiet-button more-menu-button"
            ref={moreMenuButtonRef}
            aria-label="更多"
            aria-expanded={moreMenuOpen}
            aria-controls="cuescore-more-menu"
            onClick={onToggleMoreMenu}
          >⋯</button>
          {moreMenuOpen && (
            <div className="more-menu-panel" id="cuescore-more-menu" role="group" aria-label="更多選項">
              {pairingCode && <div className="pairing-code is-in-menu"><span>iPad 配對碼</span><strong>{pairingCode}</strong></div>}
              <button type="button" onClick={onShowHelp}>？ 使用說明</button>
              {canWrite && <button type="button" disabled={busy} onClick={onOpenYouTube}>YouTube 清單</button>}
              <ThemeSwitch />
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
