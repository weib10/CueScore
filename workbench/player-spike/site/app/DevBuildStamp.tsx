/** Which build the server is running: its release version and the source commit it was built from. */
export type DevBuild = { version: string; commit: string | null };

/** The build named by a GET /api/health body; a failed or unreadable answer still says that it is unknown. */
export function devBuildFromHealth(data: unknown): DevBuild {
  const record = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return { version: text(record.appVersion) ?? "版本不明", commit: text(record.appCommit) };
}

/**
 * Developer mode only: the running build in a corner of the screen, small and dim. It is not a control and
 * takes no taps (pointer-events: none), so whatever lies underneath still works. Holds no state.
 */
export function DevBuildStamp({ build }: { build: DevBuild | null }) {
  if (!build) return null;
  return (
    <p className="dev-build-stamp" data-dev-view="build">
      <b>{build.commit ?? "commit 不明"}</b> <span>{build.version}</span>
    </p>
  );
}
