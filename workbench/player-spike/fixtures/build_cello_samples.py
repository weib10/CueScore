#!/usr/bin/env python3
"""Build site/public/audio/instruments/cello-solo.wav from a recorded solo cello.

Source: Karoryfer x bigcat cello (CC0-1.0), played by Kamila Borowiak,
https://github.com/sfzinstruments/karoryfer-bigcat.cello, the Samples/sus/*_mf_*.wav files.

    python build_cello_samples.py <folder with those files> <output.wav>

Needs numpy, scipy, mosqito and ffmpeg.  Every note gets a slot of STRIDE seconds: tuned, equally
loud to the ear, starting as the bow speaks, with a cross-faded loop.  The loop ends it prints belong in the cello bank in
site/app/audioEngine.ts; tests/audio-lifecycle.test.mjs checks them against the file.
"""

import math
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

from loudness import even_beginning, even_out

SOURCE_RATE = 44100
RATE = 22050
STRIDE = 5.0
SOUND = 4.0
LOOP_START = 1.0
LOOP_END = (2.6, 3.3)
CROSSFADE = .25
LEVEL_DB = -23.0  # until even_out() has listened
TARGET = 85.5  # phon
STEPS = {"C": 0, "Eb": 3, "Gb": 6, "A": 9}


def read(path: Path) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SOURCE_RATE), "-f", "f32le", "-"],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, "<f4").astype(float)


def rms(samples: np.ndarray) -> float:
    return math.sqrt(float(np.mean(samples ** 2)) + 1e-12)


def band(samples: np.ndarray, low: float, high: float) -> np.ndarray:
    """The analytic signal of one frequency band."""
    spectrum = np.fft.fft(samples)
    hertz = np.fft.fftfreq(len(samples), 1 / SOURCE_RATE)
    spectrum[(hertz < low) | (hertz > high)] = 0
    return np.fft.ifft(spectrum * 2)


def cents_off(samples: np.ndarray, frequency: float) -> float:
    """The held note's mean pitch against the frequency, from its first two harmonics."""
    held = samples[int(.8 * SOURCE_RATE):int(3 * SOURCE_RATE)]
    result = []
    for harmonic in (1, 2):
        centre = frequency * harmonic
        signal = band(held, centre / 2 ** (80 / 1200), centre * 2 ** (80 / 1200))
        speed = np.gradient(np.unwrap(np.angle(signal))) * SOURCE_RATE / 2 / math.pi
        edge = SOURCE_RATE // 10
        weight = np.abs(signal[edge:-edge]) ** 2
        result.append((1200 * math.log2((speed[edge:-edge] * weight).sum() / weight.sum() / centre), weight.sum()))
    return sum(cents * weight for cents, weight in result) / sum(weight for _, weight in result)


def correlate(samples: np.ndarray, pattern: np.ndarray) -> np.ndarray:
    """The pattern's dot product with the samples at every offset where it fits (by FFT)."""
    size = 2 ** math.ceil(math.log2(len(samples) + len(pattern)))
    product = np.fft.irfft(np.fft.rfft(samples, size) * np.conj(np.fft.rfft(pattern, size)), size)
    return product[:len(samples) - len(pattern) + 1]


def level_curve(samples: np.ndarray, rate: int, window: float) -> np.ndarray:
    size = int(window * rate) | 1
    kernel = np.hanning(size + 2)[1:-1]
    padded = np.pad(samples ** 2, size // 2, mode="reflect")
    return np.sqrt(np.maximum(correlate(padded, kernel / kernel.sum()), 0) + 1e-10)


def prepare(path: Path, midi: int) -> np.ndarray:
    samples = read(path)
    frequency = 440 * 2 ** ((midi - 69) / 12)
    # Start where the bow speaks: 6 dB below the note's level.
    curve = level_curve(samples, SOURCE_RATE, .03)
    start = int(np.argmax(curve > rms(samples[SOURCE_RATE:3 * SOURCE_RATE]) / 2))
    samples = samples[start:]
    # Tune and resample in one step, after removing what the lower rate cannot hold.
    ratio = SOURCE_RATE / RATE / 2 ** (cents_off(samples, frequency) / 1200)
    keep = band(samples, 20, RATE * .46).real
    samples = np.interp(np.arange(int(len(samples) / ratio)) * ratio, np.arange(len(keep)), keep)
    # Even out the bow's swells, so that short notes are heard and the loop does not breathe.
    curve = level_curve(samples, RATE, .2)
    target = rms(samples[RATE:3 * RATE])
    samples = samples * np.clip(target / curve, .4, 2.5) ** .85
    return samples * 10 ** (LEVEL_DB / 20) / rms(samples[RATE:int(2.6 * RATE)])


def close_loop(samples: np.ndarray) -> tuple[np.ndarray, float, float]:
    """Cross-fade the end of the loop into what precedes its start; returns (samples, loop end, match)."""
    first, fade = int(LOOP_START * RATE), int(CROSSFADE * RATE)
    lead = samples[first - fade:first]
    span = samples[int(LOOP_END[0] * RATE) - fade:min(int(LOOP_END[1] * RATE), len(samples) - fade)]
    energy = correlate(span ** 2, np.ones(fade)) * float(np.sum(lead ** 2))
    matches = correlate(span, lead) / np.sqrt(energy)
    end = int(LOOP_END[0] * RATE) + int(np.argmax(matches))
    match = float(np.max(matches))
    position = np.linspace(0, 1, fade, endpoint=False)
    # Constant power whatever the match is.
    fade_in, fade_out = position, 1 - position
    gain = 1 / np.sqrt(fade_in ** 2 + fade_out ** 2 + 2 * match * fade_in * fade_out)
    looped = samples.copy()
    looped[end - fade:end] = (lead * fade_in + samples[end - fade:end] * fade_out) * gain
    # Past the loop end the note goes on as it did after the loop start.
    rest = samples[first:first + int(SOUND * RATE) - end]
    return np.concatenate([looped[:end], rest]), end / RATE, match


def main() -> None:
    folder, output = Path(sys.argv[1]), Path(sys.argv[2])
    notes, ends = {}, []
    for midi in range(36, 85, 3):
        octave = midi // 12 - 2
        name = next(step for step, semitone in STEPS.items() if semitone == midi % 12)
        # Down bow or up bow: the one that speaks faster, unless its loop matches much worse.
        candidates = []
        for bow in "dg":
            note = prepare(folder / f"{name}{octave}_mf_{bow}.wav", midi)
            if len(note) < LOOP_END[0] * RATE + CROSSFADE * RATE:
                continue
            looped, end, match = close_loop(note)
            early = 20 * math.log10(rms(looped[:int(.125 * RATE)])) - LEVEL_DB
            candidates.append((early - 40 * max(.95 - match, 0), bow, looped, end, match, early))
        _, bow, looped, end, match, early = max(candidates, key=lambda item: item[0])
        fade = int(.05 * RATE)
        looped[-fade:] *= np.linspace(1, 0, fade)
        looped = even_beginning(looped, RATE, midi, cutoff=9000)
        notes[midi] = np.pad(looped, (0, int(STRIDE * RATE) - len(looped)))
        ends.append(end)
        print(f"MIDI {midi}: {name}{octave} bow {bow}, first .125 s {early:.1f} dB, loop end {end:.5f}, match {match:.3f}")
    gains = even_out(notes, RATE, TARGET, lowest=36, highest=86, cutoff=9000)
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
