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
  | "page-turn";

export const knownIssues: Record<string, Partial<Record<KnownIssueCheck, string>>> = {};
