/**
 * How loud a sound is to the ear, in phon: a small model after Zwicker, for comparing notes with each other.  Notes of one
 * RMS are not equally loud: strong overtones make a note much louder.  Written apart from the ISO 532-1 loudness that
 * fixtures/loudness.py levels the samples with, so that one checks the other; on held notes they agree within about 1 phon.
 */

const FULL_SCALE = 97; // dB SPL of a full-scale signal, as in fixtures/loudness.py
const STEP = .1; // Bark
const BANDS = 240;

const bark = (hertz) => 13 * Math.atan(.00076 * hertz) + 3.5 * Math.atan((hertz / 7500) ** 2);
const decibels = (level) => 10 ** (level / 10);

/** The threshold in quiet of each band, as power. */
const quiet = (() => {
  const result = [];
  for (let hertz = 20; result.length < BANDS; hertz += 1) {
    while (result.length < BANDS && bark(hertz) >= (result.length + .5) * STEP) result.push(decibels(Math.min(60, 3.64 * (hertz / 1000) ** -.8)));
  }
  return result;
})();

/** How much of a band's sound is felt in a band so many bands above (or, negative, below) it. */
const spread = Array.from({ length: 2 * BANDS - 1 }, (_, index) => {
  const distance = (index - BANDS + 1) * STEP;
  return decibels(distance > .5 ? -10 * (distance - .5) : distance < -.5 ? 27 * (distance + .5) : 0);
});

function powerSpectrum(samples) {
  const size = samples.length;
  const re = samples.map((value, index) => value * Math.sin(Math.PI * index / size) ** 2);
  const im = new Array(size).fill(0);
  for (let index = 1, other = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; other & bit; bit >>= 1) other ^= bit;
    other ^= bit;
    if (index < other) [re[index], re[other]] = [re[other], re[index]];
  }
  for (let length = 2; length <= size; length *= 2) {
    for (let turn = 0; turn < length / 2; turn += 1) {
      const [cos, sin] = [Math.cos(2 * Math.PI * turn / length), -Math.sin(2 * Math.PI * turn / length)];
      for (let start = turn; start < size; start += length) {
        const half = start + length / 2;
        const [a, b] = [re[half] * cos - im[half] * sin, re[half] * sin + im[half] * cos];
        [re[half], im[half]] = [re[start] - a, im[start] - b];
        [re[start], im[start]] = [re[start] + a, im[start] + b];
      }
    }
  }
  const scale = 2 / (size * size * 3 / 8);
  return Array.from({ length: size / 2 }, (_, index) => (re[index] ** 2 + im[index] ** 2) * scale);
}

/** The loudness of samples (a power of two of them) played at `playbackRate`. */
export function phon(samples, sampleRate, playbackRate = 1) {
  const bands = new Array(BANDS).fill(0);
  powerSpectrum(samples).forEach((power, index) => {
    const kilohertz = index * sampleRate / samples.length * playbackRate / 1000;
    if (kilohertz < .025 || kilohertz > 15) return;
    // What the ear canal adds and the middle ear takes away.
    const ear = 6.5 * Math.exp(-.6 * (kilohertz - 3.3) ** 2) - .001 * kilohertz ** 4 - 3 * Math.max(0, Math.log2(.2 / kilohertz));
    bands[Math.floor(bark(kilohertz * 1000) / STEP)] += power * decibels(ear + FULL_SCALE);
  });
  let sum = 0;
  for (let band = 0; band < BANDS; band += 1) {
    const felt = bands.reduce((total, power, other) => total + power * spread[band - other + BANDS - 1], 0);
    sum += quiet[band] ** .23 * Math.max(0, (.5 + .5 * felt / quiet[band]) ** .23 - 1);
  }
  return 40 + 10 * Math.log2(sum * .008);
}
