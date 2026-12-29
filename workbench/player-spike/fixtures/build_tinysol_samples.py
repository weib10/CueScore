#!/usr/bin/env python3
"""Build clarinet-recorded.wav and cello-solo.wav in site/public/audio/instruments with a recording of every semitone.

Source: TinySOL 6.0 (CC BY 4.0) by Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy,
Joshua Fineberg and Yan Maresz, recorded at Ircam, https://zenodo.org/record/3685367: the medium loud (mf)
notes of Winds/Clarinet_Bb/ordinario and Strings/Violoncello/ordinario.

    python build_tinysol_samples.py clarinet|cello <folder with those files> <output.wav>

Needs numpy, scipy, mosqito and ffmpeg.  The notes are made as recorded_samples.py says.  The loop
starts and ends it prints belong in site/app/audioEngine.ts; tests/audio-lifecycle.test.mjs checks them against the file.
"""

import re
import sys
import wave
from pathlib import Path

import numpy as np

import recorded_samples as recorded
from loudness import even_beginning, even_out
from recorded_samples import RATE

# Shorter slots than where a recording serves three semitones: there are three times as many.
STRIDE = 3.7
SOUND = recorded.SOUND = 3.5
recorded.CROSSFADE = .1
recorded.TUNED = (.4, 2.6)
recorded.HARMONICS = (1,)
# A player bends into the note and a cellist's vibrato turns, so every note has the loop start that fits best.
LOOP_STARTS = np.arange(1, 1.86, .04)  # each a whole number of samples
LOOP_LENGTH = 1.55
LAST_LOOP_END = 3.42  # before the fade at the end of the slot
# A loop that matches less is heard: then rather the same note on another string.
GOOD_MATCH = .9
STEPS = {"C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5, "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11}
# Phon, as in the builders of the banks with fewer recordings.
SOUNDS = {
    "clarinet": {"target": 81.0, "cutoff": 8800, "presence": True},
    "cello": {"target": 85.5, "cutoff": 9000},
}


def recordings(folder: Path) -> dict[int, list[Path]]:
    """The files of every pitch: on a cello, first that of the highest string that has the note, as it is fingered first."""
    result = {}
    for path in sorted(folder.glob("*-ord-*-mf-*.wav"), key=lambda path: path.stem.split("-")[4]):
        step, octave = re.fullmatch(r"\w+-ord-([A-G]#?)(\d)-mf-\w+-\w+", path.stem).groups()
        result.setdefault(12 * (int(octave) + 1) + STEPS[step], []).append(path)
    return dict(sorted(result.items()))


def looped(path: Path, midi: int) -> tuple[float, float, float, np.ndarray]:
    """The note with its best loop: (match, loop start, loop end, samples)."""
    samples = recorded.prepare(path, midi)
    result = []
    for start in LOOP_STARTS:
        recorded.LOOP_END = (max(2.6, start + LOOP_LENGTH), LAST_LOOP_END)
        note, end, match = recorded.close_loop(samples, start)
        result.append((match, float(start), end, note[:int(SOUND * RATE)]))
    return max(result, key=lambda each: each[0])


def main() -> None:
    sound, folder, output = SOUNDS[sys.argv[1]], Path(sys.argv[2]), Path(sys.argv[3])
    notes, starts, ends = {}, [], []
    for midi, paths in recordings(folder).items():
        takes = []
        for path in paths:
            takes.append((*looped(path, midi), path))
            if takes[-1][0] >= GOOD_MATCH:
                break
        match, start, end, note, path = max(takes, key=lambda take: min(take[0], GOOD_MATCH))
        fade = int(.05 * RATE)
        note[-fade:] *= np.linspace(1, 0, fade)
        note = even_beginning(note, RATE, midi, sound["cutoff"], sound.get("presence", False))
        notes[midi] = np.pad(note, (0, int(STRIDE * RATE) - len(note)))
        starts.append(start)
        ends.append(end)
        early = 20 * np.log10(recorded.rms(note[:int(.125 * RATE)])) - recorded.LEVEL_DB
        print(f"MIDI {midi}: {path.stem}, first .125 s {early:.1f} dB, loop {start:.2f}-{end:.5f}, match {match:.3f}")
    gains = even_out(notes, RATE, sound["target"], lowest=min(notes), highest=max(notes), cutoff=sound["cutoff"],
                     presence=sound.get("presence", False))
    print("dB:", ", ".join(f"{midi} {gain:+.1f}" for midi, gain in gains.items()))
    audio = np.concatenate([note * 10 ** (gains[midi] / 20) for midi, note in notes.items()])
    print(f"peak {np.abs(audio).max():.2f}, {len(audio) / RATE:.0f} s")
    print("loop starts:", ", ".join(f"{start:.2f}" for start in starts))
    print("loop ends:", ", ".join(f"{end:.5f}" for end in ends))
    with wave.open(str(output), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes((np.clip(audio, -1, 1) * 32767).round().astype("<i2").tobytes())


if __name__ == "__main__":
    main()
