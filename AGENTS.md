# CueScore — Windows source

The Git repository is the authoritative source. Since 2026-11-23, development, tests and release builds run on a separate Windows development machine; the service PC only runs deployed releases and is not edited directly. Do not require a Mac, AppleScript, Swift/PDFKit or zsh to build, test, deploy or run the application. Historical audit directories outside this tree are references only.

## Data boundaries

- Never copy runtime library, cache, YouTube settings or pairing credentials into source or releases.
- Original PDFs are read-only. No private scores enter Git or uploads.
- Never inspect, print, copy or edit access-control.json or other credentials.
- A part whose PDF is drawn is read from the PDF (vector_read, a process of its own); only scans, full scores and PDFs it does not understand are recognized by homr. A failing reader must never cost an import.
- Automatic recognition produces draft scores; the player allows switching between the real PDF/scan and the recognized MusicXML notation.
- Only public synthetic fixtures belong in tests and source archives.
- Trusted private networks only; no public hosting or Tailscale Funnel.

## Source ownership

- Canonical backend: workbench/player-spike/backend/server.py.
- PDF reader: workbench/player-spike/backend/vector_read and read_vector_part.py. The service's own Python lacks its packages, so server.py never imports it.
- Platform integration: windows/run-windows.py.
- Frontend: workbench/player-spike/portable-src and site/app.
- windows/server.py is a generated release copy; refresh it while packaging.
- Windows is primary. Remove obsolete platform commands instead of emulating macOS.
- Preserve ASCII recognition staging and explicit UTF-8 subprocess decoding.
- Serialize PDFium operations including cleanup and complete state mutations.
- Keep cancellation and queue behavior covered by regression tests.

## Verification and release

Use Python 3.12, Node 22.13+ and pnpm 10.17.1 with locked dependencies.
Browser end-to-end tests run only through test-e2e.ps1, never from test-windows.ps1 or CI. Install their browsers with `pnpm exec playwright install --no-remove chromium webkit`: unlike the official default, --no-remove keeps the installer from garbage-collecting browser versions that other projects on the development machine share. Playwright's Windows WebKit has no Web Audio and is not iPad Safari, so playback, touch and Safari-only behavior still need a real device.
Follow README.md and build-windows.py. Frontend changes require all frontend tests, TypeScript and ESLint. Backend tests use temporary synthetic installations, never the live library.

Build into a new empty output directory using explicit asset allowlists. The release and public-source file lists are hand-written once in release-files.json; never derive them from directory contents. Verify source consistency and isolated HTTP behavior. DEPLOYMENT.json records exact runtime and asset hashes. Deploy only application files; preserve private data, back up application files, defer during recognition, verify health and roll back failed startup.
