> Current Windows workflow: see the repository README. This report records the earlier review; local Windows source is now authoritative.

# Windows service concurrency and confirmation review

This patch is based on the published windows-fix1 snapshot, not on the newer
unreleased development backend. Shared changes remain platform-neutral.

Independent synthetic reproductions confirmed overlapping PDFium operations,
lost manifest and YouTube updates, stale confirmations after XML replacement,
and misleading success messages when shutdown fails. Authorized remote shutdown
is an existing feature, not an authorization bypass. Unbounded recognition is
a resource-management concern; it is now limited to one job at a time.

- Windows PDFium operations share a process-wide lock, including resource cleanup.
- Manifest and YouTube mutations lock the entire read/modify/write transaction.
  Playlist title fetches run outside the mutation lock and merge into current
  state; an intervening playlist replacement rejects the stale synchronization.
- Only the explicit human confirmation action records a hash of playable XML
  and the selected clarinet part. Changed, missing or unversioned content is
  presented for review. Reads do not rewrite historical confirmation records.
- Recognition waits for one available slot and queued cancellation works without
  waiting for the active song. Registry insertion and thread start are atomic.
- Shutdown keeps the existing permissions, names its service-wide effect and
  checks the response. Network errors never claim that shutdown succeeded.
- Frontend test helpers invoke esbuild through Node on both Windows and POSIX.

Run Windows tests from an installation or the windows source directory:

    python -B test_review_regressions.py
    python -B test_source_archive.py

The regression suite copies application code into a temporary installation.
It uses synthetic manifests, XML and PDFs and never reads the live library.
The frontend regression tests include HTTP and network shutdown failures.

Deployment must preserve PDFs, library state, YouTube settings, cache and pairing
credentials. Historical confirmations cannot be bound to today's content by an
automatic migration: the user must listen and explicitly confirm again.
