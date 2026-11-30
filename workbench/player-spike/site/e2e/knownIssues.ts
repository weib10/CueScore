/**
 * Product problems the browser tests have found but not yet fixed, keyed by
 * Playwright project name ("<browser>-<viewport>"). A listed check runs as an
 * expected failure (test.fail): it stays green while the problem exists and
 * turns red once it is fixed, so remove the entry then.
 */
export type KnownIssueCheck =
  | "library-no-horizontal-overflow"
  | "player-no-horizontal-overflow"
  | "play-pause"
  | "page-turn"
  | "card-practice-status"
  | "player-practice-status"
  | "delete-song"
  | "switch-songs"
  | "import-dialog"
  | "library-data-layout"
  | "player-data-layout"
  | "library-touch-targets"
  | "player-touch-targets"
  | "player-key-controls-unobstructed"
  | "rotation-keeps-player";

const phoneHidesPlayerPracticeStatus =
  "phone width (<=700px): styles/responsive.css sets display:none on .topbar-practice-switch, so the player has no practice-status buttons at all";

// Touch targets under 44x44 CSS px, as measured by layout-acceptance.spec.ts (Phase 2A, the same in
// Chromium and WebKit). Phase 2C sizes the touch layouts and removes these entries.
const tabletLibraryTouchTargets =
  "iPad widths: the library's controls are 40px tall (.help-button, the header .quiet-button pair, .practice-filter-pill, " +
  "the .card-practice-switch buttons on every card) and the footer's licence and source links are 17px tall";
const phoneLibraryTouchTargets =
  "phone width: .help-button, .practice-filter-pill and the .card-practice-switch buttons on every card are 40px tall";
const tabletPlayerTouchTargets =
  "iPad widths: .back-button, the .segmented buttons (practice status, score source, page/continuous), the page-turn " +
  ".quiet-button, the .bpm-controls -1/+1, .toggle-row and .youtube-section-toggle are 40px tall; " +
  ".mute-button and .reset-bpm-button are 32px tall";
const phonePlayerTouchTargets =
  "phone width: the score toolbar shrinks to 34px (.segmented: score source, page/continuous) and 36px (metronome " +
  ".quiet-button); .back-button, .theme-switch, the page-turn .quiet-button, the .bpm-controls -1/+1, .toggle-row " +
  "and .youtube-section-toggle are 40px tall; .mute-button and .reset-bpm-button are 32px tall";

export const knownIssues: Record<string, Partial<Record<KnownIssueCheck, string>>> = {
  "chromium-ipad-landscape": {
    "library-touch-targets": tabletLibraryTouchTargets,
    "player-touch-targets": tabletPlayerTouchTargets,
  },
  "chromium-ipad-portrait": {
    "library-touch-targets": tabletLibraryTouchTargets,
    "player-touch-targets": tabletPlayerTouchTargets,
  },
  "chromium-phone": {
    "player-practice-status": phoneHidesPlayerPracticeStatus,
    "library-touch-targets": phoneLibraryTouchTargets,
    "player-touch-targets": phonePlayerTouchTargets,
  },
  "webkit-ipad-landscape": {
    "library-touch-targets": tabletLibraryTouchTargets,
    "player-touch-targets": tabletPlayerTouchTargets,
  },
  "webkit-ipad-portrait": {
    "library-touch-targets": tabletLibraryTouchTargets,
    "player-touch-targets": tabletPlayerTouchTargets,
  },
  "webkit-phone": {
    "player-practice-status": phoneHidesPlayerPracticeStatus,
    "library-touch-targets": phoneLibraryTouchTargets,
    "player-touch-targets": phonePlayerTouchTargets,
  },
};
