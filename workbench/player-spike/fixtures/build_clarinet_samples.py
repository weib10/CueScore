#!/usr/bin/env python3
"""Build site/public/audio/instruments/clarinet-recorded.wav from a recorded clarinet.

Source: VSCO 2 Community Edition (CC0-1.0), https://github.com/sgossner/VSCO-2-CE,
the Woodwinds/Clarinet/susLong/*_rr1_sum.wav files.

    python build_clarinet_samples.py <folder with those files> <output.wav>

Needs numpy, scipy, mosqito and ffmpeg.  The notes are made as build_cello_samples.py makes the cello's: tuned,
equally loud to the ear, starting as the note speaks, with a cross-faded loop.  The loop ends it prints belong in the
clarinet-recorded bank in site/app/audioEngine.ts; tests/audio-lifecycle.test.mjs checks them against the file.
"""

import sys
import wave
from pathlib import Path

import numpy as np

import build_cello_samples as cello
from build_cello_samples import RATE, SOUND, STRIDE
from loudness import even_beginning, even_out

# Phon.  The middle of the notes when they had one RMS, so that levelling them did not change the volume.
TARGET = 81.0
# A steady clarinet note matches itself over a shorter stretch than a bowed string.
cello.CROSSFADE = .1
cello.LOOP_END = (2.6, 3.8)

# The files name their octaves one lower than usual, and the one called F#5 is an F: these are the measured pitches.
# Medium loud, but D3 and F3 louder: played softer, these two are far duller than their neighbours.
NOTES = {
    "D2_v2": 50, "F2_v2": 53, "A#2_v2": 58, "D3_v3": 62, "F3_v3": 65, "A#3_v2": 70,
    "D4_v2": 74, "F4_v2": 77, "A#4_v2": 82, "D5_v2": 86, "F#5_v2": 89,
}


def main() -> None:
    folder, output = Path(sys.argv[1]), Path(sys.argv[2])
    notes, ends = {}, []
    for name, midi in NOTES.items():
        looped, end, match = cello.close_loop(cello.prepare(folder / f"DCClar_susLong_{name}_rr1_sum.wav", midi))
        looped = looped[:int(SOUND * RATE)]
        fade = int(.05 * RATE)
        looped[-fade:] *= np.linspace(1, 0, fade)
        looped = even_beginning(looped, RATE, midi, cutoff=8800, presence=True)
        notes[midi] = np.pad(looped, (0, int(STRIDE * RATE) - len(looped)))
        ends.append(end)
        print(f"MIDI {midi}: {name}, loop end {end:.5f}, match {match:.3f}")
    gains = even_out(notes, RATE, TARGET, lowest=50, highest=91, cutoff=8800, presence=True)
    print("dB:", ", ".join(f"{midi} {gain:+.1f}" for midi, gain in gains.items()))
    audio = np.concatenate([note * 10 ** (gains[midi] / 20) for midi, note in notes.items()])
    print(f"peak {np.abs(audio).max():.2f}, {len(audio) / RATE:.0f} s")
    print("loop ends:", ", ".join(f"{end:.5f}" for end in ends))
    with wave.open(str(output), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes((np.clip(audio, -1, 1) * 32767).round().astype("<i2").tobytes())


if __name__ == "__main__":
    main()
