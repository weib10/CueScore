import hashlib
import json
import os
from pathlib import Path
import tarfile
import unittest

BASE = Path(__file__).parent
DEFAULT_STAGE = BASE if (BASE / 'run-windows.py').is_file() else BASE / 'staging' / '單簧管練習室'
STAGE = Path(os.environ.get('CUESCORE_RUNTIME_SOURCE', str(DEFAULT_STAGE)))
ARCHIVE = Path(os.environ.get('CUESCORE_SOURCE_ARCHIVE', str(STAGE / 'public-site' / 'cuescore-source.tar.gz')))


class CorrespondingSourceTests(unittest.TestCase):
    def setUp(self):
        self.archive = tarfile.open(ARCHIVE)
        self.addCleanup(self.archive.close)

    def read(self, path):
        return self.archive.extractfile('./' + path).read()

    def test_canonical_backend_is_the_deployed_backend(self):
        self.assertEqual(self.read('workbench/player-spike/backend/server.py'), (STAGE / 'server.py').read_bytes())

    def test_windows_sources_match_the_release_and_manifest(self):
        manifest = json.loads(self.read('DEPLOYMENT.json'))
        self.assertEqual(manifest['version'], json.loads((STAGE / 'build-info.json').read_text(encoding='utf-8'))['version'])
        # The runtime list comes from the archived manifest: this test runs in an
        # installed release, away from the source tree and its release-files.json.
        self.assertTrue(manifest['runtimeFiles'])
        self.assertIn('server.py', manifest['runtimeFiles'])
        self.assertIn('build-info.json', manifest['runtimeFiles'])
        for runtime_name, entry in manifest['runtimeFiles'].items():
            self.assertEqual(entry['source'], 'windows/' + runtime_name)
            self.assertEqual(Path(runtime_name).name, runtime_name)
            source = self.read(entry['source'])
            self.assertEqual(source, (STAGE / runtime_name).read_bytes())
            self.assertEqual(hashlib.sha256(source).hexdigest(), entry['sha256'])

    def test_package_files_match_the_release_and_manifest(self):
        packages = json.loads(self.read('DEPLOYMENT.json'))['packageFiles']
        self.assertIn('read_vector_part.py', packages)
        for name, entry in packages.items():
            self.assertNotIn('..', Path(name).parts)
            source = self.read(entry['source'])
            self.assertEqual(source, (STAGE / name).read_bytes(), name)
            self.assertEqual(hashlib.sha256(source).hexdigest(), entry['sha256'], name)

    def test_archive_has_only_regular_relative_source_files(self):
        forbidden = {'access-control.json', 'youtube-library.json', '.env', 'credentials.json'}
        for member in self.archive.getmembers():
            path = Path(member.name)
            self.assertFalse(path.is_absolute())
            self.assertNotIn('..', path.parts)
            self.assertTrue(member.isfile() or member.isdir())
            self.assertNotIn(path.name, forbidden)
            self.assertNotIn('library', path.parts)
            self.assertNotIn('node_modules', path.parts)

    def test_built_public_assets_match_the_release_manifest(self):
        manifest = json.loads(self.read('DEPLOYMENT.json'))
        self.assertTrue(manifest['publicAssets'])
        for name, digest in manifest['publicAssets'].items():
            self.assertTrue(name.startswith('public-site/'))
            self.assertNotIn('..', Path(name).parts)
            self.assertEqual(hashlib.sha256((STAGE / name).read_bytes()).hexdigest(), digest, name)


if __name__ == '__main__':
    unittest.main(verbosity=2)
