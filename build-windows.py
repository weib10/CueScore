"""Build a Windows release from this authoritative source into a new directory."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile

# build-windows.py rewrites these tracked files from other sources, so their state never reaches the release.
REWRITTEN_FILES = ('DEPLOYMENT.json', 'windows/build-info.json', 'windows/server.py')


def _git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True, timeout=60)


def source_commit(root):
    """Short sha of the commit `root` is checked out at, with '+dirty' for uncommitted changes.

    None when `root` is not the top of a Git working tree (an exported source archive, possibly
    unpacked inside some other checkout) or Git is not installed.
    """
    try:
        top = _git(root, 'rev-parse', '--show-toplevel')
        if top.returncode != 0 or not top.stdout.strip():
            return None
        if os.path.normcase(str(Path(top.stdout.strip()).resolve())) != os.path.normcase(str(Path(root).resolve())):
            return None
        head = _git(root, 'rev-parse', '--short', 'HEAD')
        sha = head.stdout.strip()
        if head.returncode != 0 or not sha:
            return None
        status = _git(root, 'status', '--porcelain', '--', '.', *(':(exclude)' + name for name in REWRITTEN_FILES))
    except (OSError, subprocess.SubprocessError):
        return None
    dirty = status.returncode != 0 or bool(status.stdout.strip())
    return sha + ('+dirty' if dirty else '')


def build_info(version, commit):
    """windows/build-info.json: the release version and, when known, the source commit it was built from."""
    return {'version': version, **({'commit': commit} if commit else {})}


def packages_are_current(site):
    """Whether node_modules holds what pnpm-lock.yaml asks for.

    Git brings a new lock file but not the packages, so a merge can leave older ones behind, and
    the bundle would then differ from the one that was tested. pnpm keeps the lock file it installed from.
    """
    try:
        installed = (site / 'node_modules/.pnpm/lock.yaml').read_text(encoding='utf-8')
    except FileNotFoundError:
        return False
    return installed == (site / 'pnpm-lock.yaml').read_text(encoding='utf-8')


def main():
    source = Path(__file__).resolve().parent
    player = source / 'workbench/player-spike'
    release_files = json.loads((source / 'release-files.json').read_text(encoding='utf-8'))['release']
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--assets', type=Path, default=player / 'site/public', help='Public assets directory; defaults to the licensed assets in this source tree')
    args = parser.parse_args()
    output = args.output.resolve()
    # Read before anything below rewrites tracked files.
    commit = source_commit(source)
    if output.exists() or output.is_relative_to(source):
        parser.error('Output must be a new directory outside the source tree')
    audio = args.assets.resolve() / 'audio'
    if not audio.is_dir() or not list(audio.rglob('*.m4a')):
        parser.error('Public audio assets are missing')
    if not packages_are_current(player / 'site'):
        parser.error('The installed packages are not the ones in pnpm-lock.yaml; run "pnpm install --frozen-lockfile" in workbench/player-spike/site')
    output.mkdir(parents=True)
    site = output / 'public-site'
    site.mkdir()
    node = shutil.which('node')
    if not node:
        parser.error('Node.js 22.13+ is required')
    subprocess.run([node, str(player / 'site/node_modules/esbuild/bin/esbuild'),
        str(player / 'portable-src/main.tsx'), '--bundle', '--format=esm', '--splitting',
        '--platform=browser', '--target=safari18', '--jsx=automatic',
        '--define:process.env.NODE_ENV="production"', '--loader:.musicxml=text',
        '--minify', '--entry-names=app', '--chunk-names=chunks/[name]-[hash]',
        '--outdir=' + str(site)], check=True, cwd=source)
    for name, relative in release_files['siteFiles'].items():
        target = site / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / relative, target)
    for name, spec in release_files.get('siteAssetDirectories', {}).items():
        asset_dir = source / spec['source']
        if not asset_dir.is_dir():
            raise RuntimeError('Missing public site asset directory: ' + spec['source'])
        allowed_suffixes = {s.lower() for s in spec.get('suffixes', ())}
        allowed_files = set(spec.get('files', ()))
        for path in sorted(asset_dir.iterdir()):
            if not path.is_file():
                continue
            if path.is_symlink() or (path.suffix.lower() not in allowed_suffixes and path.name not in allowed_files):
                raise RuntimeError(f'Unexpected public site asset in {name}: {path.name}')
            target = site / name / path.name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
    for name, parts in release_files['concatenatedSiteFiles'].items():
        # Joined byte for byte in the listed order (for app.css, the cascade order).
        (site / name).write_bytes(b''.join((source / relative).read_bytes() for relative in parts))
    for path in audio.rglob('*'):
        if not path.is_file():
            continue
        if path.is_symlink() or path.suffix.lower() not in {'.m4a', '.md'}:
            raise RuntimeError('Unexpected public audio asset: ' + path.name)
        target = site / 'audio' / path.relative_to(audio)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    shutil.copyfile(player / 'backend/server.py', source / 'windows/server.py')
    version = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-windows-native1'
    (source / 'windows/build-info.json').write_text(json.dumps(build_info(version, commit)) + '\n', encoding='utf-8')
    runtime = {}
    for name in release_files['runtimeFiles']:
        path = source / 'windows' / name
        shutil.copyfile(path, output / name)
        runtime[name] = {'source': 'windows/' + name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
    for name, relative in release_files['rootFiles'].items():
        shutil.copyfile(source / relative, output / name)
    packages = {}
    for name, relative in release_files['packageFiles'].items():
        (output / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / relative, output / name)
        packages[name] = {'source': relative, 'sha256': hashlib.sha256((source / relative).read_bytes()).hexdigest()}
    assets = {p.relative_to(output).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
              for p in site.rglob('*') if p.is_file()}
    manifest = {'version': version, 'platform': 'windows', 'runtimeFiles': runtime, 'packageFiles': packages,
                'publicAssets': assets, 'backendSource': 'workbench/player-spike/backend/server.py'}
    (source / 'DEPLOYMENT.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    sys.path.insert(0, str(player))
    exporter = runpy.run_path(str(player / 'export-public-source.py'))
    snapshot = output.with_name(output.name + '-source')
    exporter['export_source'](snapshot)
    def metadata(info):
        info.uid = info.gid = 0
        info.uname = info.gname = ''
        return info
    with tarfile.open(site / 'cuescore-source.tar.gz', 'w:gz') as archive:
        archive.add(snapshot, arcname='.', filter=metadata)
    verifier = runpy.run_path(str(player / 'verify_public_release.py'))
    violations = verifier['release_violations'](output)
    if violations:
        raise RuntimeError(violations)
    print(json.dumps({'version': version, 'commit': commit, 'release': str(output), 'source': str(snapshot)}, ensure_ascii=True))


if __name__ == '__main__':
    main()
