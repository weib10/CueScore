#!/usr/bin/env python3
"""Integration and unit tests for CueScore HTTP/1.1 transport, caching, gzip, and streaming."""

from __future__ import annotations

import atexit
import contextlib
import gc
import gzip
import hashlib
import http.client
import importlib.util
import io
import json
import os
import socket
import struct
import tempfile
import threading
import time
import tracemalloc
import unittest
from pathlib import Path
from typing import Any
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-http-transport-")
atexit.register(TEST_ROOT.cleanup)
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_server_http_transport", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


def build_synthetic_musicxml(target_bytes: int) -> bytes:
    """Generate a deterministic synthetic score-partwise MusicXML >= target_bytes."""
    header = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<score-partwise version="3.1">\n'
        '  <part-list><score-part id="P1"><part-name>Synthetic Clarinet</part-name></score-part></part-list>\n'
        '  <part id="P1">\n'
    )
    measure_template = (
        '    <measure number="{n}">\n'
        '      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type></note>\n'
        '      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type></note>\n'
        '      <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type></note>\n'
        '      <note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type></note>\n'
        '    </measure>\n'
    )
    footer = '  </part>\n</score-partwise>\n'
    chunks = [header]
    size = len(header) + len(footer)
    measure_number = 1
    while size < target_bytes:
        block = measure_template.format(n=measure_number)
        chunks.append(block)
        size += len(block)
        measure_number += 1
    chunks.append(footer)
    return "".join(chunks).encode("utf-8")


class _LoopbackServerFixture:
    """Manage a real loopback ThreadingHTTPServer over a disposable site & library."""

    def __init__(self, handler_cls: type[server.PracticeHandler] = server.PracticeHandler) -> None:
        self._temp = tempfile.TemporaryDirectory(prefix="clarinet-http-case-")
        self.root = Path(self._temp.name)
        self.site = self.root / "public-site"
        self.library = self.root / "library"
        self.site.mkdir(parents=True)
        self.library.mkdir(parents=True)
        self._handler_cls = handler_cls
        self.httpd: server.ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self._patches: list[Any] = []
        self.port = 0

    def start(self) -> None:
        self._patches = [
            mock.patch.object(server, "ROOT", self.root),
            mock.patch.object(server, "SITE", self.site),
            mock.patch.object(server, "LIBRARY", self.library),
            mock.patch.object(server, "YOUTUBE_LIBRARY_FILE", self.root / "youtube-library.json"),
            mock.patch.object(server, "ACCESS_TOKEN_FILE", self.root / "access-control.json"),
            mock.patch.object(server, "_ACCESS_TOKEN", None),
        ]
        for patcher in self._patches:
            patcher.start()
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), self._handler_cls)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(
            target=self.httpd.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self.thread.start()

    def stop(self) -> None:
        if self.httpd is not None:
            self.httpd.shutdown()
            if self.thread is not None:
                self.thread.join(5)
            self.httpd.server_close()
            self.httpd = None
        for patcher in reversed(self._patches):
            patcher.stop()
        self._patches.clear()
        self._temp.cleanup()

    def connection(self, timeout: float = 10.0) -> http.client.HTTPConnection:
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)


class _SocketEndpointProxy:
    """Delegate socket operations to a real socket while simulating local endpoint IP."""

    def __init__(self, real_socket: socket.socket, local_ip: str) -> None:
        self._socket = real_socket
        self._local_ip = local_ip

    def getsockname(self) -> tuple[str, int]:
        _, port = self._socket.getsockname()
        return (self._local_ip, port)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._socket, name)


class HeaderHelperTests(unittest.TestCase):
    def test_accepts_gzip_parses_quality_values_and_wildcards(self) -> None:
        self.assertTrue(server.accepts_gzip("gzip, deflate, br"))
        self.assertTrue(server.accepts_gzip("GZIP"))
        self.assertTrue(server.accepts_gzip("deflate, gzip;q=0.5"))
        self.assertTrue(server.accepts_gzip("x-gzip"))
        self.assertTrue(server.accepts_gzip("*"))
        self.assertTrue(server.accepts_gzip("*;q=0.1"))
        self.assertFalse(server.accepts_gzip(None))
        self.assertFalse(server.accepts_gzip(""))
        self.assertFalse(server.accepts_gzip("br, deflate"))
        self.assertFalse(server.accepts_gzip("gzip;q=0"))
        self.assertFalse(server.accepts_gzip("gzip; q=0.000"))
        self.assertFalse(server.accepts_gzip("*;q=0.5, gzip;q=0"))
        self.assertFalse(server.accepts_gzip("*;q=0"))

    def test_if_none_match_weak_comparison_multi_list_and_wildcard(self) -> None:
        etag = 'W/"1024-999999-gz"'
        self.assertTrue(server.if_none_match_matches("*", etag))
        self.assertTrue(server.if_none_match_matches('W/"1024-999999-gz"', etag))
        self.assertTrue(server.if_none_match_matches('"1024-999999-gz"', etag))
        self.assertTrue(server.if_none_match_matches('"other", W/"1024-999999-gz", "third"', etag))
        self.assertTrue(server.if_none_match_matches('W/"a,b", W/"1024-999999-gz"', etag))
        self.assertFalse(server.if_none_match_matches('W/"1024-999999"', etag))
        self.assertFalse(server.if_none_match_matches("", etag))
        self.assertFalse(server.if_none_match_matches(None, etag))
        self.assertFalse(server.if_none_match_matches('W/"1024-999999-gz"trailing', etag))

    def test_parse_byte_range_handles_valid_invalid_and_ignored_headers(self) -> None:
        self.assertEqual(server.parse_byte_range(None, 100), ("none", 0, -1))
        self.assertEqual(server.parse_byte_range("", 100), ("none", 0, -1))
        self.assertEqual(server.parse_byte_range("garbage", 100), ("none", 0, -1))
        self.assertEqual(server.parse_byte_range("items=0-5", 100), ("none", 0, -1))
        self.assertEqual(server.parse_byte_range("bytes=0-4, 10-14", 100), ("none", 0, -1))

        self.assertEqual(server.parse_byte_range("bytes=0-9", 100), ("ok", 0, 9))
        self.assertEqual(server.parse_byte_range("BYTES=10-19", 100), ("ok", 10, 19))
        self.assertEqual(server.parse_byte_range("bytes=10-", 100), ("ok", 10, 99))
        self.assertEqual(server.parse_byte_range("bytes=-10", 100), ("ok", 90, 99))
        self.assertEqual(server.parse_byte_range("bytes=-500", 100), ("ok", 0, 99))
        self.assertEqual(server.parse_byte_range("bytes=50-500", 100), ("ok", 50, 99))

        for bad in (
            "bytes=10-5",
            "bytes=100-",
            "bytes=100-150",
            "bytes=-0",
            "bytes=abc",
            "bytes=-",
            "bytes=",
            "bytes=0-\u00b2",
            "bytes=\u00b2-5",
        ):
            with self.subTest(bad=bad):
                self.assertEqual(server.parse_byte_range(bad, 100).status, "invalid")
        self.assertEqual(server.parse_byte_range("bytes=0-0", 0).status, "invalid")
        self.assertEqual(server.parse_byte_range("bytes=-10", 0).status, "invalid")


class HttpTransportIntegrationTests(unittest.TestCase):
    def test_song_listing_reads_clean_manifests_once(self) -> None:
        project = self.fixture.library / "single-read"
        project.mkdir()
        manifest_path = project / "manifest.json"
        manifest_path.write_text(json.dumps({"id": "single-read", "title": "Synthetic"}), encoding="utf-8")
        original = Path.read_text
        reads = []

        def counted(path, *args, **kwargs):
            if path == manifest_path:
                reads.append(path)
            return original(path, *args, **kwargs)

        with mock.patch.object(Path, "read_text", counted):
            conn = self.fixture.connection()
            conn.request("GET", "/api/songs")
            response = conn.getresponse()
            payload = json.loads(response.read())
            conn.close()
        self.assertEqual(response.status, 200)
        self.assertIn("single-read", [song["id"] for song in payload["songs"]])
        self.assertEqual(len(reads), 1)

    def setUp(self) -> None:
        self.fixture = _LoopbackServerFixture()
        self.addCleanup(self.fixture.stop)

        site = self.fixture.site
        (site / "index.html").write_text("<!doctype html><html><body>Synthetic</body></html>\n", encoding="utf-8")
        (site / "app.js").write_text("// synthetic app\n" + ("const x = 1;\n" * 200), encoding="utf-8")
        (site / "app.css").write_text("body { margin: 0; }\n" * 100, encoding="utf-8")
        (site / "pdf.worker.min.mjs").write_text("export const worker = true;\n" * 150, encoding="utf-8")
        (site / "pdfjs" / "wasm").mkdir(parents=True)
        (site / "pdfjs" / "wasm" / "jbig2.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00" + b"\x00" * 128)
        (site / "cuescore-source.tar.gz").write_bytes(gzip.compress(b"synthetic archive content" * 200, mtime=0))
        (site / "chunks").mkdir(parents=True)
        (site / "chunks" / "chunk-ABC.js").write_text("export const chunk = 1;\n" * 150, encoding="utf-8")
        (site / "audio" / "instruments").mkdir(parents=True)
        (site / "audio" / "clarinet-sprite.m4a").write_bytes(b"\x00\x00\x00\x1cftypM4A " + (b"\x00\x01\x02\x03" * 2048))
        (site / "audio" / "instruments" / "flute.m4a").write_bytes(b"\x00\x00\x00\x1cftypM4A " + (b"\x04\x05\x06\x07" * 1024))

        song_dir = self.fixture.library / "synth-song-01"
        (song_dir / "pages").mkdir(parents=True)
        self.small_txt = b"small synthetic text"
        (song_dir / "note.txt").write_bytes(self.small_txt)
        self.page_png = b"\x89PNG\r\n\x1a\n" + (b"\x10\x20\x30\x40" * 1024)
        (song_dir / "pages" / "page-1.png").write_bytes(self.page_png)
        self.part_xml = build_synthetic_musicxml(20_000)
        (song_dir / "clarinet3.musicxml").write_bytes(self.part_xml)
        (song_dir / "manifest.json").write_text(json.dumps({
            "id": "synth-song-01",
            "title": "Synthetic Etude 1",
            "createdAt": "2026-01-01T00:00:00+00:00",
            "status": "review",
            "musicXml": "clarinet3.musicxml",
            "pageUrls": ["pages/page-1.png"],
        }), encoding="utf-8")

        self.fixture.start()

    def _assert_security_headers(self, response: http.client.HTTPResponse) -> None:
        self.assertEqual(response.getheader("Referrer-Policy"), "strict-origin-when-cross-origin")
        self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(response.getheader("X-Frame-Options"), "SAMEORIGIN")
        cache_headers = response.headers.get_all("Cache-Control")
        self.assertIsNotNone(cache_headers)
        self.assertEqual(len(cache_headers), 1, f"expected single Cache-Control header, got {cache_headers!r}")

    def test_baseline_copies_next_to_a_song_are_served_like_its_other_files(self) -> None:
        # Developer mode compares a song with measure-map.before.json and clarinet3.before.musicxml saved
        # beside its files; the library route serves any file under the song folder, these included.
        song_dir = self.fixture.library / "synth-song-01"
        before_map = json.dumps({"version": 1, "measures": []}).encode("utf-8")
        (song_dir / "measure-map.before.json").write_bytes(before_map)
        (song_dir / "clarinet3.before.musicxml").write_bytes(self.part_xml[:400])
        conn = self.fixture.connection()
        self.addCleanup(conn.close)
        for path, body in (
            ("/library/synth-song-01/measure-map.before.json", before_map),
            ("/library/synth-song-01/clarinet3.before.musicxml", self.part_xml[:400]),
        ):
            with self.subTest(path=path):
                conn.request("GET", path)
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.read(), body)
                self.assertEqual(response.getheader("Cache-Control"), "private, no-cache")
        # A song without a baseline answers 404, which the player reads as "no baseline".
        (song_dir / "measure-map.before.json").unlink()
        conn.request("GET", "/library/synth-song-01/measure-map.before.json")
        missing = conn.getresponse()
        missing.read()
        self.assertEqual(missing.status, 404)

    def test_keep_alive_reuses_single_tcp_connection_across_mixed_statuses(self) -> None:
        conn = self.fixture.connection()
        self.addCleanup(conn.close)

        # Prime ETag first, then run 10+ mixed requests over the exact same socket.
        conn.request("GET", "/library/synth-song-01/pages/page-1.png")
        first = conn.getresponse()
        first_body = first.read()
        self.assertEqual(first.version, 11)
        self.assertEqual(first.status, 200)
        self.assertEqual(first_body, self.page_png)
        etag = first.getheader("ETag")
        self.assertTrue(etag)
        initial_sock = conn.sock
        self.assertIsNotNone(initial_sock)
        initial_local_port = initial_sock.getsockname()[1]

        requests = [
            ("GET", "/api/health", {}, 200),
            ("GET", "/api/songs", {"Accept-Encoding": "gzip"}, 200),
            ("GET", "/library/synth-song-01/pages/page-1.png", {"If-None-Match": etag}, 304),
            ("HEAD", "/library/synth-song-01/pages/page-1.png", {}, 200),
            ("HEAD", "/library/synth-song-01/clarinet3.musicxml", {"Accept-Encoding": "gzip"}, 200),
            ("GET", "/favicon.ico", {}, 204),
            ("GET", "/does-not-exist-static.js", {}, 404),
            ("GET", "/library/synth-song-01/missing.png", {}, 404),
            ("GET", "/chunks/chunk-ABC.js", {"Accept-Encoding": "gzip"}, 200),
            ("GET", "/app.js", {"Accept-Encoding": "gzip"}, 200),
        ]
        for method, path, headers, expected_status in requests:
            with self.subTest(method=method, path=path):
                conn.request(method, path, headers=headers)
                resp = conn.getresponse()
                body = resp.read()
                self.assertEqual(resp.version, 11)
                self.assertEqual(resp.status, expected_status)
                self._assert_security_headers(resp)
                if method == "HEAD" or expected_status in (204, 304):
                    self.assertEqual(body, b"")
                self.assertIs(conn.sock, initial_sock, "TCP socket was replaced instead of reused")
                self.assertEqual(conn.sock.getsockname()[1], initial_local_port)

    def test_four_tier_cache_control_headers_and_no_store_invariants(self) -> None:
        conn = self.fixture.connection()
        self.addCleanup(conn.close)

        cases = [
            ("/", "no-store", False),
            ("/index.html", "no-store", False),
            ("/app.js", "no-store", False),
            ("/app.css", "no-store", False),
            ("/api/health", "no-store", False),
            ("/api/songs", "no-store", False),
            ("/cuescore-source.tar.gz", "no-store", False),
            ("/chunks/chunk-ABC.js", "private, max-age=31536000, immutable", True),
            ("/audio/clarinet-sprite.m4a", "private, max-age=86400", True),
            ("/audio/instruments/flute.m4a", "private, max-age=86400", True),
            ("/pdf.worker.min.mjs", "private, max-age=86400", True),
            ("/pdfjs/wasm/jbig2.wasm", "private, max-age=86400", True),
            ("/library/synth-song-01/pages/page-1.png", "private, no-cache", True),
            ("/library/synth-song-01/clarinet3.musicxml", "private, no-cache", True),
        ]
        for path, expected_cc, expect_etag in cases:
            with self.subTest(path=path):
                conn.request("GET", path, headers={"Accept-Encoding": "gzip"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 200)
                self._assert_security_headers(resp)
                self.assertEqual(resp.getheader("Cache-Control"), expected_cc)
                if expect_etag:
                    self.assertTrue(resp.getheader("ETag"))
                else:
                    self.assertIsNone(resp.getheader("ETag"))

        # Verify MIME types for ES modules and WebAssembly are explicit (safe under nosniff).
        conn.request("GET", "/pdf.worker.min.mjs")
        mjs_resp = conn.getresponse()
        mjs_resp.read()
        self.assertEqual(mjs_resp.status, 200)
        self.assertEqual(mjs_resp.getheader("Content-Type"), "text/javascript")
        conn.request("GET", "/pdfjs/wasm/jbig2.wasm")
        wasm_resp = conn.getresponse()
        wasm_resp.read()
        self.assertEqual(wasm_resp.status, 200)
        self.assertEqual(wasm_resp.getheader("Content-Type"), "application/wasm")
        self.assertEqual(wasm_resp.getheader("X-Content-Type-Options"), "nosniff")

        # Verify no-store assets never turn into 304 even with If-None-Match: *.
        for path in ("/", "/app.js", "/api/songs", "/cuescore-source.tar.gz"):
            with self.subTest(no_store_if_none_match=path):
                conn.request("GET", path, headers={"If-None-Match": "*"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                self.assertIsNone(resp.getheader("ETag"))

        # Verify 404 errors stay no-store with no ETag.
        conn.request("GET", "/library/synth-song-01/missing.xml", headers={"If-None-Match": "*"})
        err_resp = conn.getresponse()
        err_resp.read()
        self.assertEqual(err_resp.status, 404)
        self._assert_security_headers(err_resp)
        self.assertEqual(err_resp.getheader("Cache-Control"), "no-store")
        self.assertIsNone(err_resp.getheader("ETag"))

    def test_etag_304_hot_update_invalidation_and_head_consistency(self) -> None:
        conn = self.fixture.connection()
        self.addCleanup(conn.close)
        xml_path = "/library/synth-song-01/clarinet3.musicxml"
        disk_file = self.fixture.library / "synth-song-01" / "clarinet3.musicxml"

        # 1. Initial GET with gzip -> 200 + ETag (-gz).
        conn.request("GET", xml_path, headers={"Accept-Encoding": "gzip"})
        r1 = conn.getresponse()
        body1 = r1.read()
        self.assertEqual(r1.status, 200)
        self.assertEqual(r1.getheader("Content-Encoding"), "gzip")
        self.assertEqual(r1.getheader("Vary"), "Accept-Encoding")
        etag_gz = r1.getheader("ETag")
        self.assertTrue(etag_gz and etag_gz.endswith('-gz"'))
        self.assertEqual(gzip.decompress(body1), self.part_xml)

        # 2. HEAD with gzip matches GET headers byte-for-byte without sending body.
        conn.request("HEAD", xml_path, headers={"Accept-Encoding": "gzip"})
        head_resp = conn.getresponse()
        head_body = head_resp.read()
        self.assertEqual(head_resp.status, 200)
        self.assertEqual(head_body, b"")
        self.assertEqual(head_resp.getheader("Content-Encoding"), "gzip")
        self.assertEqual(head_resp.getheader("Content-Length"), str(len(body1)))
        self.assertEqual(head_resp.getheader("ETag"), etag_gz)
        self.assertEqual(head_resp.getheader("Cache-Control"), "private, no-cache")
        self.assertEqual(head_resp.getheader("Vary"), "Accept-Encoding")

        # 3. Matching If-None-Match -> 304 with Content-Length: 0, empty body, security & cache headers.
        conn.request("GET", xml_path, headers={"Accept-Encoding": "gzip", "If-None-Match": etag_gz})
        r304 = conn.getresponse()
        self.assertEqual(r304.status, 304)
        self.assertEqual(r304.read(), b"")
        self.assertEqual(r304.getheader("Content-Length"), "0")
        self.assertEqual(r304.getheader("ETag"), etag_gz)
        self.assertEqual(r304.getheader("Cache-Control"), "private, no-cache")
        self.assertEqual(r304.getheader("Vary"), "Accept-Encoding")
        self._assert_security_headers(r304)

        # 4. Different encoding (no gzip) with gzipped ETag does NOT match -> 200 uncompressed + distinct ETag.
        conn.request("GET", xml_path, headers={"If-None-Match": etag_gz})
        r_plain = conn.getresponse()
        plain_body = r_plain.read()
        self.assertEqual(r_plain.status, 200)
        self.assertIsNone(r_plain.getheader("Content-Encoding"))
        self.assertEqual(plain_body, self.part_xml)
        etag_plain = r_plain.getheader("ETag")
        self.assertTrue(etag_plain and not etag_plain.endswith('-gz"'))
        self.assertNotEqual(etag_plain, etag_gz)

        # 5. Hot-update file on disk -> old ETag immediately invalidated, returns 200 + new ETag + new content.
        updated_xml = self.part_xml + b"<!-- hot-updated -->\n"
        disk_file.write_bytes(updated_xml)
        conn.request("GET", xml_path, headers={"Accept-Encoding": "gzip", "If-None-Match": etag_gz})
        r_updated = conn.getresponse()
        updated_body = r_updated.read()
        self.assertEqual(r_updated.status, 200)
        new_etag = r_updated.getheader("ETag")
        self.assertNotEqual(new_etag, etag_gz)
        self.assertEqual(gzip.decompress(updated_body), updated_xml)

        # 6. Same-size hot update with changed mtime also invalidates ETag immediately.
        same_size_xml = updated_xml[:-len(b"<!-- hot-updated -->\n")] + b"<!-- hot-change2 -->\n"
        self.assertEqual(len(same_size_xml), len(updated_xml))
        old_mtime_ns = disk_file.stat().st_mtime_ns
        disk_file.write_bytes(same_size_xml)
        os.utime(disk_file, ns=(old_mtime_ns + 5_000_000, old_mtime_ns + 5_000_000))
        conn.request("GET", xml_path, headers={"Accept-Encoding": "gzip", "If-None-Match": new_etag})
        r_same_size = conn.getresponse()
        same_size_body = r_same_size.read()
        self.assertEqual(r_same_size.status, 200)
        self.assertNotEqual(r_same_size.getheader("ETag"), new_etag)
        self.assertEqual(gzip.decompress(same_size_body), same_size_xml)

    def test_gzip_compression_5mb_musicxml_api_songs_and_binary_exclusions(self) -> None:
        conn = self.fixture.connection()
        self.addCleanup(conn.close)

        # 5 MB synthetic MusicXML
        big_xml = build_synthetic_musicxml(5 * 1024 * 1024)
        (self.fixture.library / "synth-song-01" / "total-score.musicxml").write_bytes(big_xml)
        xml_url = "/library/synth-song-01/total-score.musicxml"

        conn.request("GET", xml_url, headers={"Accept-Encoding": "gzip, deflate"})
        r_gz = conn.getresponse()
        gz_bytes = r_gz.read()
        self.assertEqual(r_gz.status, 200)
        self.assertEqual(r_gz.getheader("Content-Encoding"), "gzip")
        self.assertEqual(r_gz.getheader("Vary"), "Accept-Encoding")
        self.assertEqual(int(r_gz.getheader("Content-Length") or "0"), len(gz_bytes))
        self.assertLessEqual(len(gz_bytes), len(big_xml) * 0.15, "expected >=85% gzip reduction on MusicXML")
        self.assertEqual(gzip.decompress(gz_bytes), big_xml)

        # Accept-Encoding: gzip;q=0 and omitted -> uncompressed, Vary still present.
        for headers in ({"Accept-Encoding": "gzip;q=0"}, {}):
            with self.subTest(headers=headers):
                conn.request("GET", xml_url, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
                self.assertEqual(resp.status, 200)
                self.assertIsNone(resp.getheader("Content-Encoding"))
                self.assertEqual(resp.getheader("Vary"), "Accept-Encoding")
                self.assertEqual(raw, big_xml)

        # Small compressible file (<1024 bytes) -> not compressed, Vary still present.
        conn.request("GET", "/library/synth-song-01/note.txt", headers={"Accept-Encoding": "gzip"})
        r_small = conn.getresponse()
        small_body = r_small.read()
        self.assertEqual(r_small.status, 200)
        self.assertIsNone(r_small.getheader("Content-Encoding"))
        self.assertEqual(r_small.getheader("Vary"), "Accept-Encoding")
        self.assertEqual(small_body, self.small_txt)

        # Binary media (.png, .m4a, .tar.gz) -> never compressed even with Accept-Encoding: gzip.
        for binary_url in (
            "/library/synth-song-01/pages/page-1.png",
            "/audio/clarinet-sprite.m4a",
            "/cuescore-source.tar.gz",
        ):
            with self.subTest(binary_url=binary_url):
                conn.request("GET", binary_url, headers={"Accept-Encoding": "gzip"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 200)
                self.assertIsNone(resp.getheader("Content-Encoding"))
                self.assertIsNone(resp.getheader("Vary"))
                if binary_url.endswith(".m4a"):
                    self.assertEqual(resp.getheader("Content-Type"), "audio/mp4")

        # /api/songs with 32 synthetic songs -> gzip compressed and no-store.
        for index in range(2, 33):
            song_id = f"synth-song-{index:02d}"
            project = self.fixture.library / song_id
            project.mkdir(parents=True, exist_ok=True)
            (project / "manifest.json").write_text(json.dumps({
                "id": song_id,
                "title": f"Synthetic Concert Piece Number {index:02d}",
                "createdAt": f"2026-01-{min(index, 28):02d}T00:00:00+00:00",
                "status": "review",
                "musicXml": "clarinet3.musicxml",
                "totalMusicXml": "total-score.musicxml",
                "pageUrls": [f"pages/page-{p}.png" for p in range(1, 5)],
                "detectedParts": [
                    {"id": f"P{p}", "name": f"Part {p}", "instrumentName": f"Instrument {p}"}
                    for p in range(1, 12)
                ],
            }), encoding="utf-8")

        conn.request("GET", "/api/songs", headers={"Accept-Encoding": "identity"})
        r_songs_raw = conn.getresponse()
        raw_songs_bytes = r_songs_raw.read()
        self.assertEqual(r_songs_raw.status, 200)
        self.assertIsNone(r_songs_raw.getheader("Content-Encoding"))
        self.assertEqual(r_songs_raw.getheader("Vary"), "Accept-Encoding")
        self.assertEqual(r_songs_raw.getheader("Cache-Control"), "no-store")

        conn.request("GET", "/api/songs", headers={"Accept-Encoding": "gzip"})
        r_songs_gz = conn.getresponse()
        gz_songs_bytes = r_songs_gz.read()
        self.assertEqual(r_songs_gz.status, 200)
        self.assertEqual(r_songs_gz.getheader("Content-Encoding"), "gzip")
        self.assertEqual(r_songs_gz.getheader("Vary"), "Accept-Encoding")
        self.assertEqual(r_songs_gz.getheader("Cache-Control"), "no-store")
        self.assertLess(len(gz_songs_bytes), len(raw_songs_bytes) * 0.35)
        self.assertEqual(json.loads(gzip.decompress(gz_songs_bytes)), json.loads(raw_songs_bytes))

    def test_streaming_30mb_library_pdf_keeps_server_memory_under_2mb(self) -> None:
        big_pdf = self.fixture.library / "synth-song-01" / "big.pdf"
        block = b"%PDF-1.4\n" + (b"0123456789ABCDEF" * 4096)  # ~64 KB block
        expected_hash = hashlib.sha256()
        total_written = 0
        target_size = 30 * 1024 * 1024
        with big_pdf.open("wb") as handle:
            while total_written < target_size:
                chunk = block[: min(len(block), target_size - total_written)]
                handle.write(chunk)
                expected_hash.update(chunk)
                total_written += len(chunk)

        conn = self.fixture.connection(timeout=30.0)
        self.addCleanup(conn.close)

        # Warm up handler & socket before measuring peak allocation delta.
        conn.request("GET", "/api/health")
        conn.getresponse().read()

        gc.collect()
        was_tracing = tracemalloc.is_tracing()
        if not was_tracing:
            tracemalloc.start()
        try:
            tracemalloc.reset_peak()
            before_current, _ = tracemalloc.get_traced_memory()
            conn.request("GET", "/library/synth-song-01/big.pdf")
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            self.assertIsNone(resp.getheader("Content-Encoding"))
            self.assertEqual(int(resp.getheader("Content-Length") or "0"), target_size)

            received_hash = hashlib.sha256()
            received_bytes = 0
            while True:
                piece = resp.read(65536)
                if not piece:
                    break
                received_hash.update(piece)
                received_bytes += len(piece)
            _, peak_memory = tracemalloc.get_traced_memory()
        finally:
            if not was_tracing:
                tracemalloc.stop()

        peak_delta = peak_memory - before_current
        self.assertEqual(received_bytes, target_size)
        self.assertEqual(received_hash.hexdigest(), expected_hash.hexdigest())
        self.assertLess(
            peak_delta,
            2 * 1024 * 1024,
            f"streaming 30 MB PDF exceeded 2 MB peak delta: {peak_delta:,} bytes",
        )

    def test_mid_stream_client_disconnect_produces_zero_tracebacks_and_server_stays_healthy(self) -> None:
        big_pdf = self.fixture.library / "synth-song-01" / "disconnect.pdf"
        block = b"%PDF-1.4\n" + (b"X" * 65527)
        with big_pdf.open("wb") as handle:
            for _ in range(128):  # 8 MB so server is actively streaming when reset occurs
                handle.write(block)
        big_audio = self.fixture.site / "audio" / "disconnect.m4a"
        audio_block = b"\x00\x00\x00\x1cftypM4A " + (b"\x01\x02\x03\x04" * 16381)
        with big_audio.open("wb") as handle:
            for _ in range(128):  # 8 MB static file
                handle.write(audio_block)

        captured_stderr = io.StringIO()
        linger_fmt = "HH" if os.name == "nt" else "ii"
        with contextlib.redirect_stderr(captured_stderr):
            for path, body_target in (
                ("/library/synth-song-01/disconnect.pdf", 0),
                ("/library/synth-song-01/disconnect.pdf", 65536),
                ("/audio/disconnect.m4a", 65536),
            ):
                raw_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                raw_sock.settimeout(5.0)
                raw_sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8192)
                raw_sock.connect(("127.0.0.1", self.fixture.port))
                raw_sock.sendall(
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{self.fixture.port}\r\n\r\n".encode("ascii")
                )
                received = b""
                while b"\r\n\r\n" not in received:
                    chunk = raw_sock.recv(4096)
                    if not chunk:
                        break
                    received += chunk
                body_seen = len(received.split(b"\r\n\r\n", 1)[1]) if b"\r\n\r\n" in received else 0
                while body_seen < body_target:
                    chunk = raw_sock.recv(8192)
                    if not chunk:
                        break
                    body_seen += len(chunk)
                raw_sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack(linger_fmt, 1, 0))
                raw_sock.close()

            # Also reset an idle Keep-Alive connection after one completed request.
            idle_sock = socket.create_connection(("127.0.0.1", self.fixture.port), timeout=5.0)
            idle_sock.sendall(
                f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{self.fixture.port}\r\n\r\n".encode("ascii")
            )
            idle_sock.recv(4096)
            idle_sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack(linger_fmt, 1, 0))
            idle_sock.close()

            time.sleep(0.25)

        stderr_text = captured_stderr.getvalue()
        self.assertNotIn("Traceback", stderr_text)
        self.assertNotIn("ConnectionResetError", stderr_text)
        self.assertNotIn("BrokenPipeError", stderr_text)
        self.assertNotIn("ConnectionAbortedError", stderr_text)

        # Follow-up normal request still succeeds cleanly.
        conn = self.fixture.connection()
        self.addCleanup(conn.close)
        conn.request("GET", "/api/health")
        resp = conn.getresponse()
        payload = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(resp.status, 200)
        self.assertTrue(payload["ok"])

    def test_static_cached_tiers_support_304_multi_etag_directory_redirect_and_head_api(self) -> None:
        conn = self.fixture.connection()
        self.addCleanup(conn.close)

        for path, expected_cc, expect_vary in (
            ("/chunks/chunk-ABC.js", "private, max-age=31536000, immutable", True),
            ("/audio/clarinet-sprite.m4a", "private, max-age=86400", False),
            ("/pdf.worker.min.mjs", "private, max-age=86400", True),
            ("/pdfjs/wasm/jbig2.wasm", "private, max-age=86400", False),
        ):
            with self.subTest(static_304=path):
                conn.request("GET", path, headers={"Accept-Encoding": "gzip"})
                r1 = conn.getresponse()
                r1.read()
                self.assertEqual(r1.status, 200)
                etag = r1.getheader("ETag")
                self.assertTrue(etag)
                # Multi-ETag list + weak/strong matching over live HTTP.
                conn.request(
                    "GET",
                    path,
                    headers={"Accept-Encoding": "gzip", "If-None-Match": f'"stale", {etag}, "other"'},
                )
                r2 = conn.getresponse()
                self.assertEqual(r2.status, 304)
                self.assertEqual(r2.read(), b"")
                self.assertEqual(r2.getheader("Content-Length"), "0")
                self.assertEqual(r2.getheader("Cache-Control"), expected_cc)
                self.assertEqual(r2.getheader("ETag"), etag)
                self._assert_security_headers(r2)
                if expect_vary:
                    self.assertEqual(r2.getheader("Vary"), "Accept-Encoding")
                else:
                    self.assertIsNone(r2.getheader("Vary"))

        # Directory redirect sends Content-Length: 0 and keeps Keep-Alive open; bare directory returns 404.
        sock_before = conn.sock
        conn.request("GET", "/chunks")
        r_redir = conn.getresponse()
        self.assertEqual(r_redir.status, 301)
        self.assertEqual(r_redir.read(), b"")
        self.assertEqual(r_redir.getheader("Location"), "/chunks/")
        self.assertEqual(r_redir.getheader("Content-Length"), "0")
        self.assertEqual(r_redir.getheader("Cache-Control"), "no-store")
        self.assertIs(conn.sock, sock_before)

        conn.request("GET", "///chunks?v=1")
        r_redir_norm = conn.getresponse()
        self.assertEqual(r_redir_norm.status, 301)
        self.assertEqual(r_redir_norm.read(), b"")
        self.assertEqual(r_redir_norm.getheader("Location"), "/chunks/?v=1")
        self.assertEqual(r_redir_norm.getheader("Content-Length"), "0")
        self.assertEqual(r_redir_norm.getheader("Cache-Control"), "no-store")
        self.assertIs(conn.sock, sock_before)

        conn.request("GET", "/chunks/")
        r_dir = conn.getresponse()
        r_dir.read()
        self.assertEqual(r_dir.status, 404)
        self.assertEqual(r_dir.getheader("Cache-Control"), "no-store")
        self.assertIs(conn.sock, sock_before)

        # HEAD /api/songs matches GET /api/songs headers with empty body.
        conn.request("GET", "/api/songs", headers={"Accept-Encoding": "gzip"})
        r_get_api = conn.getresponse()
        get_api_body = r_get_api.read()
        conn.request("HEAD", "/api/songs", headers={"Accept-Encoding": "gzip"})
        r_head_api = conn.getresponse()
        head_api_body = r_head_api.read()
        self.assertEqual(r_head_api.status, 200)
        self.assertEqual(head_api_body, b"")
        self.assertEqual(r_head_api.getheader("Content-Encoding"), r_get_api.getheader("Content-Encoding"))
        self.assertEqual(r_head_api.getheader("Content-Length"), str(len(get_api_body)))
        self.assertEqual(r_head_api.getheader("Cache-Control"), "no-store")
        self.assertEqual(r_head_api.getheader("Vary"), "Accept-Encoding")

    def test_pdf_upload_does_not_allocate_the_upload_limit_for_a_small_file(self) -> None:
        boundary = "synthetic-boundary"
        body = (b'--synthetic-boundary\r\nContent-Disposition: form-data; name="part"; filename="synthetic.pdf"\r\nContent-Type: application/pdf\r\n\r\n' + b'%PDF-' + b'x' * 165000 + b'\r\n--synthetic-boundary--\r\n')
        conn = self.fixture.connection()
        self.addCleanup(conn.close)
        gc.collect()
        tracemalloc.start()
        try:
            conn.request("POST", "/api/import", body, {"Content-Type": "multipart/form-data; boundary=" + boundary})
            response = conn.getresponse()
            response.read()
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(response.status, 400)
        self.assertLess(peak, 8 * 1024 * 1024, f"peak allocation: {peak}")

    def test_background_upload_does_not_allocate_the_upload_limit_for_a_small_file(self) -> None:
        body = (b'--synthetic-boundary\r\nContent-Disposition: form-data; name="background"; filename="synthetic.musicxml"\r\nContent-Type: application/xml\r\n\r\n' + b'x' * 165000 + b'\r\n--synthetic-boundary--\r\n')
        conn = self.fixture.connection()
        self.addCleanup(conn.close)
        gc.collect()
        tracemalloc.start()
        try:
            conn.request("POST", "/api/songs/synth-song-01/import-background", body, {"Content-Type": "multipart/form-data; boundary=synthetic-boundary"})
            response = conn.getresponse()
            response.read()
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(response.status, 400)
        self.assertLess(peak, 8 * 1024 * 1024, f"peak allocation: {peak}")

    def test_path_traversal_and_early_post_rejection_enforce_security_boundaries(self) -> None:
        (self.fixture.root / "outside-secret.txt").write_bytes(b"outside")
        for traversal in (
            "/library/../outside-secret.txt",
            "/library/%2e%2e/outside-secret.txt",
            "/../outside-secret.txt",
            "/chunks/../app.js",
        ):
            with self.subTest(traversal=traversal):
                conn = self.fixture.connection()
                try:
                    conn.request("GET", traversal)
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertIn(resp.status, (400, 404))
                    self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                    self.assertIsNone(resp.getheader("ETag"))
                    self.assertNotIn(b"outside", body)
                finally:
                    conn.close()

        # Early-rejected POST with unread body sends Connection: close to prevent Keep-Alive desync.
        class LanHandler(server.PracticeHandler):
            def setup(self) -> None:
                super().setup()
                self.client_address = ("192.168.0.88", self.client_address[1])
                self.connection = _SocketEndpointProxy(self.connection, "192.168.0.10")

        lan_fixture = _LoopbackServerFixture(handler_cls=LanHandler)
        self.addCleanup(lan_fixture.stop)
        lan_fixture.start()
        lan_conn = lan_fixture.connection()
        self.addCleanup(lan_conn.close)
        lan_conn.request(
            "POST",
            "/api/import",
            body=b"unread-upload-payload" * 100,
            headers={"Host": f"192.168.0.10:{lan_fixture.port}", "Content-Type": "application/octet-stream"},
        )
        post_resp = lan_conn.getresponse()
        post_resp.read()
        self.assertEqual(post_resp.status, 403)
        self.assertEqual(post_resp.getheader("Cache-Control"), "no-store")
        self.assertEqual((post_resp.getheader("Connection") or "").lower(), "close")


    def test_range_requests_on_library_pdf_support_206_416_head_precedence_and_streaming(self) -> None:
        pdf_bytes = b"%PDF-1.4\n" + (b"0123456789ABCDEF" * 64)
        total = len(pdf_bytes)
        pdf_file = self.fixture.library / "synth-song-01" / "range-test.pdf"
        pdf_file.write_bytes(pdf_bytes)
        url = "/library/synth-song-01/range-test.pdf"

        conn = self.fixture.connection()
        self.addCleanup(conn.close)

        # Full GET advertises Accept-Ranges: bytes.
        conn.request("GET", url)
        r_full = conn.getresponse()
        body_full = r_full.read()
        self.assertEqual(r_full.status, 200)
        self.assertEqual(r_full.getheader("Accept-Ranges"), "bytes")
        self.assertEqual(int(r_full.getheader("Content-Length") or "0"), total)
        self.assertEqual(body_full, pdf_bytes)
        etag = r_full.getheader("ETag")
        self.assertTrue(etag)
        sock = conn.sock

        # HEAD ignores Range and returns full Content-Length with empty body.
        conn.request("HEAD", url, headers={"Range": "bytes=0-9"})
        r_head = conn.getresponse()
        self.assertEqual(r_head.status, 200)
        self.assertEqual(r_head.read(), b"")
        self.assertEqual(r_head.getheader("Accept-Ranges"), "bytes")
        self.assertEqual(int(r_head.getheader("Content-Length") or "0"), total)
        self.assertIs(conn.sock, sock)

        # Valid closed, suffix, open-ended, and clamped ranges return 206.
        for header, start, end in (
            ("bytes=0-9", 0, 9),
            ("bytes=-10", total - 10, total - 1),
            ("bytes=10-", 10, total - 1),
            ("bytes=0-99999999", 0, total - 1),
        ):
            with self.subTest(range_header=header):
                conn.request("GET", url, headers={"Range": header})
                resp = conn.getresponse()
                data = resp.read()
                self.assertEqual(resp.status, 206)
                self.assertEqual(resp.getheader("Accept-Ranges"), "bytes")
                self.assertEqual(resp.getheader("Content-Range"), f"bytes {start}-{end}/{total}")
                self.assertEqual(resp.getheader("Content-Length"), str(end - start + 1))
                self.assertEqual(resp.getheader("Cache-Control"), "private, no-cache")
                self.assertEqual(resp.getheader("ETag"), etag)
                self.assertEqual(data, pdf_bytes[start : end + 1])
                self.assertIs(conn.sock, sock)

        # Invalid ranges return 416 with Content-Range: bytes */total and preserve Keep-Alive.
        for header in ("bytes=10-5", f"bytes={total}-", "bytes=-0", "bytes=garbage"):
            with self.subTest(invalid_range=header):
                conn.request("GET", url, headers={"Range": header})
                resp = conn.getresponse()
                self.assertEqual(resp.status, 416)
                self.assertEqual(resp.read(), b"")
                self.assertEqual(resp.getheader("Accept-Ranges"), "bytes")
                self.assertEqual(resp.getheader("Content-Range"), f"bytes */{total}")
                self.assertEqual(resp.getheader("Content-Length"), "0")
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                self.assertIs(conn.sock, sock)

        # Unknown unit, garbage, multi-range, and If-Range (weak ETag) return full 200.
        for headers in (
            {"Range": "items=0-5"},
            {"Range": "garbage"},
            {"Range": "bytes=0-4, 10-14"},
            {"Range": "bytes=0-9", "If-Range": '"anything"'},
        ):
            with self.subTest(ignored_range=headers):
                conn.request("GET", url, headers=headers)
                resp = conn.getresponse()
                data = resp.read()
                self.assertEqual(resp.status, 200)
                self.assertEqual(data, pdf_bytes)
                self.assertIs(conn.sock, sock)

        # Matching If-None-Match takes precedence over Range (RFC 9110 §13.2.2).
        conn.request("GET", url, headers={"Range": "bytes=0-9", "If-None-Match": etag})
        r304 = conn.getresponse()
        self.assertEqual(r304.status, 304)
        self.assertEqual(r304.read(), b"")
        self.assertIs(conn.sock, sock)

        # Streaming a small range slice of a large file stays bounded in memory.
        big_pdf = self.fixture.library / "synth-song-01" / "range-big.pdf"
        block = b"%PDF-1.4\n" + (b"Z" * 65527)
        with big_pdf.open("wb") as handle:
            for _ in range(160):  # 10 MB
                handle.write(block)
        gc.collect()
        was_tracing = tracemalloc.is_tracing()
        if not was_tracing:
            tracemalloc.start()
        try:
            tracemalloc.reset_peak()
            before_current, _ = tracemalloc.get_traced_memory()
            conn.request("GET", "/library/synth-song-01/range-big.pdf", headers={"Range": "bytes=1048576-1048639"})
            r_slice = conn.getresponse()
            slice_data = r_slice.read()
            _, peak_memory = tracemalloc.get_traced_memory()
        finally:
            if not was_tracing:
                tracemalloc.stop()
        self.assertEqual(r_slice.status, 206)
        self.assertEqual(len(slice_data), 64)
        self.assertLess(peak_memory - before_current, 1024 * 1024)


class SecurityBoundaryTransportTests(unittest.TestCase):
    def test_tailscale_verification_is_not_cached_on_reused_keep_alive_connection(self) -> None:
        daemon_state = {
            "status": {
                "BackendState": "Running",
                "TailscaleIPs": ["100.70.0.1"],
                "Self": {"DNSName": "practice.example.ts.net."},
            },
            "whois": {
                "Node": {"Addresses": ["100.70.0.2/32"]},
            },
        }
        calls: list[tuple[str, ...]] = []

        def fake_tailscale(*args: str) -> dict[str, Any]:
            calls.append(args)
            return daemon_state["status"] if args[0] == "status" else daemon_state["whois"]

        class TailscaleSimulatedHandler(server.PracticeHandler):
            def setup(self) -> None:
                super().setup()
                self.client_address = ("100.70.0.2", self.client_address[1])
                self.connection = _SocketEndpointProxy(self.connection, "100.70.0.1")

        fixture = _LoopbackServerFixture(handler_cls=TailscaleSimulatedHandler)
        self.addCleanup(fixture.stop)
        song_dir = fixture.library / "ts-song"
        song_dir.mkdir(parents=True)
        (song_dir / "part.musicxml").write_bytes(build_synthetic_musicxml(2048))

        with mock.patch.object(server, "tailscale_json", side_effect=fake_tailscale):
            fixture.start()
            conn = fixture.connection()
            self.addCleanup(conn.close)
            host = f"practice.example.ts.net:{fixture.port}"

            # Request 1: verified Tailscale peer gets 200 + ETag.
            conn.request("GET", "/library/ts-song/part.musicxml", headers={"Host": host, "Accept-Encoding": "gzip"})
            r1 = conn.getresponse()
            r1.read()
            self.assertEqual(r1.status, 200)
            etag = r1.getheader("ETag")
            self.assertTrue(etag)
            sock1 = conn.sock
            calls_after_1 = len(calls)
            self.assertGreaterEqual(calls_after_1, 2)

            # Request 2 on SAME Keep-Alive socket: re-verifies Tailscale and returns 304.
            conn.request(
                "GET",
                "/library/ts-song/part.musicxml",
                headers={"Host": host, "Accept-Encoding": "gzip", "If-None-Match": etag},
            )
            r2 = conn.getresponse()
            self.assertEqual(r2.status, 304)
            self.assertEqual(r2.read(), b"")
            self.assertIs(conn.sock, sock1)
            calls_after_2 = len(calls)
            self.assertGreater(calls_after_2, calls_after_1)

            # Daemon stops: Request 3 on SAME socket MUST NOT use any cache or return 304.
            daemon_state["status"] = {}
            conn.request(
                "GET",
                "/library/ts-song/part.musicxml",
                headers={"Host": host, "Accept-Encoding": "gzip", "If-None-Match": etag},
            )
            r3 = conn.getresponse()
            r3.read()
            self.assertEqual(r3.status, 403)
            self.assertEqual(r3.getheader("Cache-Control"), "no-store")
            self.assertIsNone(r3.getheader("ETag"))
            self.assertGreater(len(calls), calls_after_2)

    def test_unpaired_lan_client_never_gets_304_or_etag_for_library(self) -> None:
        class LanSimulatedHandler(server.PracticeHandler):
            def setup(self) -> None:
                super().setup()
                self.client_address = ("192.168.0.88", self.client_address[1])
                self.connection = _SocketEndpointProxy(self.connection, "192.168.0.10")

        fixture = _LoopbackServerFixture(handler_cls=LanSimulatedHandler)
        self.addCleanup(fixture.stop)
        song_dir = fixture.library / "private-song"
        song_dir.mkdir(parents=True)
        asset = song_dir / "score.musicxml"
        asset.write_bytes(build_synthetic_musicxml(2048))
        real_etag = server.build_file_etag(asset.stat(), gzipped=False)
        fixture.start()

        conn = fixture.connection()
        self.addCleanup(conn.close)
        host = f"192.168.0.10:{fixture.port}"

        for method in ("GET", "HEAD"):
            for path, inm in (
                ("/library/private-song/score.musicxml", "*"),
                ("/library/private-song/score.musicxml", real_etag),
                ("/library/private-song/nonexistent.musicxml", "*"),
            ):
                with self.subTest(method=method, path=path, inm=inm):
                    conn.request(method, path, headers={"Host": host, "If-None-Match": inm})
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 401)
                    self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                    self.assertIsNone(resp.getheader("ETag"))
                    if method == "HEAD":
                        self.assertEqual(body, b"")

        # Unpaired LAN client sending Range never gets 206 or 416.
        conn.request(
            "GET",
            "/library/private-song/score.musicxml",
            headers={"Host": host, "Range": "bytes=0-9"},
        )
        range_resp = conn.getresponse()
        range_resp.read()
        self.assertEqual(range_resp.status, 401)
        self.assertIsNone(range_resp.getheader("Content-Range"))

    def test_unknown_static_paths_return_chinese_404_page_with_headers(self) -> None:
        fixture = _LoopbackServerFixture()
        self.addCleanup(fixture.stop)
        (fixture.site / "index.html").write_text("<!doctype html><title>CueScore</title>", encoding="utf-8")
        fixture.start()

        conn = fixture.connection()
        self.addCleanup(conn.close)

        for path in ("/songs/does-not-exist", "/nope/deep", "/missing/dir/"):
            with self.subTest(path=path):
                conn.request("GET", path)
                resp = conn.getresponse()
                body = resp.read()
                text = body.decode("utf-8")
                self.assertEqual(resp.status, 404)
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                self.assertIsNone(resp.getheader("ETag"))
                self.assertEqual(int(resp.getheader("Content-Length") or "-1"), len(body))
                self.assertIn("text/html", resp.getheader("Content-Type") or "")
                self.assertIn('href="/"', text)
                self.assertIn("回曲庫", text)
                self.assertIn("找不到這個頁面", text)
                self.assertIsNotNone(resp.getheader("X-Content-Type-Options"))
                self.assertNotEqual((resp.getheader("Connection") or "").lower(), "close")

        # Keep-Alive socket remains usable after multiple 404 HTML responses.
        conn.request("GET", "/")
        ok_resp = conn.getresponse()
        ok_resp.read()
        self.assertEqual(ok_resp.status, 200)

    def test_note_geometry_measure_map_supports_etag_and_304(self) -> None:
        fixture = _LoopbackServerFixture()
        self.addCleanup(fixture.stop)
        song_dir = fixture.library / "synth-geom-01"
        song_dir.mkdir(parents=True)
        (song_dir / "measure-map.json").write_text(
            json.dumps({"source": "pdf-vector-v1", "pages": [1], "measures": []}),
            encoding="utf-8",
        )
        enriched_payload = {
            "source": "pdf-vector-v1",
            "pages": [1],
            "measures": [{"sequenceIndex": 0, "pageIndex": 0, "rect": [0, 0, 1, 1], "noteStops": [0.1, 0.5]}],
        }
        fixture.start()
        conn = fixture.connection()
        self.addCleanup(conn.close)

        with mock.patch.object(server, "map_with_note_geometry", return_value=enriched_payload):
            path = "/library/synth-geom-01/measure-map.json"
            conn.request("GET", path, headers={"X-CueScore-Note-Geometry": "1"})
            first = conn.getresponse()
            body = first.read()
            self.assertEqual(first.status, 200)
            self.assertEqual(first.getheader("Cache-Control"), "private, no-cache")
            vary = first.getheader("Vary") or ""
            self.assertIn("X-CueScore-Note-Geometry", vary)
            etag = first.getheader("ETag")
            self.assertTrue(etag and etag.startswith('W/"geom-'), f"unexpected ETag: {etag!r}")
            self.assertEqual(json.loads(body.decode("utf-8")), enriched_payload)

            conn.request(
                "GET",
                path,
                headers={"X-CueScore-Note-Geometry": "1", "If-None-Match": etag},
            )
            second = conn.getresponse()
            second_body = second.read()
            self.assertEqual(second.status, 304)
            self.assertEqual(second_body, b"")
            self.assertEqual(second.getheader("ETag"), etag)
            self.assertEqual(second.getheader("Cache-Control"), "private, no-cache")
            self.assertIn("X-CueScore-Note-Geometry", second.getheader("Vary") or "")

            conn.request(
                "GET",
                path,
                headers={"X-CueScore-Note-Geometry": "1", "If-None-Match": '"stale-etag"'},
            )
            third = conn.getresponse()
            third_body = third.read()
            self.assertEqual(third.status, 200)
            self.assertEqual(json.loads(third_body.decode("utf-8")), enriched_payload)


if __name__ == "__main__":
    unittest.main()
