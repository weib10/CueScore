#!/usr/bin/env python3
from __future__ import annotations

import atexit
import importlib.util
import io
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-youtube-")
atexit.register(TEST_ROOT.cleanup)
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


def write_manifest(song_id: str, *, total_music_xml: str | None = None) -> None:
    project = server.LIBRARY / song_id
    project.mkdir(parents=True, exist_ok=True)
    value = {
        "id": song_id,
        "title": song_id,
        "createdAt": "2026-01-01T00:00:00+00:00",
        "status": "confirmed",
        "musicXml": "clarinet3.musicxml",
        "pageUrls": [],
    }
    if total_music_xml:
        value["totalMusicXml"] = total_music_xml
    (project / "manifest.json").write_text(json.dumps(value), encoding="utf-8")


class TailscaleAccessTests(unittest.TestCase):
    def setUp(self) -> None:
        self.status = {
            "BackendState": "Running",
            "TailscaleIPs": ["100.70.0.1", "fd7a:115c:a1e0::1"],
            "Self": {"DNSName": "practice.example.ts.net."},
        }
        # The daemon serializes MachineAuthorized for our own node and omits it
        # for peers, so this is the reply a real iPad on the tailnet produces.
        self.identity = {"Node": {
            "Addresses": ["100.70.0.2/32", "fd7a:115c:a1e0::2/128"],
        }}
        patcher = mock.patch.object(server, "tailscale_json", side_effect=self.daemon_response)
        self.query = patcher.start()
        self.addCleanup(patcher.stop)

    def daemon_response(self, command: str, *arguments: str) -> dict:
        return self.status if command == "status" else self.identity

    def handler(self, path: str = "/api/songs", *, peer: str = "100.70.0.2",
                local: str = "100.70.0.1", host: str = "practice.example.ts.net:3000"):
        handler = object.__new__(server.PracticeHandler)
        handler.path = path
        handler.client_address = (peer, 54321)
        handler.connection = mock.Mock()
        handler.connection.getsockname.return_value = (local, 3000)
        handler.headers = {"Host": host}
        handler.wfile = io.BytesIO()
        handler.json_response = mock.Mock()
        handler.send_response = mock.Mock()
        handler.send_error = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        return handler

    def test_verified_peer_can_read_and_write_without_pairing_or_local_mac_privileges(self) -> None:
        with mock.patch.object(server, "library_access_token") as access_token, \
             mock.patch.object(server, "list_songs", return_value=([], None)), \
             mock.patch.object(server, "load_youtube_library", return_value={}), \
             mock.patch.object(server, "homr_installation_status", return_value=(True, "shared")):
            for path in ("/api/health", "/api/songs"):
                with self.subTest(path=path):
                    handler = self.handler(path)
                    handler.do_GET()
                    response = handler.json_response.call_args.args[0]
                    self.assertTrue(response["canWrite"])
                    self.assertFalse(response["canControlHost"])
                    self.assertIsNone(response["pairingCode"])
                    if path == "/api/health":
                        self.assertTrue(response["authorized"])
                        self.assertFalse(response["pairingRequired"])
            handler = self.handler("/api/import")
            handler.handle_import = mock.Mock()
            handler.do_POST()
            handler.handle_import.assert_called_once_with()
            access_token.assert_not_called()

    def test_verified_peer_can_download_a_private_asset_without_a_cookie(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-tailnet-") as directory, \
             mock.patch.object(server, "LIBRARY", Path(directory)):
            Path(directory, "synthetic.txt").write_bytes(b"synthetic asset")
            handler = self.handler("/library/synthetic.txt")
            handler.do_GET()
            handler.send_response.assert_called_once_with(200)
            self.assertEqual(handler.wfile.getvalue(), b"synthetic asset")

    def test_both_socket_endpoints_must_be_verified_not_just_in_the_ip_range(self) -> None:
        for peer, local, expected in (
            ("100.70.0.2", "100.70.0.1", True),
            ("::ffff:100.70.0.2", "::ffff:100.70.0.1", True),
            ("fd7a:115c:a1e0::2", "fd7a:115c:a1e0::1", True),
            ("100.70.0.99", "100.70.0.1", False),
            ("100.70.0.2", "100.70.0.99", False),
            ("100.70.0.2", "192.168.0.10", False),
            ("192.168.0.88", "100.70.0.1", False),
            ("127.0.0.1", "127.0.0.1", False),
            ("8.8.8.8", "100.70.0.1", False),
            ("invalid", "100.70.0.1", False),
        ):
            with self.subTest(peer=peer, local=local):
                self.assertEqual(bool(server.verified_tailscale_hosts(peer, local)), expected)

    def test_a_peer_is_accepted_whether_or_not_the_daemon_states_approval(self) -> None:
        # Only an explicit denial withholds approval: WhoIs answers at all only
        # for nodes the coordination server put in this Mac's netmap.
        for node in (
            {"Addresses": ["100.70.0.2/32"]},
            {"MachineAuthorized": True, "Addresses": ["100.70.0.2/32"]},
            {"Expired": False, "Addresses": ["100.70.0.2/32"]},
        ):
            with self.subTest(node=node):
                self.identity = {"Node": node}
                self.assertTrue(server.verified_tailscale_hosts("100.70.0.2", "100.70.0.1"))

    def test_unknown_unapproved_expired_or_malformed_peers_are_denied(self) -> None:
        for node in (
            None, [], {},
            {"MachineAuthorized": False, "Addresses": ["100.70.0.2/32"]},
            {"MachineAuthorized": "true", "Addresses": ["100.70.0.2/32"]},
            {"MachineAuthorized": None, "Addresses": ["100.70.0.2/32"]},
            {"MachineAuthorized": True, "Expired": True, "Addresses": ["100.70.0.2/32"]},
            {"Expired": True, "Addresses": ["100.70.0.2/32"]},
            {"Addresses": ["100.70.0.0/24"]},
            {"Addresses": "100.70.0.2/32"},
            {"Addresses": ["broken"]},
            {"AllowedIPs": ["100.70.0.2/32"]},
        ):
            with self.subTest(node=node):
                self.identity = {"Node": node}
                handler = self.handler("/api/import")
                handler.handle_import = mock.Mock()
                handler.do_POST()
                handler.handle_import.assert_not_called()
                self.assertEqual(handler.json_response.call_args.args[1], 403)

    def test_stopped_or_invalid_local_daemon_cannot_grant_access(self) -> None:
        running = self.status
        for status in (
            {}, {**running, "BackendState": "Stopped"},
            {**running, "BackendState": "NeedsLogin"},
            {**running, "Self": None},
            {**running, "Self": {"Expired": True}},
            {**running, "TailscaleIPs": None},
            {**running, "TailscaleIPs": ["invalid"]},
        ):
            with self.subTest(status=status):
                self.status = status
                self.assertFalse(server.verified_tailscale_hosts("100.70.0.2", "100.70.0.1"))

    def test_authentication_is_rechecked_on_reused_connections(self) -> None:
        handler = self.handler()
        self.assertTrue(handler.require_private_request_target())
        self.assertTrue(handler.has_library_access())
        self.status = {}
        self.assertFalse(handler.require_private_request_target())
        self.assertFalse(handler.has_library_access())

    def test_only_this_nodes_hosts_and_same_origin_requests_are_allowed(self) -> None:
        for host, origin, allowed in (
            ("100.70.0.1:3000", None, True),
            ("[fd7a:115c:a1e0::1]:3000", None, True),
            ("practice.example.ts.net:3000", "http://practice.example.ts.net:3000", True),
            ("other.example.ts.net:3000", None, False),
            ("100.70.0.99:3000", None, False),
            ("public.example:3000", None, False),
            ("localhost", None, False),
            ("localhost:3000", None, False),
            ("127.0.0.1:3000", None, False),
            ("[::1]:3000", None, False),
            ("192.168.0.10:3000", None, False),
            ("practice" + ".local:3000", None, False),
            ("100.70.0.1", None, False),
            ("100.70.0.1:9999", None, False),
            ("evil@100.70.0.1:3000", None, False),
            ("100.70.0.1:3000/x", None, False),
            ("practice.example.ts.net:3000", "https://evil.example", False),
            ("practice.example.ts.net:3000", "http://practice.example.ts.net:3001", False),
            ("practice.example.ts.net:3000", "null", False),
        ):
            with self.subTest(host=host, origin=origin):
                handler = self.handler(host=host)
                if origin is not None:
                    handler.headers["Origin"] = origin
                self.assertEqual(handler.require_private_request_target(), allowed)

    def test_unverified_tailscale_peer_cannot_bypass_with_localhost_host(self) -> None:
        self.status = {}
        handler = self.handler(host="localhost:3000")
        self.assertFalse(handler.require_private_request_target())
        self.assertEqual(handler.json_response.call_args.args[1], 403)

    def test_lan_and_loopback_host_checks_match_socket_endpoint(self) -> None:
        mdns = server._local_mdns_hostname()
        for host, allowed in (
            ("192.168.0.10:3000", True),
            ("localhost:3000", False),
            ("127.0.0.1:3000", False),
            ("[::1]:3000", False),
            ("192.168.0.99:3000", False),
            ("other" + ".local:3000", False),
            ("192.168.0.10:9999", False),
            ("192.168.0.10", False),
            ("evil@192.168.0.10:3000", False),
        ):
            with self.subTest(lan_host=host):
                handler = self.handler(peer="192.168.0.88", local="192.168.0.10", host=host)
                self.assertEqual(handler.require_private_request_target(), allowed)
        if mdns:
            handler = self.handler(peer="192.168.0.88", local="192.168.0.10", host=f"{mdns}:3000")
            self.assertTrue(handler.require_private_request_target())

        for host, allowed in (
            ("127.0.0.1:3000", True),
            ("localhost:3000", True),
            ("[::1]:3000", True),
            ("127.0.0.1:3103", True),
            ("localhost:3103", True),
            ("192.168.0.10:3000", False),
            ("evil.example:3000", False),
            ("127.0.0.1:3000, 127.0.0.1:3000", False),
        ):
            with self.subTest(loopback_host=host):
                handler = self.handler(peer="127.0.0.1", local="127.0.0.1", host=host)
                self.assertEqual(handler.require_private_request_target(), allowed)

    def test_forwarded_identity_and_host_headers_do_not_bypass_wifi_pairing(self) -> None:
        handler = self.handler(peer="192.168.0.88", local="192.168.0.10", host="192.168.0.10:3000")
        handler.headers.update({
            "X-Forwarded-For": "100.70.0.2",
            "X-Forwarded-Host": "practice.example.ts.net",
            "Tailscale-User-Login": "synthetic@example.com",
        })
        handler.do_GET()
        self.assertEqual(handler.json_response.call_args.args[1], 401)
        self.assertTrue(handler.json_response.call_args.args[0]["pairingRequired"])
        self.query.assert_not_called()
        handler.headers["Host"] = "practice.example.ts.net:3000"
        self.assertFalse(handler.require_private_request_target())

    def test_unverified_tailnet_addresses_cannot_fall_back_to_wifi_cookies_or_codes(self) -> None:
        with mock.patch.object(server, "library_access_token", return_value="synthetic-session"), \
             mock.patch.object(server, "PAIRING_CODE", "123456"):
            for address in ("100.70.0.2", "fd7a:115c:a1e0::2"):
                self.assertFalse(server.client_has_library_access(address, f"{server.ACCESS_COOKIE_NAME}=synthetic-session"))
                self.assertFalse(server.pairing_code_is_valid(address, "123456"))
                self.assertFalse(server.request_host_is_private(address))


class TailscaleCliTests(unittest.TestCase):
    def test_windows_service_daemon_verifies_both_connection_endpoints(self) -> None:
        def query(command, **kwargs):
            if command[0] != server.TAILSCALE_CLI_CANDIDATES[0]:
                return mock.Mock(stdout='{"BackendState":"NeedsLogin"}')
            if "status" in command:
                return mock.Mock(stdout=json.dumps({
                    "BackendState": "Running", "TailscaleIPs": ["100.70.0.1"],
                    "Self": {"DNSName": "practice.example.ts.net."},
                }))
            return mock.Mock(stdout=json.dumps({"Node": {
                "MachineAuthorized": True, "Addresses": ["100.70.0.2/32"],
            }}))

        with mock.patch.object(server.os, "access", return_value=True), \
             mock.patch.object(server.subprocess, "run", side_effect=query) as run:
            handler = TailscaleAccessTests().handler()
            self.assertTrue(handler.require_private_request_target())
            self.assertTrue(handler.has_library_access())
            self.assertEqual(run.call_count, 2)
            for call in run.call_args_list:
                self.assertEqual(call.args[0][0], server.TAILSCALE_CLI_CANDIDATES[0])

    def test_cli_uses_a_bounded_local_command_and_fails_closed(self) -> None:
        with mock.patch.object(server.os, "access", return_value=True), \
             mock.patch.object(server.subprocess, "run") as run:
            run.return_value.stdout = '{"BackendState":"Running"}'
            self.assertEqual(server.tailscale_json("status", "--json", "--peers=false"), {"BackendState": "Running"})
            run.assert_called_once_with(
                [server.TAILSCALE_CLI_CANDIDATES[0], "status", "--json", "--peers=false"],
                capture_output=True, text=True, timeout=2, check=True,
            )
            for output in ("not json", "[]", "null"):
                run.return_value.stdout = output
                self.assertEqual(server.tailscale_json("status", "--json"), {})
            for error in (OSError(), server.subprocess.TimeoutExpired("tailscale", 2),
                          server.subprocess.CalledProcessError(1, "tailscale")):
                run.side_effect = error
                self.assertEqual(server.tailscale_json("status", "--json"), {})
        with mock.patch.object(server.os, "access", return_value=False), \
             mock.patch.object(server.subprocess, "run") as run:
            self.assertEqual(server.tailscale_json("status", "--json"), {})
            run.assert_not_called()

    def test_system_daemon_failure_never_falls_back_to_another_gui_identity(self) -> None:
        with mock.patch.object(server.os, "access", return_value=True), \
             mock.patch.object(server.subprocess, "run", side_effect=OSError()) as run:
            self.assertEqual(server.tailscale_json("status", "--json"), {})
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0][0], server.TAILSCALE_CLI_CANDIDATES[0])

    def test_windows_install_uses_program_files_cli(self) -> None:
        gui = server.TAILSCALE_CLI_CANDIDATES[0]
        with mock.patch.object(server.os, "access", side_effect=lambda path, mode: path == gui), \
             mock.patch.object(server.subprocess, "run", return_value=mock.Mock(stdout='{"BackendState":"Running"}')) as run:
            self.assertEqual(server.tailscale_json("status", "--json"), {"BackendState": "Running"})
            self.assertEqual(run.call_args.args[0], [gui, "status", "--json"])


class YouTubeLibraryTests(unittest.TestCase):
    def setUp(self) -> None:
        server.LIBRARY.mkdir(parents=True, exist_ok=True)
        for child in server.LIBRARY.iterdir():
            if child.is_dir():
                for path in sorted(child.rglob("*"), reverse=True):
                    if path.is_file():
                        path.unlink()
                    elif path.is_dir():
                        path.rmdir()
                child.rmdir()
        server.YOUTUBE_LIBRARY_FILE.unlink(missing_ok=True)
        write_manifest("song-one")

    def test_accepts_video_playlist_and_short_links(self) -> None:
        self.assertEqual(
            server.parse_youtube_url("https://youtu.be/dQw4w9WgXcQ"),
            {"kind": "video", "playlistId": None, "videoId": "dQw4w9WgXcQ"},
        )
        self.assertEqual(
            server.parse_youtube_url("https://www.youtube.com/playlist?list=PLabcdefghij12"),
            {"kind": "playlist", "playlistId": "PLabcdefghij12", "videoId": None},
        )
        self.assertEqual(
            server.parse_youtube_url("https://youtube.com/shorts/dQw4w9WgXcQ"),
            {"kind": "video", "playlistId": None, "videoId": "dQw4w9WgXcQ"},
        )
        with self.assertRaises(ValueError):
            server.parse_youtube_url("https://example.com/watch?v=dQw4w9WgXcQ")

    def test_treats_dynamic_youtube_mix_as_its_selected_video(self) -> None:
        self.assertEqual(
            server.parse_youtube_url(
                "https://www.youtube.com/watch?v=EKbL09u5Mq4&list=RDEKbL09u5Mq4&start_radio=1"
            ),
            {"kind": "video", "playlistId": None, "videoId": "EKbL09u5Mq4"},
        )
        with self.assertRaisesRegex(ValueError, "自動合輯"):
            server.parse_youtube_url("https://www.youtube.com/playlist?list=RDEKbL09u5Mq4")

    def test_migrates_saved_dynamic_mix_without_losing_video_settings(self) -> None:
        migrated = server.normalize_youtube_library({
            "schemaVersion": 1,
            "playlist": {"playlistId": "RDEKbL09u5Mq4"},
            "playlistVideoIds": ["EKbL09u5Mq4"],
            "standaloneVideoIds": [],
            "videos": {
                "EKbL09u5Mq4": {
                    "videoId": "EKbL09u5Mq4",
                    "songId": "song-one",
                    "title": "公開測試曲",
                    "segments": [],
                }
            },
        })

        self.assertIsNone(migrated["playlist"])
        self.assertEqual(migrated["playlistVideoIds"], [])
        self.assertEqual(migrated["standaloneVideoIds"], ["EKbL09u5Mq4"])
        self.assertEqual(migrated["videos"]["EKbL09u5Mq4"]["songId"], "song-one")

    def test_segments_stay_with_video_ids_when_playlist_order_changes(self) -> None:
        video_id = "dQw4w9WgXcQ"
        library = server.configure_youtube_url(f"https://youtu.be/{video_id}", "song-one")
        server.bind_youtube_video(library, video_id, "song-one")
        library["videos"][video_id]["segments"] = [{
            "id": "chorus",
            "name": "副歌",
            "startSeconds": 12.3456,
            "endSeconds": 45.6789,
            "scoreStartOccurrenceId": "play-0008",
            "scoreEndOccurrenceId": "play-0016",
            "confirmed": True,
        }]
        library["playlist"] = {
            "playlistId": "PLabcdefghij12",
            "url": "https://www.youtube.com/playlist?list=PLabcdefghij12",
        }
        library["playlistVideoIds"] = ["M7lc1UVf-VE", video_id]
        server.save_youtube_library(library)

        reordered = server.load_youtube_library()
        reordered["playlistVideoIds"] = [video_id, "M7lc1UVf-VE"]
        server.save_youtube_library(reordered)
        persisted = server.load_youtube_library()

        self.assertEqual(persisted["videos"][video_id]["songId"], "song-one")
        self.assertEqual(persisted["videos"][video_id]["segments"][0]["id"], "chorus")
        self.assertEqual(persisted["videos"][video_id]["segments"][0]["startSeconds"], 12.346)

    def test_adding_a_source_never_auto_pairs_a_video_to_a_song(self) -> None:
        direct_video = "dQw4w9WgXcQ"
        playlist_video = "M7lc1UVf-VE"

        direct = server.configure_youtube_url(f"https://youtu.be/{direct_video}", "song-one")
        playlist = server.configure_youtube_url(
            f"https://www.youtube.com/watch?v={playlist_video}&list=PLabcdefghij12",
            "song-one",
        )

        self.assertIn(direct_video, direct["standaloneVideoIds"])
        self.assertIsNone(direct["videos"][direct_video]["songId"])
        self.assertIsNone(playlist["videos"][playlist_video]["songId"])

    def test_syncing_a_playlist_persists_current_video_title_for_safe_selection(self) -> None:
        library = server.configure_youtube_url("https://www.youtube.com/playlist?list=PLabcdefghij12")

        server.sync_youtube_playlist(
            library,
            ["dQw4w9WgXcQ", "M7lc1UVf-VE"],
            {"M7lc1UVf-VE": "第二首的 YouTube 標題"},
        )

        self.assertEqual(library["playlistVideoIds"], ["dQw4w9WgXcQ", "M7lc1UVf-VE"])
        self.assertEqual(library["videos"]["M7lc1UVf-VE"]["title"], "第二首的 YouTube 標題")
        self.assertIsNone(library["videos"]["M7lc1UVf-VE"]["songId"])

    def test_playlist_sync_preloads_titles_for_every_unlabelled_video(self) -> None:
        library = server.configure_youtube_url("https://www.youtube.com/playlist?list=PLabcdefghij12")
        video_ids = ["dQw4w9WgXcQ", "M7lc1UVf-VE", "a1b2c3d4e5F"]
        server.sync_youtube_playlist(library, video_ids, {video_ids[0]: "Already known"})

        resolved = server.resolve_youtube_titles(
            library,
            fetch_title=lambda video_id: "" if video_id == video_ids[2] else f"Title for {video_id}",
        )

        self.assertEqual(resolved, 1)
        self.assertEqual(library["videos"][video_ids[0]]["title"], "Already known")
        self.assertEqual(library["videos"][video_ids[1]]["title"], f"Title for {video_ids[1]}")
        self.assertTrue(library["videos"][video_ids[2]]["titleUnavailable"])

    def test_private_wifi_clients_must_pair_before_managing_the_shared_library(self) -> None:
        self.assertTrue(server.is_private_network_client("192.168.0.88"))
        self.assertTrue(server.is_private_network_client("10.20.30.40"))
        self.assertTrue(server.is_private_network_client("fd00::42"))
        self.assertFalse(server.is_private_network_client("8.8.8.8"))
        self.assertTrue(server.client_has_library_access("127.0.0.1"))
        self.assertFalse(server.client_has_library_access("192.168.0.88"))

        token = server.library_access_token()
        cookie = f"{server.ACCESS_COOKIE_NAME}={token}"
        self.assertTrue(server.client_has_library_access("192.168.0.88", cookie))
        self.assertFalse(server.client_has_library_access("8.8.8.8", cookie))

    def test_http_host_and_origin_stay_inside_the_private_site(self) -> None:
        for host in (
            "127.0.0.1:3000",
            "localhost:3000",
            "192.168.0.20:3000",
            "[fd00::42]:3000",
            "practice-room" + ".local:3000",
        ):
            self.assertTrue(server.request_host_is_private(host), host)
            self.assertTrue(server.request_origin_is_safe(None, host), host)
            self.assertTrue(server.request_origin_is_safe(f"http://{host}", host), host)

        self.assertFalse(server.request_host_is_private("public.example:3000"))
        self.assertFalse(server.request_origin_is_safe("https://public.example", "127.0.0.1:3000"))
        self.assertFalse(server.request_origin_is_safe("null", "127.0.0.1:3000"))
        self.assertFalse(server.request_origin_is_safe(None, "public.example:3000"))

    @unittest.skipIf(os.name == "nt", "POSIX mode bits or privileged symlink creation; Windows runtime tested separately")
    def test_library_downloads_cannot_follow_symlinks_into_a_sibling_directory(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-library-boundary-") as directory:
            root = Path(directory)
            library = root / "library"
            song = library / "song"
            song.mkdir(parents=True)
            (song / "synthetic.txt").write_bytes(b"inside library")
            outside = root / "library-backup"
            outside.mkdir()
            (outside / "synthetic.txt").write_bytes(b"outside library")
            (library / "shortcut").symlink_to(outside, target_is_directory=True)

            for path, expected_status, expected_body in (
                ("/library/song/synthetic.txt", 200, b"inside library"),
                ("/library/shortcut/synthetic.txt", 404, b""),
            ):
                with self.subTest(path=path), mock.patch.object(server, "LIBRARY", library):
                    handler = object.__new__(server.PracticeHandler)
                    handler.path = path
                    handler.wfile = io.BytesIO()
                    handler.require_private_request_target = mock.Mock(return_value=True)
                    handler.require_library_access = mock.Mock(return_value=True)
                    handler.send_response = mock.Mock()
                    handler.send_error = mock.Mock()
                    handler.send_header = mock.Mock()
                    handler.end_headers = mock.Mock()

                    handler.do_GET()

                    if expected_status == 200:
                        handler.send_response.assert_called_once_with(expected_status)
                        handler.send_error.assert_not_called()
                    else:
                        handler.send_error.assert_called_once_with(expected_status)
                        handler.send_response.assert_not_called()
                    self.assertEqual(handler.wfile.getvalue(), expected_body)

    def test_pairing_code_has_a_per_device_attempt_limit(self) -> None:
        address = "192.168.0.99"
        server.PAIRING_FAILURES.clear()
        with mock.patch.object(server, "PAIRING_CODE", "123456"):
            for attempt in range(server.MAX_PAIRING_FAILURES):
                self.assertFalse(server.pairing_code_is_valid(address, "000000", now=float(attempt)))
            self.assertFalse(server.pairing_code_is_valid(address, "123456", now=10.0))
            self.assertTrue(
                server.pairing_code_is_valid(
                    address,
                    "123456",
                    now=server.PAIRING_WINDOW_SECONDS + 10.0,
                )
            )

    def test_concurrent_library_saves_do_not_share_a_temporary_filename(self) -> None:
        output = server.LIBRARY / "concurrent.json"
        start = threading.Barrier(8)
        errors: list[Exception] = []

        def save(value: int) -> None:
            try:
                start.wait()
                server.atomic_json(output, {"value": value})
            except Exception as error:  # pragma: no cover - assertion below records it
                errors.append(error)

        workers = [threading.Thread(target=save, args=(value,)) for value in range(8)]
        for worker in workers: worker.start()
        for worker in workers: worker.join()

        self.assertEqual(errors, [])
        self.assertIn(json.loads(output.read_text(encoding="utf-8"))["value"], range(8))

    def test_a_save_waits_for_another_request_reading_the_file(self) -> None:
        output = server.LIBRARY / "being-read.json"
        server.atomic_json(output, {"value": "old"})
        reading = output.open(encoding="utf-8")  # Windows refuses to replace an open file
        self.addCleanup(reading.close)
        done_reading = threading.Timer(.1, reading.close)
        done_reading.start()
        self.addCleanup(done_reading.join)

        server.atomic_json(output, {"value": "new"})

        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {"value": "new"})

    def test_a_save_that_stays_refused_says_so_and_leaves_no_temporary_file(self) -> None:
        output = server.LIBRARY / "refused.json"
        with mock.patch.object(Path, "replace", side_effect=PermissionError("in use")), \
                mock.patch.object(server.time, "monotonic", side_effect=[0, .5, 2]), \
                mock.patch.object(server.time, "sleep"):
            with self.assertRaises(PermissionError):
                server.atomic_json(output, {"value": "new"})
        self.assertEqual([path.name for path in server.LIBRARY.iterdir() if "refused" in path.name], [])

    def test_replacing_a_video_pairing_requires_confirmation_and_resets_old_segments(self) -> None:
        write_manifest("song-two")
        video_id = "dQw4w9WgXcQ"
        library = server.configure_youtube_url(f"https://youtu.be/{video_id}", "song-one")
        server.bind_youtube_video(library, video_id, "song-one")
        write_manifest("song-two")
        library["videos"][video_id]["segments"] = [{
            "id": "old-song-segment",
            "name": "舊曲目設定",
            "startSeconds": 10,
            "endSeconds": 20,
            "scoreStartOccurrenceId": "play-0001",
            "scoreEndOccurrenceId": "play-0004",
            "confirmed": True,
        }]

        with self.assertRaisesRegex(ValueError, "確認"):
            server.bind_youtube_video(library, video_id, "song-two", "第二首")

        self.assertEqual(library["videos"][video_id]["songId"], "song-one")
        self.assertEqual(library["videos"][video_id]["segments"][0]["id"], "old-song-segment")

        changed = server.bind_youtube_video(
            library, video_id, "song-two", "第二首", replace_existing=True
        )

        self.assertTrue(changed)
        self.assertEqual(library["videos"][video_id]["songId"], "song-two")
        self.assertEqual(library["videos"][video_id]["title"], "第二首")
        self.assertEqual(library["videos"][video_id]["segments"], [])

    def pair_with_both_instruments(self) -> tuple[str, dict]:
        """A video paired with song-one (Clarinet 3, with a segment) and then with cello-one."""
        write_manifest("song-one")
        write_manifest("song-two")
        for song_id in ("cello-one", "cello-two"):
            write_manifest(song_id)
            path = server.LIBRARY / song_id / "manifest.json"
            path.write_text(json.dumps({**json.loads(path.read_text(encoding="utf-8")), "instrument": "cello"}), encoding="utf-8")
        video_id = "dQw4w9WgXcQ"
        library = server.configure_youtube_url(f"https://youtu.be/{video_id}")
        self.assertFalse(server.bind_youtube_video(library, video_id, "song-one"))
        library["videos"][video_id]["segments"] = [{
            "id": "clarinet-segment", "name": "A段", "startSeconds": 1, "endSeconds": 5,
            "scoreStartOccurrenceId": "play-0001", "scoreEndOccurrenceId": "play-0002", "confirmed": True,
        }]
        self.assertFalse(server.bind_youtube_video(library, video_id, "cello-one"), "no other cello song had it")
        return video_id, server.save_youtube_library(library)

    def paired(self, library: dict, video_id: str) -> tuple:
        video = library["videos"][video_id]
        return video["songId"], video["otherSongIds"], [segment["id"] for segment in video["segments"]]

    def test_a_video_can_be_paired_with_one_song_of_each_instrument(self) -> None:
        video_id, library = self.pair_with_both_instruments()
        self.assertEqual(self.paired(library, video_id), ("song-one", ["cello-one"], ["clarinet-segment"]))
        self.assertEqual(self.paired(server.load_youtube_library(), video_id), ("song-one", ["cello-one"], ["clarinet-segment"]))
        self.assertFalse(server.bind_youtube_video(library, video_id, "cello-one"), "pairing again changes nothing")

        # A second cello song needs a confirmation, and takes only the first one's place.
        with self.assertRaisesRegex(ValueError, "確認"):
            server.bind_youtube_video(library, video_id, "cello-two")
        self.assertEqual(self.paired(library, video_id), ("song-one", ["cello-one"], ["clarinet-segment"]))
        self.assertTrue(server.bind_youtube_video(library, video_id, "cello-two", replace_existing=True))
        self.assertEqual(self.paired(library, video_id), ("song-one", ["cello-two"], ["clarinet-segment"]))

        # Replacing the song the segments were timed against drops them; the cello song keeps its pairing.
        self.assertTrue(server.bind_youtube_video(library, video_id, "song-two", replace_existing=True))
        self.assertEqual(self.paired(library, video_id), ("song-two", ["cello-two"], []))

    def test_unpairing_one_instruments_song_leaves_the_others(self) -> None:
        video_id, library = self.pair_with_both_instruments()
        self.assertTrue(server.unbind_youtube_video(library, video_id, "cello-one"))
        self.assertEqual(self.paired(library, video_id), ("song-one", [], ["clarinet-segment"]))

        video_id, library = self.pair_with_both_instruments()
        self.assertTrue(server.unbind_youtube_video(library, video_id, "song-one"))
        self.assertEqual(self.paired(library, video_id), ("cello-one", [], []))
        with self.assertRaisesRegex(ValueError, "其他樂譜"):
            server.unbind_youtube_video(library, video_id, "song-one")

        video_id, library = self.pair_with_both_instruments()
        self.assertTrue(server.unbind_youtube_video(library, video_id))
        self.assertEqual(self.paired(library, video_id), (None, [], []))

    def test_deleting_one_instruments_song_leaves_the_others_pairing(self) -> None:
        video_id, _ = self.pair_with_both_instruments()
        server.delete_song(server.LIBRARY / "cello-one")
        self.assertEqual(self.paired(server.load_youtube_library(), video_id), ("song-one", [], ["clarinet-segment"]))

        video_id, _ = self.pair_with_both_instruments()
        server.delete_song(server.LIBRARY / "song-one")
        self.assertEqual(self.paired(server.load_youtube_library(), video_id), ("cello-one", [], []))

    def test_a_pairing_with_a_song_that_is_gone_or_malformed_is_dropped_on_read(self) -> None:
        self.pair_with_both_instruments()
        video = {"segments": [{
            "id": "s", "startSeconds": 1, "endSeconds": 5, "scoreStartOccurrenceId": "a", "scoreEndOccurrenceId": "b",
        }]}
        for stored, expected in (
            ({"songId": "gone", "otherSongIds": ["cello-one"]}, ("cello-one", [], [])),
            ({"songId": "gone"}, (None, [], [])),
            ({"songId": "song-one", "otherSongIds": ["gone", 5, None, "song-one", "cello-one"]}, ("song-one", ["cello-one"], ["s"])),
            ({"songId": "song-one", "otherSongIds": "cello-one"}, ("song-one", [], ["s"])),
            ({"songId": "song-one"}, ("song-one", [], ["s"])),  # written before instruments
        ):
            with self.subTest(stored=stored):
                library = server.normalize_youtube_library({"videos": {"dQw4w9WgXcQ": {**video, **stored}}})
                self.assertEqual(self.paired(library, "dQw4w9WgXcQ"), expected)

    def test_every_score_with_manually_imported_musicxml_exposes_its_background(self) -> None:
        write_manifest("b933f276da742c69", total_music_xml="total-score.musicxml")
        write_manifest("512074222d9f56b3", total_music_xml="total-score.musicxml")
        write_manifest("another-song", total_music_xml="total-score.musicxml")
        flags = {item["id"]: item["legacyBackgroundEnabled"] for item in server.list_songs()[0]}

        self.assertTrue(flags["b933f276da742c69"])
        self.assertTrue(flags["512074222d9f56b3"])
        self.assertTrue(flags["another-song"])
        self.assertFalse(flags["song-one"])

    def test_selects_the_own_part_to_exclude_from_the_background(self) -> None:
        song_id = "song-with-score"
        write_manifest(song_id, total_music_xml="total-score.musicxml")
        manifest_path = server.LIBRARY / song_id / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["detectedParts"] = [
            {"id": "P1", "name": "Flute"},
            {"id": "P2", "name": "Clarinet 3"},
        ]
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

        selected = server.select_background_part(server.LIBRARY / song_id, "P2")

        self.assertEqual(selected["partId"], "P2")
        self.assertNotIn("clarinetPartId", selected)
        self.assertIn("1 個其他分部", selected["backgroundStatus"])
        with self.assertRaisesRegex(ValueError, "請從總譜裡選擇 Clarinet 3 聲部"):
            server.select_background_part(server.LIBRARY / song_id, "missing")
        manifest["instrument"] = "cello"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "請從總譜裡選擇大提琴聲部"):
            server.select_background_part(server.LIBRARY / song_id, "missing")

    def test_resolve_youtube_titles_includes_standalone_videos(self) -> None:
        video_id = "M7lc1UVf-VE"
        library = server.configure_youtube_url(f"https://youtu.be/{video_id}")
        self.assertEqual(library["videos"][video_id]["title"], "")

        resolved = server.resolve_youtube_titles(
            library,
            fetch_title=lambda vid: f"Standalone {vid}",
        )

        self.assertEqual(resolved, 1)
        self.assertEqual(library["videos"][video_id]["title"], f"Standalone {video_id}")
        self.assertFalse(library["videos"][video_id]["titleUnavailable"])

    def test_youtube_source_action_resolves_standalone_oembed_title(self) -> None:
        handler = TailscaleAccessTests().handler(
            "/api/youtube/source", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3000",
        )
        handler.read_json = lambda: {"url": "https://youtu.be/M7lc1UVf-VE"}
        with mock.patch.object(server, "fetch_youtube_oembed_title", return_value="Clarinet Concertino"):
            handler.handle_youtube_action("source")

        payload = handler.json_response.call_args.args[0]
        video = payload["youtubeLibrary"]["videos"]["M7lc1UVf-VE"]
        self.assertEqual(video["title"], "Clarinet Concertino")
        self.assertEqual(server.load_youtube_library()["videos"]["M7lc1UVf-VE"]["title"], "Clarinet Concertino")

    def test_youtube_unbind_clears_song_and_segments_and_returns_404_for_unknown(self) -> None:
        video_id = "dQw4w9WgXcQ"
        library = server.configure_youtube_url(f"https://youtu.be/{video_id}")
        server.bind_youtube_video(library, video_id, "song-one", "測試影片")
        library["videos"][video_id]["segments"] = [{
            "id": "seg-1",
            "name": "A段",
            "startSeconds": 1.0,
            "endSeconds": 5.0,
            "scoreStartOccurrenceId": "play-0001",
            "scoreEndOccurrenceId": "play-0002",
            "confirmed": True,
        }]
        server.save_youtube_library(library)

        unknown = TailscaleAccessTests().handler(
            "/api/youtube/unbind", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3000",
        )
        unknown.read_json = lambda: {"videoId": "AAAAAAAAAAA"}
        unknown.do_POST()
        self.assertEqual(unknown.json_response.call_args.args[1], server.HTTPStatus.NOT_FOUND)

        mismatch = TailscaleAccessTests().handler(
            "/api/youtube/unbind", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3000",
        )
        mismatch.read_json = lambda: {"videoId": video_id, "songId": "other-song"}
        mismatch.do_POST()
        self.assertEqual(mismatch.json_response.call_args.args[1], server.HTTPStatus.BAD_REQUEST)
        self.assertEqual(server.load_youtube_library()["videos"][video_id]["songId"], "song-one")

        unbind = TailscaleAccessTests().handler(
            "/api/youtube/unbind", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3000",
        )
        unbind.read_json = lambda: {"videoId": video_id, "songId": "song-one"}
        unbind.do_POST()
        self.assertEqual(len(unbind.json_response.call_args.args), 1)
        returned_video = unbind.json_response.call_args.args[0]["youtubeLibrary"]["videos"][video_id]
        self.assertIsNone(returned_video["songId"])
        self.assertEqual(returned_video["segments"], [])
        persisted = server.load_youtube_library()["videos"][video_id]
        self.assertIsNone(persisted["songId"])
        self.assertEqual(persisted["segments"], [])

    def test_songs_endpoint_reports_dynamic_ipad_url_and_port(self) -> None:
        with mock.patch.object(server, "list_songs", return_value=([], None)), \
             mock.patch.object(server, "load_youtube_library", return_value={}), \
             mock.patch.object(server, "PORT", 3456), \
             mock.patch.object(server, "local_ipv4_addresses", side_effect=[["192.168.1.42"], ["100.70.0.1"], []]):
            for expected_url in ("http://192.168.1.42:3456/", "http://100.70.0.1:3456/", None):
                handler = TailscaleAccessTests().handler("/api/songs", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3456")
                handler.do_GET()
                payload = handler.json_response.call_args.args[0]
                self.assertEqual(payload["port"], 3456)
                self.assertEqual(payload["ipadUrl"], expected_url)

        with mock.patch.object(server.socket, "socket", side_effect=OSError), \
             mock.patch.object(server.socket, "gethostbyname_ex", return_value=("host", [], ["127.0.0.1"])):
            self.assertEqual(server.local_ipv4_addresses(), [])
            self.assertIsNone(server.ipad_access_url())

    def test_favicon_returns_no_content_instead_of_404(self) -> None:
        handler = TailscaleAccessTests().handler("/favicon.ico", peer="127.0.0.1", local="127.0.0.1", host="127.0.0.1:3000")
        handler.do_GET()
        handler.send_response.assert_called_once_with(server.HTTPStatus.NO_CONTENT)
        handler.send_error.assert_not_called()

    def test_normalize_manifest_fills_defaults_read_only_without_mutating_disk(self) -> None:
        song_id = "legacy-song"
        project = server.LIBRARY / song_id
        pages_dir = project / "pages"
        pages_dir.mkdir(parents=True, exist_ok=True)
        (pages_dir / "page-2.png").write_bytes(b"png2")
        (pages_dir / "page-10.png").write_bytes(b"png10")
        (project / "legacy-part.pdf").write_bytes(b"%PDF-1.4")
        raw = {
            "pdf": "legacy-part.pdf",
            "musicXml": "clarinet3.musicxml",
            "bpm": 0,
            "detectedParts": "corrupt",
            "totalPdf": "",
        }
        (project / "manifest.json").write_text(json.dumps(raw), encoding="utf-8")
        before = (project / "manifest.json").read_bytes()

        normalized = server.refresh_derived_assets(project, raw)

        self.assertEqual((project / "manifest.json").read_bytes(), before)
        self.assertEqual(normalized["id"], song_id)
        self.assertEqual(normalized["title"], song_id)
        self.assertEqual(normalized["status"], "review")
        self.assertEqual(normalized["statusText"], server.COMPLETED_STATUS_TEXT)
        self.assertEqual(normalized["practiceStatus"], "todo")
        self.assertEqual(normalized["bpm"], 76)
        self.assertEqual(normalized["partPdf"], "legacy-part.pdf")
        self.assertEqual(normalized["pageUrls"], ["pages/page-2.png", "pages/page-10.png"])
        self.assertEqual(normalized["detectedParts"], [])
        self.assertIsNone(normalized["totalPdf"])
        self.assertIsNone(normalized["totalMusicXml"])
        self.assertIsNone(normalized["measureMap"])


if __name__ == "__main__":
    unittest.main()
