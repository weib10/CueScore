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
  /** These three, and the instrument switch, also close the ⋯ menu. */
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

/**
 * The library's top bar: name, the instrument switch, pairing code, help, YouTube list, import and
 * theme. The phone layout folds the instrument switch, the pairing code, help, the YouTube list and
 * the theme into the ⋯ menu, and names the instrument after the app's name instead; the CSS shows
 * one or the other. Holds no state.
 */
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
}: LibraryHeaderProps) {
  return (
    <header className="library-header">
      <BrandTitle heading="我的曲庫" detail={INSTRUMENTS[instrument].label} />
      {instrumentSwitch({ instrument, onInstrumentChange, busy }, "is-in-header")}
      <div className="library-actions">
        {pairingCode && <div className="pairing-code"><span>iPad 配對碼</span><strong>{pairingCode}</strong></div>}
        <button className="help-button" onClick={onShowHelp}>？ 使用說明</button>
        {canWrite && <button className="quiet-button" disabled={busy} onClick={onOpenYouTube}>YouTube 清單</button>}
        {canWrite && <button className="primary-button" disabled={busy} onClick={onOpenImport}>＋ 新增樂譜</button>}
        <ThemeSwitch />
        {/* The phone layout folds the instrument switch, the pairing code, help, the YouTube list and the theme into this disclosure; CSS shows one or the other. */}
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
              {instrumentSwitch({ instrument, onInstrumentChange, busy }, "is-in-menu")}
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
