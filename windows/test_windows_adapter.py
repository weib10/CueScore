"""Windows adapter regression tests. Never imports a production library."""
import concurrent.futures
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

DEFAULT_SOURCE = Path(__file__).parent
if not (DEFAULT_SOURCE / 'run-windows.py').is_file():
    DEFAULT_SOURCE = DEFAULT_SOURCE / 'staging' / '單簧管練習室'
SOURCE = Path(os.environ.get('CUESCORE_ADAPTER_SOURCE', str(DEFAULT_SOURCE)))
SANDBOX = tempfile.TemporaryDirectory(prefix='cuescore-windows-tests-')
TEST_ROOT = Path(SANDBOX.name) / '單簧管練習室'
TEST_ROOT.mkdir()
(TEST_ROOT / 'public-site').mkdir()
(TEST_ROOT / 'public-site' / 'index.html').write_text('<title>synthetic fixture</title>', encoding='utf-8')
for name in ('server.py', 'run-windows.py'):
    shutil.copyfile(SOURCE / name, TEST_ROOT / name)
sys.path.insert(0, str(TEST_ROOT))
spec = importlib.util.spec_from_file_location('windows_adapter_under_test', TEST_ROOT / 'run-windows.py')
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
s = adapter.server


class WindowsAdapterTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory(prefix='case-', dir=SANDBOX.name)
        self.addCleanup(self.workspace.cleanup)
        self.directory = Path(self.workspace.name)

    def test_server_handles_connections_queued_before_accepting(self):
        class Handler(adapter.server.SimpleHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
            def log_message(self, *args):
                pass

        httpd = adapter.RestartingHTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(httpd.server_close)
        clients = []
        try:
            for _ in range(20):
                client = socket.create_connection(httpd.server_address, timeout=2)
                clients.append(client)
                client.sendall(b'GET / HTTP/1.0\r\nHost: localhost\r\n\r\n')
            worker = threading.Thread(target=httpd.serve_forever, daemon=True)
            worker.start()
            try:
                for client in clients:
                    client.settimeout(4)
                    self.assertEqual(client.makefile('rb').readline().split()[1], b'200')
            finally:
                httpd.shutdown()
                worker.join()
        finally:
            for client in clients:
                client.close()

    def test_concurrent_writes_do_not_fail_or_leave_temporary_files(self):
        for trial in range(10):
            output = self.directory / f'parallel-{trial}.json'
            barrier = threading.Barrier(16)
            def save(value):
                barrier.wait()
                s.atomic_json(output, {'value': value, 'title': '單簧管'})
            with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
                list(pool.map(save, range(16)))
            value = json.loads(output.read_text(encoding='utf-8'))
            self.assertIn(value['value'], range(16))
            self.assertEqual(value['title'], '單簧管')
        self.assertFalse(list(self.directory.glob('.*.tmp')))

    def test_write_waits_for_a_reader_holding_a_windows_file_handle(self):
        output = self.directory / 'shared.json'
        s.atomic_json(output, {'revision': 0})
        reader = output.open('rb')
        errors = []
        started = threading.Event()
        def save():
            started.set()
            try:
                s.atomic_json(output, {'revision': 1})
            except BaseException as error:
                errors.append(error)
        worker = threading.Thread(target=save)
        try:
            worker.start()
            self.assertTrue(started.wait(1))
            time.sleep(.06)
        finally:
            reader.close()
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(json.loads(output.read_text())['revision'], 1)

    def test_permanent_write_denial_is_bounded_and_preserves_the_original_error(self):
        denied = PermissionError('synthetic permanent denial')
        with mock.patch.object(adapter, '_atomic_json_original', side_effect=denied) as write, mock.patch.object(adapter.time, 'sleep'):
            with self.assertRaises(PermissionError) as caught:
                s.atomic_json(self.directory / 'denied.json', {})
        self.assertIs(caught.exception, denied)
        self.assertEqual(write.call_count, len(adapter._json_retry_delays) + 1)

    def test_managed_unicode_output_is_utf8_even_with_a_cp950_parent(self):
        result = s.run_managed_process([sys.executable, '-c', 'import sys;print(chr(0x55ae)+chr(0x7c27));print(sys.flags.utf8_mode)'], s.ProcessingJob('synthetic'), timeout_seconds=5)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ['單簧', '1'])

    def test_run_unicode_output_is_utf8_even_with_a_cp950_parent(self):
        result = s.subprocess.run([sys.executable, '-c', 'print(chr(0x55ae)+chr(0x7c27))'], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.stdout.strip(), '單簧')

    def test_managed_cancellation_terminates_the_actual_child(self):
        job = s.ProcessingJob('synthetic-cancel')
        errors = []
        def run():
            try:
                s.run_managed_process([sys.executable, '-c', 'import time;time.sleep(20)'], job, timeout_seconds=10)
            except BaseException as error:
                errors.append(error)
        worker = threading.Thread(target=run)
        worker.start()
        deadline = time.monotonic() + 3
        while job._process is None and time.monotonic() < deadline:
            time.sleep(.01)
        process = job._process
        try:
            self.assertIsNotNone(process)
        finally:
            job.cancel()
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertIsNotNone(process.poll())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], s.ProcessingCancelled)

    def test_managed_timeout_terminates_the_actual_child(self):
        class RecordedJob(s.ProcessingJob):
            def attach_process(self, process):
                self.recorded_process = process
                super().attach_process(process)
        job = RecordedJob('synthetic-timeout')
        with self.assertRaises(subprocess.TimeoutExpired):
            s.run_managed_process([sys.executable, '-c', 'import time;time.sleep(20)'], job, timeout_seconds=.15)
        self.assertIsNotNone(job.recorded_process.poll())

    def test_explicit_pipe_encoding_is_preserved(self):
        result = s.subprocess.run([sys.executable, '-c', 'import sys;sys.stdout.buffer.write(bytes([233]))'], capture_output=True, text=True, encoding='latin-1', timeout=5)
        self.assertEqual(result.stdout, 'é')

    def test_binary_pipes_remain_binary(self):
        result = s.subprocess.run([sys.executable, '-c', 'import sys;sys.stdout.buffer.write(bytes([0,255]))'], capture_output=True, timeout=5)
        self.assertEqual(result.stdout, b'\x00\xff')

    def make_image(self, name='中文譜面'):
        directory = self.directory / name
        directory.mkdir()
        path = directory / 'page-1.png'
        path.write_bytes(b'synthetic PNG bytes')
        return path

    def test_chinese_image_path_is_staged_as_ascii_and_outputs_return_to_the_same_page(self):
        image = self.make_image()
        job = s.ProcessingJob('synthetic')
        def recognize(path, supplied_job, timeout):
            self.assertTrue(str(path).isascii())
            self.assertEqual(path.read_bytes(), image.read_bytes())
            self.assertIs(supplied_job, job)
            self.assertEqual(timeout, 37)
            path.with_suffix('.musicxml').write_text('<score-partwise/>', encoding='utf-8')
            path.with_suffix('.txt').write_text('synthetic staff positions', encoding='utf-8')
            return path.with_suffix('.musicxml'), path.with_suffix('.txt')
        with mock.patch.object(adapter, '_run_homr_page_original', side_effect=recognize):
            xml, staff = s.run_homr_page(image, job, 37)
        self.assertEqual(xml, image.with_suffix('.musicxml'))
        self.assertEqual(staff, image.with_suffix('.txt'))
        self.assertEqual(xml.read_text(), '<score-partwise/>')
        self.assertEqual(staff.read_text(), 'synthetic staff positions')
        self.assertEqual(image.read_bytes(), b'synthetic PNG bytes')
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_parallel_page_staging_does_not_mix_outputs(self):
        images = [self.make_image('分部一'), self.make_image('分部二')]
        for index, image in enumerate(images):
            image.write_bytes(str(index).encode())
        barrier = threading.Barrier(2)
        def recognize(path, job, timeout):
            barrier.wait()
            path.with_suffix('.musicxml').write_bytes(path.read_bytes())
            return path.with_suffix('.musicxml'), path.with_suffix('.txt')
        with mock.patch.object(adapter, '_run_homr_page_original', side_effect=recognize):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(lambda image: s.run_homr_page(image, None, 5), images))
        self.assertEqual([xml.read_bytes() for xml, staff in results], [b'0', b'1'])
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_cancellation_and_timeout_clean_up_staged_pages(self):
        image = self.make_image()
        for error in (s.ProcessingCancelled('cancelled'), subprocess.TimeoutExpired('synthetic', 1)):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(adapter, '_run_homr_page_original', side_effect=error):
                    with self.assertRaises(type(error)):
                        s.run_homr_page(image, None, 1)
                self.assertEqual(list(adapter.homr_work_root().iterdir()), [])
                self.assertEqual(image.read_bytes(), b'synthetic PNG bytes')

    def test_already_cancelled_job_does_not_start_recognition(self):
        image = self.make_image()
        job = s.ProcessingJob('synthetic')
        job.cancel()
        with mock.patch.object(adapter, '_run_homr_page_original') as recognize:
            with self.assertRaises(s.ProcessingCancelled):
                s.run_homr_page(image, job, 1)
        recognize.assert_not_called()

    def test_segmentation_sidecar_runs_on_an_ascii_staged_page_and_the_json_lands_next_to_the_original(self):
        image = self.make_image()
        seg = s.homr_segmentation_path(image)
        seg.write_text('stale', encoding='utf-8')
        job = s.ProcessingJob('synthetic')
        seen = []
        def sidecar(path, supplied_job, timeout):
            seen.append(path)
            self.assertTrue(str(path).isascii())
            self.assertEqual(path.read_bytes(), image.read_bytes())
            self.assertIs(supplied_job, job)
            self.assertEqual(timeout, 41)
            self.assertFalse(seg.exists())  # the wrapper clears the stale file before the run
            s.homr_segmentation_path(path).write_text('{"bars": [], "heads": []}', encoding='utf-8')
            return True
        with mock.patch.object(adapter, '_run_homr_segmentation_original', side_effect=sidecar):
            self.assertTrue(s.run_homr_segmentation(image, job, 41))
        self.assertEqual(len(seen), 1)
        self.assertEqual(seg.read_text(encoding='utf-8'), '{"bars": [], "heads": []}')
        self.assertEqual(sorted(p.name for p in image.parent.iterdir()), ['page-1.homr-seg.json', 'page-1.png'])
        self.assertEqual(image.read_bytes(), b'synthetic PNG bytes')
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_failed_segmentation_leaves_no_seg_file_and_no_staged_directory(self):
        image = self.make_image()
        seg = s.homr_segmentation_path(image)
        seg.write_text('stale', encoding='utf-8')
        with mock.patch.object(adapter, '_run_homr_segmentation_original', return_value=False):
            self.assertFalse(s.run_homr_segmentation(image, None, 5))
        self.assertFalse(seg.exists())
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_segmentation_that_claims_success_without_a_file_is_a_failure(self):
        image = self.make_image()
        with mock.patch.object(adapter, '_run_homr_segmentation_original', return_value=True):
            self.assertFalse(s.run_homr_segmentation(image, None, 5))
        self.assertFalse(s.homr_segmentation_path(image).exists())
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_segmentation_never_raises_for_a_missing_page_or_a_copy_error(self):
        missing = self.directory / '中文譜面' / 'page-9.png'
        missing.parent.mkdir()
        with mock.patch.object(adapter, '_run_homr_segmentation_original') as sidecar:
            self.assertFalse(s.run_homr_segmentation(missing, None, 5))
        sidecar.assert_not_called()
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_segmentation_cancellation_propagates_and_cleans_up(self):
        image = self.make_image()
        s.homr_segmentation_path(image).write_text('stale', encoding='utf-8')
        with mock.patch.object(adapter, '_run_homr_segmentation_original', side_effect=s.ProcessingCancelled('cancelled')):
            with self.assertRaises(s.ProcessingCancelled):
                s.run_homr_segmentation(image, s.ProcessingJob('synthetic'), 1)
        self.assertFalse(s.homr_segmentation_path(image).exists())
        self.assertEqual(list(adapter.homr_work_root().iterdir()), [])

    def test_already_cancelled_job_does_not_start_segmentation(self):
        image = self.make_image()
        job = s.ProcessingJob('synthetic')
        job.cancel()
        with mock.patch.object(adapter, '_run_homr_segmentation_original') as sidecar:
            with self.assertRaises(s.ProcessingCancelled):
                s.run_homr_segmentation(image, job, 1)
        sidecar.assert_not_called()

    def test_run_homr_finds_the_wrapped_segmentation_function(self):
        # run_homr looks the function up as a module global, so patching the module attribute is enough.
        self.assertIs(s.run_homr.__globals__['run_homr_segmentation'], adapter.run_homr_segmentation)
        self.assertIs(s.run_homr_segmentation, adapter.run_homr_segmentation)

    def test_non_ascii_work_override_fails_with_an_actionable_error(self):
        with mock.patch.dict(os.environ, {'CLARINET_HOMR_WORK': str(self.directory / '中文')}):
            with self.assertRaisesRegex(RuntimeError, 'ASCII'):
                adapter.homr_work_root()

    def test_popen_uses_create_no_window_without_changing_arguments(self):
        with mock.patch.object(subprocess.Popen, '__init__', return_value=None) as constructor:
            s.subprocess.Popen(['C:/synthetic/tool.exe', 'synthetic.musicxml'])
        self.assertEqual(constructor.call_args.args[0], ['C:/synthetic/tool.exe', 'synthetic.musicxml'])
        self.assertEqual(constructor.call_args.kwargs['creationflags'], subprocess.CREATE_NO_WINDOW)


class StayUpAndLoggingTests(unittest.TestCase):
    def run_serve(self, outcomes):
        # Each outcome: 'restart' (shutdown button), 'stop' (Ctrl+C) or an exception.
        calls, sleeps = [], []

        def main():
            outcome = outcomes[len(calls)]
            calls.append(outcome)
            if isinstance(outcome, Exception):
                raise outcome
            if outcome == 'restart':
                adapter._restart_requested.set()

        with mock.patch('sys.stderr', new_callable=io.StringIO) as stderr, \
             mock.patch('sys.stdout', new_callable=io.StringIO):
            adapter.serve(main=main, sleep=sleeps.append, clock=lambda: 0)
        return calls, sleeps, stderr.getvalue()

    def test_shutdown_button_restarts_instead_of_exiting(self):
        calls, sleeps, _ = self.run_serve(['restart', 'restart', 'stop'])
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [2, 2])

    def test_crash_restarts_with_backoff_and_logs_the_traceback(self):
        calls, sleeps, stderr = self.run_serve([RuntimeError('synthetic crash')] * 6 + ['stop'])
        self.assertEqual(len(calls), 7)
        self.assertEqual(sleeps, [10, 20, 40, 80, 160, 300])
        self.assertIn('synthetic crash', stderr)

    def test_real_server_shutdown_requests_a_restart(self):
        adapter._restart_requested.clear()
        httpd = s.ThreadingHTTPServer(('127.0.0.1', 0), s.PracticeHandler)
        self.addCleanup(httpd.server_close)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': .05})
        thread.start()
        httpd.shutdown()
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertTrue(adapter._restart_requested.is_set())

    def test_timestamped_stream_prefixes_each_line_once(self):
        target = io.StringIO()
        stream = adapter.TimestampedStream(target)
        self.assertEqual(stream.write('first\nsec'), len('first\nsec'))
        stream.write('ond\n')
        stream.write('')
        lines = target.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        for line, text in zip(lines, ('first', 'second')):
            self.assertRegex(line, r'^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ' + text + '$')

    def test_only_oversized_logs_rotate_at_startup(self):
        with tempfile.TemporaryDirectory() as directory:
            big, small = Path(directory) / 'big.log', Path(directory) / 'small.log'
            big.write_text('x' * 20, encoding='utf-8')
            small.write_text('x' * 5, encoding='utf-8')
            with mock.patch.object(adapter, 'LOG_ROTATE_BYTES', 10):
                adapter.rotate_log(big)
                adapter.rotate_log(small)
                adapter.rotate_log(Path(directory) / 'missing.log')
            self.assertFalse(big.exists())
            self.assertEqual((Path(directory) / 'big.log.1').read_text(encoding='utf-8'), 'x' * 20)
            self.assertTrue(small.exists())


class HomrSelectionTests(unittest.TestCase):
    """homr upgrades install beside homr-runtime (the service's own Python) and switch by a file."""

    def setUp(self):
        workspace = tempfile.TemporaryDirectory(prefix='homr-select-', dir=SANDBOX.name)
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.default = self.root / 'homr-runtime' / 'Scripts' / 'homr.exe'
        self.upgrade = self.root / 'homr-upgrade' / 'Scripts' / 'homr.exe'
        self.upgrade.parent.mkdir(parents=True)
        self.upgrade.write_bytes(b'')

    def select(self, text: str) -> None:
        (self.root / adapter.HOMR_SELECT).write_text(text, encoding='utf-8')

    def test_without_a_selection_the_shared_runtime_is_used(self):
        self.assertEqual(adapter.selected_homr(self.root), self.default)

    def test_a_selection_naming_an_existing_homr_is_used(self):
        self.select(json.dumps({'homr': str(self.upgrade)}))
        self.assertEqual(adapter.selected_homr(self.root), self.upgrade)

    def test_a_broken_or_stale_selection_falls_back_to_the_shared_runtime(self):
        for text in ('{not json', '{}', '{"homr": 7}', json.dumps({'homr': 'relative\\homr.exe'}),
                     json.dumps({'homr': str(self.root / 'gone' / 'homr.exe')})):
            with self.subTest(text=text):
                self.select(text)
                self.assertEqual(adapter.selected_homr(self.root), self.default)


if __name__ == '__main__':
    print(json.dumps({'parent_utf8_mode': sys.flags.utf8_mode}), flush=True)
    unittest.main(verbosity=2)
