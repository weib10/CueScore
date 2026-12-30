"use client";

import { useEffect, useId, useRef } from "react";

/** The key table, in the order the help shows it. Keep it in step with shortcutForKey (playerShortcuts.ts). */
const shortcutRows: ReadonlyArray<{ keys: readonly string[]; action: string }> = [
  { keys: ["空白鍵"], action: "播放／暫停" },
  { keys: ["←", "→"], action: "上一小節／下一小節" },
  { keys: ["PageUp", "PageDown"], action: "上一頁／下一頁" },
  { keys: ["↑", "↓"], action: "上一頁／下一頁（整頁模式）" },
  { keys: ["Home"], action: "回開頭" },
  { keys: ["A"], action: "設起點" },
  { keys: ["B"], action: "設終點" },
  { keys: ["C"], action: "清除循環" },
  { keys: ["-", "="], action: "BPM 減一／加一" },
  { keys: ["0"], action: "回原速" },
  { keys: ["M"], action: "跟譜打拍" },
  { keys: ["\\"], action: "收合右側欄" },
  { keys: ["?"], action: "快捷鍵說明" },
];

/**
 * The desktop's keyboard shortcut table, a modal dialog. It takes the focus on opening (the
 * close button) and gives it back to what had it, the top bar's 快捷鍵 button or the page.
 */
export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    /* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- native <dialog> backdrop click; Escape is handled by onCancel */
    <dialog
      className="shortcut-help"
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <header className="shortcut-help-head">
        <h2 id={headingId}>快捷鍵</h2>
        <button type="button" className="quiet-button" onClick={onClose}>關閉 <kbd className="kbd">Esc</kbd></button>
      </header>
      <dl className="shortcut-keys">
        {shortcutRows.map((row) => (
          <div className="shortcut-row" key={row.action}>
            <dt>{row.keys.map((key) => <kbd className="kbd" key={key}>{key}</kbd>)}</dt>
            <dd>{row.action}</dd>
          </div>
        ))}
      </dl>
      <p className="shortcut-note">在輸入框打字時不作用（例如 YouTube 搜尋）。</p>
    </dialog>
  );
}
