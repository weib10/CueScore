#!/usr/bin/env python3
"""Build site/public/audio/instruments/cello-pizz.wav from a recorded solo cello, plucked.

Source: Karoryfer x bigcat cello (CC0-1.0), played by Kamila Borowiak,
https://github.com/sfzinstruments/karoryfer-bigcat.cello, the Samples/pizzcato/*.wav files.

    python build_cello_pizz_samples.py <folder with those files> <output.wav>

Needs numpy, scipy, mosqito and ffmpeg.  Every note gets a slot of STRIDE seconds: tuned, equally
loud to the ear, starting with the pluck and dying away as it was recorded, so there is no loop.  Each was recorded four times; the
one that rings longest is used.
"""

import math
import sys
import wave
from pathlib import Path

import numpy as np

from build_cello_samples import RATE, SOURCE_RATE, STEPS, band, read, rms
from loudness import even_out

STRIDE = 3.0
SOUND = 2.8
FADE = .4
# Of the first LOUD seconds, until even_out() has listened.
LEVEL_DB = -21.0
LOUD = .2
TARGET = 81.0  # phon


def cents_off(samples: np.ndarray, frequency: float) -> float:
    """The ringing note's pitch against the frequency, where its first five harmonics are strongest together."""
    ringing = samples[int(.05 * SOURCE_RATE):int(.8 * SOURCE_RATE)]
    size = 2 ** 19
    spectrum = np.abs(np.fft.rfft(ringing * np.hanning(len(ringing)), size))
    hertz = np.fft.rfftfreq(size, 1 / SOURCE_RATE)
    cents = np.arange(-60, 60.5, .5)
    strength = sum(np.interp(harmonic * frequency * 2 ** (cents / 1200), hertz, spectrum) / harmonic ** .5
                   for harmonic in range(1, 6))
    return float(cents[int(np.argmax(strength))])


def ring(samples: np.ndarray) -> float:
    """How many dB the note has fallen half a second after the pluck."""
    return 20 * math.log10(rms(samples[int(.4 * SOURCE_RATE):int(.6 * SOURCE_RATE)]) / rms(samples[:int(.2 * SOURCE_RATE)]))


def prepare(samples: np.ndarray, midi: int) -> tuple[np.ndarray, float]:
    # Start 2 ms before the string sounds.
    start = int(np.argmax(np.abs(samples) > np.abs(samples).max() * .05))
    samples = samples[max(0, start - SOURCE_RATE // 500):]
    cents = cents_off(samples, 440 * 2 ** ((midi - 69) / 12))
    # Tune and resample in one step, after removing what the lower rate cannot hold.
    ratio = SOURCE_RATE / RATE / 2 ** (cents / 1200)
    keep = band(samples, 20, RATE * .46).real
    samples = np.interp(np.arange(int(len(samples) / ratio)) * ratio, np.arange(len(keep)), keep)[:int(SOUND * RATE)]
    fade = min(int(FADE * RATE), len(samples) // 4)
    samples[-fade:] *= np.linspace(1, 0, fade) ** 2
    return samples * 10 ** (LEVEL_DB / 20) / rms(samples[:int(LOUD * RATE)]), cents


def main() -> None:
    folder, output = Path(sys.argv[1]), Path(sys.argv[2])
    notes = {}
    for midi in range(36, 73, 3):
        name = next(step for step, semitone in STEPS.items() if semitone == midi % 12) + str(midi // 12 - 2)
        takes = {take: read(folder / f"{name}_{take}.wav") for take in range(1, 5)}
        take = max(takes, key=lambda number: ring(takes[number]))
        note, cents = prepare(takes[take], midi)
        notes[midi] = np.pad(note, (0, int(STRIDE * RATE) - len(note)))
        print(f"MIDI {midi}: {name} take {take}, was {cents:+.1f} cents, {len(note) / RATE:.1f} s, "
              f"{ring(takes[take]):.1f} dB after .5 s, peak {np.abs(note).max():.2f}")
    gains = even_out(notes, RATE, TARGET, lowest=36, highest=76, cutoff=9000, plucked=True)
    print("dB:", ", ".join(f"{midi} {gain:+.1f}" for midi, gain in gains.items()))
    audio = np.concatenate([note * 10 ** (gains[midi] / 20) for midi, note in notes.items()])
    print(f"peak {np.abs(audio).max():.2f}, {len(audio) / RATE:.0f} s")
    with wave.open(str(output), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes((np.clip(audio, -1, 1) * 32767).round().astype("<i2").tobytes())


if __name__ == "__main__":
    main()
