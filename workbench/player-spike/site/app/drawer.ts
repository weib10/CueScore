/** The tabs of the iPad and phone control drawer, in the order they are shown. */
export type DrawerTab = "mix" | "youtube" | "status" | "metronome";

export const DRAWER_TABS: ReadonlyArray<{ value: DrawerTab; label: string }> = [
  { value: "mix", label: "混音" },
  { value: "youtube", label: "YouTube" },
  { value: "status", label: "練習與譜面" },
  { value: "metronome", label: "獨立節拍器" },
];

/** The ids that tie each tab to its panel. */
export const drawerTabId = (idPrefix: string, tab: DrawerTab) => `${idPrefix}-drawer-tab-${tab}`;
export const drawerPanelId = (idPrefix: string, tab: DrawerTab) => `${idPrefix}-drawer-panel-${tab}`;
