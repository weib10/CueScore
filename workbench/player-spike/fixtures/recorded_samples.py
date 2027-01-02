"""How the recorded samples of site/public/audio/instruments are tuned, evened and looped.

build_tinysol_samples.py makes the held notes with it and build_cello_pizz_samples.py the plucked ones.
Needs numpy and ffmpeg.
"""

import math
import subprocess
import wave
from pathlib import Path

import numpy as np

SOURCE_RATE = 44100
RATE = 22050
SOUND = 4.0
LOOP_START = 1.0
LOOP_END = (2.6, 3.3)
CROSSFADE = .25
HARMONICS = (1, 2)
TUNED = (.8, 3)  # the seconds whose mean pitch is made right
LEVEL_DB = -23.0  # until loudness.even_out() has listened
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
    """The held note's mean pitch against the frequency, from its strongest low harmonics."""
    held = samples[int(TUNED[0] * SOURCE_RATE):int(TUNED[1] * SOURCE_RATE)]
    result = []
    for harmonic in HARMONICS:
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


def close_loop(samples: np.ndarray, start: float = LOOP_START) -> tuple[np.ndarray, float, float]:
    """Cross-fade the end of the loop into what precedes its start; returns (samples, loop end, match)."""
    first, fade = round(start * RATE), int(CROSSFADE * RATE)
    lead = samples[first - fade:first]
    span = samples[int(LOOP_END[0] * RATE) - fade:min(int(LOOP_END[1] * RATE), len(samples) - fade)]
    energy = correlate(span ** 2, np.ones(fade)) * float(np.sum(lead ** 2))
    matches = correlate(span, lead) / np.sqrt(energy)
    end = int(LOOP_END[0] * RATE) + int(np.argmax(matches))
    match = float(np.max(matches))
    position = .5 - .5 * np.cos(np.pi * np.linspace(0, 1, fade, endpoint=False))
    # Constant power whatever the match is.
    fade_in, fade_out = position, 1 - position
    gain = 1 / np.sqrt(fade_in ** 2 + fade_out ** 2 + 2 * match * fade_in * fade_out)
    looped = samples.copy()
    looped[end - fade:end] = (lead * fade_in + samples[end - fade:end] * fade_out) * gain
    # Past the loop end the note goes on as it did after the loop start.
    rest = samples[first:first + int(SOUND * RATE) - end]
    return np.concatenate([looped[:end], rest]), end / RATE, match


def write_audio(path: Path, audio: np.ndarray, bitrate: str = "96k") -> None:
    """Write 22050 Hz mono audio as M4A (AAC, faststart) or 16-bit PCM WAV."""
    pcm = (np.clip(audio, -1, 1) * 32767).round().astype("<i2").tobytes()
    if path.suffix.lower() == ".wav":
        with wave.open(str(path), "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(RATE)
            file.writeframes(pcm)
        return
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "pipe:0",
            "-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart",
            str(path),
        ],
        input=pcm,
        check=True,
    )
