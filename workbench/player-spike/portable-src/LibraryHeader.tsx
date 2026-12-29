import type { RefObject } from "react";
import { ThemeSwitch } from "../site/app/ThemeSwitch";
import { BrandTitle } from "../site/app/appBrand";
import { INSTRUMENT_IDS, INSTRUMENTS, type InstrumentId } from "../site/app/instruments";

type LibraryHeaderProps = {
  /** The instrument whose library is showing, and the switch to another one. */
  instrument: InstrumentId;
  onInstrumentChange: (instrument: InstrumentId) => void;
  pairingCode: string | null;
  canWrite: boolean;
  /** A blocking task is running: the buttons that start another one are disabled. */
  busy: boolean;
  moreMenuOpen: boolean;
  moreMenuRef: RefObject<HTMLDivElement | null>;
  moreMenuButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleMoreMenu: () => void;
  onManageFolders?: () => void;
  onShowHelp: () => void;
  onOpenYouTube: () => void;
  onOpenImport: () => void;
};

/**
 * Each instrument has its own songs and folders; the switch shows one library at a time.
 * A plain function, called where the switch goes (the header, and the ⋯ menu on the phone).
 */
function instrumentSwitch({ instrument, onInstrumentChange, busy }: Pick<LibraryHeaderProps, "instrument" | "onInstrumentChange" | "busy">, className: string) {
  return (
    <div className={`segmented instrument-switch ${className}`} role="group" aria-label="聲部">
      {INSTRUMENT_IDS.map((id) => (
        <button
          type="button"
          key={id}
          className={id === instrument ? "active" : ""}
          aria-pressed={id === instrument}
          disabled={busy}
          onClick={() => onInstrumentChange(id)}
        >{INSTRUMENTS[id].label}</button>
      ))}
    </div>
  );
}

/** Shared menu on all layouts. The instrument switch moves inside it only on phones. */
export function LibraryHeader({
  instrument,
  onInstrumentChange,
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
  onManageFolders,
}: LibraryHeaderProps) {
  return (
    <header className="library-header">
      <BrandTitle heading="我的曲庫" detail={INSTRUMENTS[instrument].label} />
      {instrumentSwitch({ instrument, onInstrumentChange, busy }, "is-in-header")}
      <div className="library-actions">
        {canWrite && <button className="primary-button" disabled={busy} onClick={onOpenImport}>＋ 新增樂譜</button>}
        <div className="more-menu" ref={moreMenuRef}>
          <button
            type="button"
            className="quiet-button more-menu-button"
            ref={moreMenuButtonRef}
            aria-label="更多"
            aria-expanded={moreMenuOpen}
            aria-controls="cuescore-more-menu"
            onClick={onToggleMoreMenu}
          ><span>更多 </span>⋯</button>
          {moreMenuOpen && (
            <div className="more-menu-panel" id="cuescore-more-menu" role="group" aria-label="更多選項">
              {instrumentSwitch({ instrument, onInstrumentChange, busy }, "is-in-menu")}
              {pairingCode && <div className="pairing-code is-in-menu"><span>iPad 配對碼</span><strong>{pairingCode}</strong></div>}
              {canWrite && onManageFolders && <button type="button" disabled={busy} onClick={onManageFolders}>管理資料夾</button>}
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
