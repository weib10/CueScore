"""Build a Windows release from this authoritative source into a new directory."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile

source = Path(__file__).resolve().parent
player = source / 'workbench/player-spike'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--assets', type=Path, default=player / 'site/public', help='Public assets directory; defaults to the licensed assets in this source tree')
args = parser.parse_args()
output = args.output.resolve()
if output.exists() or output.is_relative_to(source):
    parser.error('Output must be a new directory outside the source tree')
audio = args.assets.resolve() / 'audio'
if not audio.is_dir() or not list(audio.rglob('*.wav')):
    parser.error('Public audio assets are missing')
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
for name, path in {
    'app.css': player / 'site/app/globals.css', 'index.html': player / 'portable-src/index.html',
    '使用說明.txt': player / 'portable-src/使用說明.txt', 'LICENSE.txt': source / 'LICENSE',
    'THIRD_PARTY_NOTICES.md': source / 'THIRD_PARTY_NOTICES.md',
    'pdf.worker.min.mjs': player / 'site/node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
}.items():
    shutil.copyfile(path, site / name)
for path in audio.rglob('*'):
    if not path.is_file():
        continue
    if path.is_symlink() or path.suffix.lower() not in {'.wav', '.md'}:
        raise RuntimeError('Unexpected public audio asset: ' + path.name)
    target = site / 'audio' / path.relative_to(audio)
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(path, target)
shutil.copyfile(player / 'backend/server.py', source / 'windows/server.py')
version = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-windows-native1'
(source / 'windows/build-info.json').write_text(json.dumps({'version': version}) + '\n', encoding='utf-8')
runtime = {}
for name in ('server.py', 'run-windows.py', 'start-windows.cmd', 'build-info.json', 'tray-windows.ps1', 'install-tray.ps1',
             'test_windows_adapter.py', 'test_source_archive.py', 'test_review_regressions.py', 'test_windows_native.py', 'test_tray.ps1'):
    path = source / 'windows' / name
    shutil.copyfile(path, output / name)
    runtime[name] = {'source': 'windows/' + name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
for name in ('LICENSE', 'THIRD_PARTY_NOTICES.md'):
    shutil.copyfile(source / name, output / name)
shutil.copyfile(player / 'portable-src/使用說明.txt', output / '使用說明.txt')
assets = {p.relative_to(output).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
          for p in site.rglob('*') if p.is_file()}
manifest = {'version': version, 'platform': 'windows', 'runtimeFiles': runtime,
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
print(json.dumps({'version': version, 'release': str(output), 'source': str(snapshot)}, ensure_ascii=True))
