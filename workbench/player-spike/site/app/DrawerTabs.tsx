import type { KeyboardEvent } from "react";
import { DRAWER_TABS, drawerPanelId, drawerTabId, type DrawerTab } from "./drawer";

type DrawerTabsProps = {
  idPrefix: string;
  activeTab: DrawerTab;
  onSelectTab: (tab: DrawerTab) => void;
  onClose: () => void;
};

/**
 * The head of the iPad and phone control drawer: a grab handle (bottom sheets), the four
 * tabs and a close button (the side drawer). The desktop layout hides it. Holds no state.
 */
export function DrawerTabs({ idPrefix, activeTab, onSelectTab, onClose }: DrawerTabsProps) {
  // Arrow keys move between tabs, as the ARIA tabs pattern expects.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = DRAWER_TABS.findIndex((tab) => tab.value === activeTab);
    const next = DRAWER_TABS[(index + step + DRAWER_TABS.length) % DRAWER_TABS.length].value;
    onSelectTab(next);
    (event.currentTarget.ownerDocument.getElementById(drawerTabId(idPrefix, next)) as HTMLElement | null)?.focus();
  };
  return (
    <div className="drawer-head">
      <button type="button" className="drawer-grab" aria-label="關閉控制抽屜" onClick={onClose}><i aria-hidden="true" /></button>
      <div className="drawer-tabs-row">
        <div className="drawer-tabs" role="tablist" aria-label="控制分頁" tabIndex={-1} onKeyDown={onKeyDown}>
          {DRAWER_TABS.map((tab) => (
            <button
              type="button"
              role="tab"
              key={tab.value}
              id={drawerTabId(idPrefix, tab.value)}
              aria-selected={activeTab === tab.value}
              aria-controls={drawerPanelId(idPrefix, tab.value)}
              tabIndex={activeTab === tab.value ? 0 : -1}
              onClick={() => onSelectTab(tab.value)}
            >{tab.label}</button>
          ))}
        </div>
        <button type="button" className="drawer-close" aria-label="關閉控制抽屜" onClick={onClose}>✕</button>
      </div>
    </div>
  );
}
