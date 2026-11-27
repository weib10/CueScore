"""Behavioral regressions in a disposable installation, never the live library."""
import concurrent.futures
import io
import json
from pathlib import Path
import threading
import time
import unittest
from unittest import mock

import test_windows_adapter as fixture

s = fixture.s
adapter = fixture.adapter


class ReviewRegressions(fixture.WindowsAdapterTests):
    def project(self, name='synthetic'):
        project = self.directory / name
        project.mkdir()
        (project / 'clarinet3.musicxml').write_text('<score-partwise/>', encoding='utf-8')
        s.atomic_json(project / 'manifest.json', {
            'id': name, 'title': 'original', 'status': 'review',
            'musicXml': 'clarinet3.musicxml', 'measureMap': None,
        })
        return project

    def test_pdf_operations_never_overlap_across_documents(self):
        active = 0
        peak = 0
        guard = threading.Lock()
        barrier = threading.Barrier(2)

        class Document:
            def __len__(self):
                return 1
            def close(self):
                nonlocal active
                with guard:
                    active -= 1

        def open_document(path):
            nonlocal active, peak
            with guard:
                active += 1
                peak = max(active, peak)
            time.sleep(.08)
            return Document()

        def count(index):
            barrier.wait(2)
            return adapter.pdf_page_count(self.directory / f'{index}.pdf')

        with mock.patch.object(adapter, '_open_pdf', side_effect=open_document):
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                self.assertEqual(list(pool.map(count, range(2))), [1, 1])
        self.assertEqual(peak, 1, 'PDFium calls overlapped in the service process')

    def test_manifest_updates_preserve_other_concurrent_fields(self):
        project = self.project()
        original = s.load_manifest
        first_read = threading.Event()
        second_started = threading.Event()

        def slow_read(path):
            value = original(path)
            if threading.current_thread().name == 'first-update':
                first_read.set()
                second_started.wait(2)
                time.sleep(.08)
            return value

        errors = []
        def update_first():
            try:
                s.save_manifest(project, title='renamed')
            except Exception as error:
                errors.append(error)

        with mock.patch.object(s, 'load_manifest', side_effect=slow_read):
            worker = threading.Thread(target=update_first, name='first-update')
            worker.start()
            self.assertTrue(first_read.wait(2))
            second_started.set()
            s.save_manifest(project, status='cancelled')
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        result = original(project)
        self.assertEqual((result['title'], result['status']), ('renamed', 'cancelled'))

    def test_youtube_source_updates_preserve_both_videos(self):
        path = self.directory / 'youtube.json'
        original = s.load_youtube_library
        first_read = threading.Event()
        second_started = threading.Event()
        def slow_read():
            value = original()
            if threading.current_thread().name == 'first-source':
                first_read.set()
                second_started.wait(2)
                time.sleep(.08)
            return value
        errors = []
        def first():
            try:
                s.configure_youtube_url('https://www.youtube.com/watch?v=AAAAAAAAAAA')
            except Exception as error:
                errors.append(error)
        with mock.patch.object(s, 'YOUTUBE_LIBRARY_FILE', path), mock.patch.object(s, 'load_youtube_library', side_effect=slow_read):
            worker = threading.Thread(target=first, name='first-source')
            worker.start()
            self.assertTrue(first_read.wait(2))
            second_started.set()
            s.configure_youtube_url('https://www.youtube.com/watch?v=BBBBBBBBBBB')
            worker.join(3)
            self.assertEqual(set(original()['standaloneVideoIds']), {'AAAAAAAAAAA', 'BBBBBBBBBBB'})
        self.assertEqual(errors, [])
        self.assertFalse(worker.is_alive())

    def test_practice_status_updates_and_rejects_invalid_values(self):
        project = self.project()
        handler = s.PracticeHandler.__new__(s.PracticeHandler)
        handler.path = '/api/songs/synthetic/practice'
        handler.require_private_request_target = lambda: True
        handler.require_write_access = lambda: True
        handler.read_json = lambda: {'practiceStatus': 'practicing'}
        handler.json_response = mock.Mock()
        with mock.patch.object(s, 'LIBRARY', self.directory):
            handler.do_POST()
        self.assertEqual(handler.json_response.call_args.args[0]['practiceStatus'], 'practicing')
        self.assertEqual(s.load_manifest(project)['practiceStatus'], 'practicing')

        handler.read_json = lambda: {'practiceStatus': 'archived'}
        handler.json_response.reset_mock()
        with mock.patch.object(s, 'LIBRARY', self.directory):
            handler.do_POST()
        self.assertEqual(handler.json_response.call_args.args[0]['practiceStatus'], 'archived')

        handler.read_json = lambda: {'practiceStatus': 'invalid'}
        handler.json_response.reset_mock()
        with mock.patch.object(s, 'LIBRARY', self.directory):
            handler.do_POST()
        self.assertEqual(handler.json_response.call_args.args[1], s.HTTPStatus.BAD_REQUEST)
        self.assertEqual(s.load_manifest(project)['practiceStatus'], 'archived')

    def test_only_one_recognition_job_enters_processing_and_waiting_job_cancels(self):
        one, two = self.project('one'), self.project('two')
        first_entered = threading.Event()
        second_entered = threading.Event()
        release = threading.Event()
        def process(project, job):
            (first_entered if project == one else second_entered).set()
            release.wait(3)
        jobs = []
        try:
            with mock.patch.object(s, 'process_song', side_effect=process):
                jobs.append(s.start_song_processing(one))
                self.assertTrue(first_entered.wait(2))
                jobs.append(s.start_song_processing(two))
                self.assertFalse(second_entered.wait(.15), 'second job started while first is still processing')
                self.assertTrue(s.cancel_song_processing(two, wait_seconds=1))
                self.assertEqual(s.load_manifest(two)['status'], 'cancelled')
        finally:
            release.set()
            for job in jobs:
                job.cancel()
                job.thread.join(3)

    def test_legacy_manifest_defaults_practice_status_to_todo_without_writing(self):
        project = self.project()
        s.save_manifest(project, status='confirmed', statusText='使用者已確認聲部音訊')
        before = (project / 'manifest.json').read_bytes()
        result = s.refresh_derived_assets(project, s.load_manifest(project))
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['practiceStatus'], 'todo')
        self.assertEqual(result['statusText'], s.COMPLETED_STATUS_TEXT)
        self.assertEqual((project / 'manifest.json').read_bytes(), before)

        s.save_manifest(project, status='review', statusText='已開啟 MuseScore 修正；儲存後請再試聽確認')
        before_review = (project / 'manifest.json').read_bytes()
        review_result = s.refresh_derived_assets(project, s.load_manifest(project))
        self.assertEqual(review_result['statusText'], s.COMPLETED_STATUS_TEXT)
        self.assertEqual((project / 'manifest.json').read_bytes(), before_review)

    def test_refresh_does_not_restore_a_stale_manifest_snapshot(self):
        project = self.project()
        stale = s.load_manifest(project)
        s.save_manifest(project, title='new title', status='cancelled')
        result = s.refresh_derived_assets(project, stale)
        self.assertEqual((result['title'], result['status']), ('new title', 'cancelled'))

    def test_confirm_and_open_musescore_endpoints_are_removed(self):
        project = self.project()
        for action in ('confirm', 'open-musescore'):
            handler = s.PracticeHandler.__new__(s.PracticeHandler)
            handler.path = f'/api/songs/{project.name}/{action}'
            handler.require_private_request_target = lambda: True
            handler.require_write_access = lambda: True
            handler.json_response = mock.Mock()
            with mock.patch.object(s, 'LIBRARY', self.directory):
                handler.do_POST()
            self.assertEqual(handler.json_response.call_args.args[1], s.HTTPStatus.NOT_FOUND)

    def test_waiting_job_starts_after_slot_is_released(self):
        one, two = self.project('one'), self.project('two')
        entered = threading.Event()
        release = threading.Event()
        second = threading.Event()
        def process(project, job):
            if project == one:
                entered.set()
                release.wait(3)
            else:
                second.set()
        jobs = []
        try:
            with mock.patch.object(s, 'process_song', side_effect=process):
                jobs.append(s.start_song_processing(one))
                self.assertTrue(entered.wait(2))
                with self.assertRaises(RuntimeError):
                    s.start_song_processing(one)
                jobs.append(s.start_song_processing(two))
                self.assertFalse(second.wait(.1))
                release.set()
                self.assertTrue(second.wait(2))
        finally:
            release.set()
            for job in jobs:
                job.thread.join(3)

    def test_playlist_network_lookup_preserves_concurrent_binding(self):
        project = self.project()
        path = self.directory / 'youtube.json'
        handler = s.PracticeHandler.__new__(s.PracticeHandler)
        handler.read_json = lambda: {'videoIds': ['AAAAAAAAAAA']}
        handler.json_response = mock.Mock()
        entered = threading.Event()
        release = threading.Event()
        def lookup(library):
            entered.set()
            release.wait(3)
            library['videos']['AAAAAAAAAAA']['title'] = 'resolved title'
        with mock.patch.object(s, 'YOUTUBE_LIBRARY_FILE', path), mock.patch.object(s, 'LIBRARY', self.directory):
            s.configure_youtube_url('https://www.youtube.com/playlist?list=PLAAAAAAAAAA')
            with mock.patch.object(s, 'resolve_youtube_titles', side_effect=lookup):
                worker = threading.Thread(target=handler.handle_youtube_action, args=('sync-playlist',))
                worker.start()
                try:
                    self.assertTrue(entered.wait(2))
                    other = s.PracticeHandler.__new__(s.PracticeHandler)
                    other.read_json = lambda: {'videoId': 'AAAAAAAAAAA', 'songId': project.name}
                    other.json_response = mock.Mock()
                    other.handle_youtube_action('bind')
                finally:
                    release.set()
                    worker.join(3)
            saved = s.load_youtube_library()['videos']['AAAAAAAAAAA']
            self.assertEqual(saved['songId'], project.name)
            self.assertEqual(saved['title'], 'resolved title')

    def test_actual_pdf_render_count_extract_concurrently(self):
        source = self.directory / 'synthetic.pdf'
        document = adapter.pdfium.PdfDocument.new()
        page = document.new_page(200, 300)
        page.close()
        document.save(str(source))
        document.close()
        def operate(index):
            target = self.directory / f'extracted-{index}.pdf'
            adapter.extract_pdf_pages(source, target, 1, 1)
            self.assertEqual(adapter.pdf_page_count(target), 1)
            return adapter.render_pdf(target, self.directory / f'pages-{index}')
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            results = list(pool.map(operate, range(3)))
        self.assertEqual(results, [['pages/page-1.png']] * 3)

    def test_legacy_manifest_without_part_pdf_or_pages_normalizes_and_processes_cleanly(self):
        project = self.directory / 'legacy-score'
        project.mkdir()
        (project / 'legacy-part.pdf').write_bytes(b'%PDF-1.4')
        raw = {'id': 'legacy-score', 'pdf': 'legacy-part.pdf', 'bpm': -5}
        s.atomic_json(project / 'manifest.json', raw)
        before = (project / 'manifest.json').read_bytes()

        normalized = s.normalize_manifest(project, raw)
        self.assertEqual((project / 'manifest.json').read_bytes(), before)
        self.assertEqual(normalized['partPdf'], 'legacy-part.pdf')
        self.assertEqual(normalized['pageUrls'], [])
        self.assertEqual(normalized['status'], 'error')
        self.assertEqual(normalized['bpm'], 76)

        with mock.patch.object(s, 'ensure_homr_ready'), \
             mock.patch.object(s, 'render_pdf', return_value=['pages/page-1.png']) as render, \
             mock.patch.object(s, 'ordered_page_files', return_value=[project / 'pages' / 'page-1.png']), \
             mock.patch.object(s, 'run_homr', return_value=('clarinet3.musicxml', None)):
            s.process_song(project)

        render.assert_called_once_with(project / 'legacy-part.pdf', project / 'pages')
        self.assertEqual(s.load_manifest(project)['status'], 'review')

    def test_youtube_unbind_and_standalone_title_under_windows_handler(self):
        path = self.directory / 'youtube.json'
        with mock.patch.object(s, 'YOUTUBE_LIBRARY_FILE', path), mock.patch.object(s, 'LIBRARY', self.directory):
            project = self.project('bound-song')
            lib = s.configure_youtube_url('https://youtu.be/M7lc1UVf-VE')
            s.bind_youtube_video(lib, 'M7lc1UVf-VE', project.name)
            s.save_youtube_library(lib)

            resolved = s.resolve_youtube_titles(lib, fetch_title=lambda vid: f'Video {vid}')
            self.assertEqual(resolved, 1)
            self.assertEqual(lib['videos']['M7lc1UVf-VE']['title'], 'Video M7lc1UVf-VE')

            handler = s.PracticeHandler.__new__(s.PracticeHandler)
            handler.read_json = lambda: {'videoId': 'M7lc1UVf-VE', 'songId': project.name}
            handler.json_response = mock.Mock()
            handler.handle_youtube_action('unbind')
            result = handler.json_response.call_args.args[0]['youtubeLibrary']['videos']['M7lc1UVf-VE']
            self.assertIsNone(result['songId'])
            self.assertEqual(result['segments'], [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
