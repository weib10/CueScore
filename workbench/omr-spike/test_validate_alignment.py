#!/usr/bin/env python3

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main

from validate_alignment import compare, part_structures


FIXTURE = Path(__file__).parents[1] / "player-spike" / "fixtures" / "gate2-test.musicxml"


class AlignmentTests(TestCase):
    def test_identical_score_passes(self) -> None:
        structure = part_structures(FIXTURE)[0]
        self.assertEqual(compare(structure, structure), [])

    def test_measure_loss_fails_closed(self) -> None:
        original = FIXTURE.read_text(encoding="utf-8")
        marker = '<measure number="16">'
        truncated = original[: original.index(marker)] + "</part></score-partwise>\n"
        with TemporaryDirectory() as temporary:
            candidate = Path(temporary) / "candidate.musicxml"
            candidate.write_text(truncated, encoding="utf-8")
            reference_structure = part_structures(FIXTURE)[0]
            candidate_structure = part_structures(candidate)[0]
        errors = compare(reference_structure, candidate_structure)
        self.assertIn("MEASURE_COUNT_MISMATCH", {error["code"] for error in errors})


if __name__ == "__main__":
    main()
