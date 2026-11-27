#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import io
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from xml.etree import ElementTree as ET


SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_omr_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


def score_xml(measure_number: int, step: str) -> bytes:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Voice</part-name></score-part></part-list>
  <part id="P1">
    <measure number="{measure_number}">
      <attributes><divisions>1</divisions></attributes>
      <note><pitch><step>{step}</step><octave>4</octave></pitch><duration>1</duration></note>
    </measure>
  </part>
</score-partwise>
""".encode("utf-8")


def write_mxl(path: Path, xml: bytes) -> None:
    score_name = path.with_suffix(".xml").name
    container = f"""<?xml version="1.0" encoding="UTF-8"?>
<container><rootfiles><rootfile full-path="{score_name}"/></rootfiles></container>
"""
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("META-INF/container.xml", container)
        archive.writestr(score_name, xml)


def write_split_page_omr(path: Path) -> None:
    def page(left: int, right: int) -> str:
        return f"""
  <page><system>
    <part><staff><lines><line><point x="{left}" y="50"/><point x="{right}" y="50"/></line></lines></staff></part>
    <stack left="{left}" right="{right}"/>
  </system></page>"""

    sheet = f"""<?xml version="1.0" encoding="UTF-8"?>
<sheet>
  <picture width="100" height="100"/>
  <scale><interline main="10"/></scale>
  {page(0, 50)}
  {page(50, 100)}
</sheet>
"""
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("sheet#1/sheet#1.xml", sheet)


class OmrExportTests(unittest.TestCase):
    def test_mxl_upload_limits_each_uncompressed_xml_member(self) -> None:
        for oversized_member in ("score.musicxml", "META-INF/container.xml"):
            with self.subTest(member=oversized_member):
                archive_bytes = io.BytesIO()
                members = {
                    "score.musicxml": b"<score-partwise/>",
                    "META-INF/container.xml": (
                        b'<container><rootfiles><rootfile full-path="score.musicxml"/>'
                        b'</rootfiles></container>'
                    ),
                }
                members[oversized_member] += b" " * 4096
                with zipfile.ZipFile(archive_bytes, "w", zipfile.ZIP_DEFLATED) as archive:
                    for name, payload in members.items():
                        archive.writestr(name, payload)
                compressed = archive_bytes.getvalue()
                self.assertLess(len(compressed), 1024)

                with mock.patch.object(server, "MAX_MUSICXML_UPLOAD", 1024):
                    with self.assertRaisesRegex(ValueError, "超過"):
                        server.uploaded_musicxml(compressed, "synthetic.mxl")

    def test_mxl_upload_accepts_small_scores_with_or_without_a_container(self) -> None:
        payload = score_xml(1, "C")
        for with_container in (False, True):
            with self.subTest(with_container=with_container):
                archive_bytes = io.BytesIO()
                with zipfile.ZipFile(archive_bytes, "w", zipfile.ZIP_DEFLATED) as archive:
                    archive.writestr("score.musicxml", payload)
                    if with_container:
                        archive.writestr(
                            "META-INF/container.xml",
                            '<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>',
                        )
                self.assertEqual(server.uploaded_musicxml(archive_bytes.getvalue(), "synthetic.mxl"), payload)

    def test_run_omr_keeps_every_movement_in_source_order(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-omr-export-") as directory:
            project = Path(directory)
            pdf = project / "clarinet3-original.pdf"
            pdf.write_bytes(b"fixture")

            def fake_run(*_args: object, **_kwargs: object) -> SimpleNamespace:
                output = project / "clarinet3-omr"
                write_mxl(output / "clarinet3-original.mvt1.mxl", score_xml(1, "C"))
                write_mxl(output / "clarinet3-original.mvt2.mxl", score_xml(2, "D"))
                (output / "clarinet3-original.omr").write_bytes(b"fixture")
                # Reproduce the production failure: the last movement is the
                # newest export, so the old implementation selects only it.
                os.utime(output / "clarinet3-original.mvt1.mxl", (1, 1))
                os.utime(output / "clarinet3-original.mvt2.mxl", (2, 2))
                return SimpleNamespace(returncode=0, stdout="", stderr="")

            with mock.patch.object(server.subprocess, "run", side_effect=fake_run):
                output_name, _ = server.run_omr(pdf, project, "clarinet3")

            root = ET.parse(project / output_name).getroot()
            measures = [item for item in root.iter() if item.tag.rsplit("}", 1)[-1] == "measure"]
            steps = [
                next(item for item in measure.iter() if item.tag.rsplit("}", 1)[-1] == "step").text
                for measure in measures
            ]
            self.assertEqual(steps, ["C", "D"])

    def test_measure_map_keeps_every_internal_page_on_a_pdf_sheet(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-omr-map-") as directory:
            root = Path(directory)
            omr = root / "score.omr"
            output = root / "measure-map.json"
            write_split_page_omr(omr)

            server.extract_measure_map(omr, output)

            import json
            measure_map = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(len(measure_map["measures"]), 2)
            self.assertEqual([item["pageIndex"] for item in measure_map["measures"]], [0, 0])


if __name__ == "__main__":
    unittest.main()
