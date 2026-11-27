# Publishing safely

## Do not change the existing repository's visibility

Ignored files are not removed from old Git commits. A private development repository can therefore remain unsafe even when its current working tree looks clean. In particular, this project's earlier history contained real score-derived MusicXML.

Create a new, history-free repository instead:

```bash
python3 workbench/player-spike/export-public-source.py /path/to/cuescore-public
cd /path/to/cuescore-public
git init --initial-branch=main
git add --all
git commit -m "Initial public release"
```

The exporter reads the current working tree through an explicit source allowlist, rejects symlinks and personal machine paths, and does not copy `.git`. Review the resulting tree before adding a remote.

## Pre-publication checklist

1. Run the complete frontend and backend checks documented in `README.md`.
2. Build `release-dist/` and run `verify_public_release.py` again.
3. Export a fresh source tree and run `verify_public_source.py` against it.
4. Inspect `git status --short` in the new repository. There should be no runtime library, score material, build output, credentials, or personal paths.
5. Confirm the new repository has one new root commit and no remote inherited from the private repository.
6. Only then create an empty public remote and push the new repository.

Do not copy refs, tags, bundles, `.git/objects`, or patches from the private history. If distributing a compiled portable build, publish the exact corresponding source revision and retain `LICENSE` plus `THIRD_PARTY_NOTICES.md` beside it.
