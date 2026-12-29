"""How loud the notes of a sample bank are to the ear, and the level that makes them all equal.

Two notes of the same RMS are not equally loud: one with strong overtones sounds much louder than a dull one.
So the banks are levelled by ISO 532-1 (Zwicker) loudness, as mosqito computes it, of each note as the
player plays it: at every pitch it is used for, through the filters of site/app/audioEngine.ts.
Needs numpy, scipy and mosqito.
"""

import numpy as np
from mosqito.sq_metrics import loudness_zwst, loudness_zwtv
from scipy.signal import lfilter

RATE = 48000
# dB SPL of a full-scale signal: held notes of about -25 dB are then near 72 dB, as somebody practises.
FULL_SCALE = 97


def _filter(samples: np.ndarray, kind: str, hertz: float, q: float, gain: float = 0) -> np.ndarray:
    """A Web Audio BiquadFilterNode."""
    turn = 2 * np.pi * hertz / RATE
    cos, sin = np.cos(turn), np.sin(turn)
    if kind == "lowpass":
        alpha = sin / 2 / 10 ** (q / 20)
        ahead, back = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2], [1 + alpha, -2 * cos, 1 - alpha]
    else:
        alpha, boost = sin / 2 / q, 10 ** (gain / 40)
        ahead = [1 + alpha * boost, -2 * cos, 1 - alpha * boost]
        back = [1 + alpha / boost, -2 * cos, 1 - alpha / boost]
    return lfilter(np.array(ahead) / back[0], np.array(back) / back[0], samples)


def played(note: np.ndarray, rate: int, recorded: int, midi: int, cutoff: float, presence: bool) -> np.ndarray:
    """The recorded note as the player plays it at a pitch (`presence`: the clarinet's peaking filter)."""
    step = 2 ** ((midi - recorded) / 12) * rate / RATE
    samples = np.interp(np.arange(int((len(note) - 1) / step)) * step, np.arange(len(note)), note)
    samples = _filter(samples, "lowpass", min(cutoff, cutoff * .65 + midi * 28), .3)
    return _filter(samples, "peaking", 1850, .75, 2.5) if presence else samples


def phon(samples: np.ndarray, plucked: bool = False) -> float:
    """The loudness of a held sound, or the loudest moment of one that dies away."""
    pressure = samples * 2e-5 * 10 ** (FULL_SCALE / 20)
    sones = float(np.max(loudness_zwtv(pressure, RATE)[0])) if plucked else float(np.squeeze(loudness_zwst(pressure, RATE)[0]))
    return 40 + 10 * np.log2(sones)


def even_beginning(note: np.ndarray, rate: int, midi: int, cutoff: float, presence: bool = False) -> np.ndarray:
    """The note with its first second as loud as what follows, which stays as it is because the loop is in there.

    Most notes of a song are over in half a second.  A note often starts duller than it goes on, so its beginning
    can have the same RMS and still be softer.
    """
    def loudness(first: float, last: float) -> float:
        return phon(played(note[int(first * rate):int(last * rate)], rate, midi, midi, cutoff, presence))

    parts = [(.03, .25), (.25, .45), (.45, .7), (.7, 1)]
    held = loudness(1, 2.4)
    for _ in range(3):  # they overlap a little through the slopes between them
        change = [held - loudness(*part) for part in parts]
        when = [sum(part) / 2 for part in parts]
        gain = np.interp(np.arange(len(note)) / rate, [*when, 1], [*change, 0])
        note = note * 10 ** (np.clip(gain, -5, 5) / 20)
    return note


def users(recorded: list[int], lowest: int, highest: int) -> dict[int, list[int]]:
    """The pitches each recorded note is played at: those it is nearest to, the lower of two as in the player."""
    result = {midi: [] for midi in recorded}
    for midi in range(lowest, highest + 1):
        result[min(recorded, key=lambda each: (abs(each - midi), each))].append(midi)
    return result


def even_out(notes: dict[int, np.ndarray], rate: int, target: float, *, lowest: int, highest: int, cutoff: float,
             presence: bool = False, plucked: bool = False) -> dict[int, float]:
    """The dB that bring each recorded note to `target` phon, on average over the pitches it is played at."""
    # A held note is judged from its loop's start on, a plucked one by how it begins.
    first, last = (0, .7) if plucked else (1, 2.4)
    result = {}
    for recorded, pitches in users(list(notes), lowest, highest).items():
        part = notes[recorded][int(first * rate):int(last * rate)]
        heard = [played(part, rate, recorded, midi, cutoff, presence) for midi in pitches or [recorded]]
        gain = 0.
        for _ in range(3):  # about one phon per dB, not exactly
            gain += target - float(np.mean([phon(samples * 10 ** (gain / 20), plucked) for samples in heard]))
        result[recorded] = gain
    return result
