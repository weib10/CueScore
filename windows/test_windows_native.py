"""Windows-first release contract; uses a disposable runtime only."""
import importlib.util
import os
from pathlib import Path
import unittest
from unittest import mock

import test_windows_adapter as fixture

s = fixture.s


class WindowsNativeTests(unittest.TestCase):
    def test_default_recognizer_uses_windows_scripts(self):
        with mock.patch.dict(os.environ, {'CLARINET_HOMR': ''}), mock.patch.object(Path, 'is_file', return_value=False):
            self.assertEqual(s.homr_executable(), s.ROOT / 'homr-runtime/Scripts/homr.exe')

    def test_musescore_endpoint_is_removed_and_practice_status_updates(self):
        project = s.LIBRARY / 'native'
        project.mkdir(parents=True, exist_ok=True)
        s.atomic_json(project / 'manifest.json', {'musicXml': 'part.musicxml', 'status': 'review'})

        removed = s.PracticeHandler.__new__(s.PracticeHandler)
        removed.path = '/api/songs/native/open-musescore'
        removed.require_private_request_target = lambda: True
        removed.require_write_access = lambda: True
        removed.json_response = mock.Mock()
        removed.do_POST()
        self.assertEqual(removed.json_response.call_args.args[1], s.HTTPStatus.NOT_FOUND)

        practice = s.PracticeHandler.__new__(s.PracticeHandler)
        practice.path = '/api/songs/native/practice'
        practice.require_private_request_target = lambda: True
        practice.require_write_access = lambda: True
        practice.read_json = lambda: {'practiceStatus': 'practicing'}
        practice.json_response = mock.Mock()
        practice.do_POST()
        self.assertEqual(practice.json_response.call_args.args[0]['practiceStatus'], 'practicing')
        self.assertEqual(s.load_manifest(project)['practiceStatus'], 'practicing')

    def test_core_tailscale_does_not_pass_a_unix_socket(self):
        # Test the backend's default implementation, not the adapter override.
        spec = importlib.util.spec_from_file_location('native_core_test', fixture.TEST_ROOT / 'server.py')
        core = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(core)
        with mock.patch.object(core.os, 'access', return_value=True), mock.patch.object(core.subprocess, 'run') as run:
            run.return_value.stdout = '{}'
            core.tailscale_json('status', '--json')
        command = run.call_args.args[0]
        self.assertFalse(any('--socket=' in arg for arg in command))
        self.assertTrue(command[0].lower().endswith('tailscale.exe'))


if __name__ == '__main__':
    unittest.main(verbosity=2)
