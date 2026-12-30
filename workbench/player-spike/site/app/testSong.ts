/** "part" is the song's own part (the instrument being practised), "background" the rest of the full score. */
export type TrackName = "part" | "background" | "metronome";

export type InstrumentFamily =
  | "woodwind"
  | "brass"
  | "strings"
  | "keyboard"
  | "percussion"
  | "voice"
  | "other";

export type NoteEvent = {
  startBeat: number;
  durationBeats: number;
  midi: number;
  /** How loud it is when it starts. */
  velocity: number;
  /** How loud it is later on, in straight lines from `velocity` at its start. Only on notes whose loudness changes. */
  swell?: Array<{ beat: number; velocity: number }>;
  /** Blown through the clarinet without a tone. */
  air?: true;
  /** Pizzicato: the string is plucked, not bowed. */
  plucked?: true;
  track: TrackName;
  /** A grace note: the beat of the note it leads to, just after it. */
  leadsTo?: number;
  /** A phrase/slur note uses a softer envelope so adjacent pitches sound connected. */
  legato?: boolean;
  instrumentFamily?: InstrumentFamily;
  midiProgram?: number;
  /** Stable score-part identity used for ensemble balance and stereo placement. */
  partId?: string;
  partName?: string;
  /** Automatic per-section balance inside the ensemble bus. */
  ensembleGain?: number;
};

export type MeasureOccurrence = {
  occurrenceId: string;
  printedMeasureId: string;
  printedNumber: number;
  startBeat: number;
  endBeat: number;
  pass: number;
  timeSignature?: { beats: number; beatType: number };
};

export type TempoPoint = {
  beat: number;
  bpm: number;
  /** On the way to another speed, or holding a note: not the speed of the piece. */
  passing?: true;
};

export type MeasureRect = {
  printedMeasureId: string;
  /** Hidden measures inside a multi-measure rest share one printed rectangle. */
  printedMeasureIds?: string[];
  printedNumber: number;
  pageIndex: number;
  rect: { x: number; y: number; width: number; height: number };
  /** Piecewise-linear `[beatFraction, xFraction]` engraving-law playhead curve inside a single printed measure. */
  beatCurve?: Array<[number, number]>;
  /** Played quarter offsets, unit-bar coordinates, and unit-square glyph outlines. */
  noteStops?: Array<{
    beat: number;
    x: number;
    span?: number;
    glyphs: Array<{ x: number; y: number; width: number; height: number; path: string }>;
  }>;
};

const writtenMelody: Array<Array<[number, number]>> = [
  [[64, 1], [64, 1], [65, 1], [67, 1]],
  [[67, 1], [65, 1], [64, 1], [62, 1]],
  [[60, 1], [60, 1], [62, 1], [64, 1]],
  [[64, 1], [62, 1], [62, 2]],
  [[64, 1], [64, 1], [65, 1], [67, 1]],
  [[67, 1], [65, 1], [64, 1], [62, 1]],
  [[60, 1], [60, 1], [62, 1], [64, 1]],
  [[62, 1], [60, 1], [60, 2]],
  [[62, 1], [62, 1], [64, 1], [60, 1]],
  [[62, 1], [64, 1], [65, 1], [64, 1]],
  [[60, 1], [62, 1], [55, 1], [64, 1]],
  [[64, 1], [65, 1], [67, 1], [64, 1]],
  [[60, 1], [62, 1], [55, 1], [64, 1]],
  [[64, 1], [65, 1], [67, 1], [64, 1]],
  [[62, 1], [60, 1], [62, 1], [55, 1]],
  [[64, 1], [62, 1], [60, 2]],
];

const roots = [48, 43, 45, 43, 48, 43, 45, 48, 45, 43, 48, 43, 45, 43, 48, 48];
const performanceOrder = [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];

export const timeline: MeasureOccurrence[] = performanceOrder.map((printedNumber, index) => ({
  occurrenceId: `play-${String(index + 1).padStart(3, "0")}`,
  printedMeasureId: `m${printedNumber}`,
  printedNumber,
  startBeat: index * 4,
  endBeat: index * 4 + 4,
  pass: index < 8 ? 1 : index < 16 ? 2 : 1,
}));

export const measureRects: MeasureRect[] = [
  [1, .162, .133, .210, .055], [2, .372, .133, .196, .055],
  [3, .568, .133, .194, .055], [4, .762, .133, .170, .055],
  [5, .094, .262, .216, .055], [6, .310, .262, .205, .055],
  [7, .515, .262, .207, .055], [8, .722, .262, .210, .055],
  [9, .094, .397, .211, .055], [10, .305, .397, .207, .055],
  [11, .512, .397, .211, .055], [12, .723, .397, .209, .055],
  [13, .094, .530, .215, .055], [14, .309, .530, .205, .055],
  [15, .514, .530, .222, .055], [16, .736, .530, .196, .055],
].map(([printedNumber, x, y, width, height]) => ({
  printedMeasureId: `m${printedNumber}`,
  printedNumber,
  pageIndex: 0,
  rect: { x, y, width, height },
}));

function triad(root: number): number[] {
  const minor = root === 45;
  return [root, root + (minor ? 3 : 4), root + 7];
}

export const partEvents: NoteEvent[] = [];
export const backgroundEvents: NoteEvent[] = [];
export const metronomeEvents: NoteEvent[] = [];

timeline.forEach((occurrence, occurrenceIndex) => {
  const printedIndex = occurrence.printedNumber - 1;
  let cursor = occurrence.startBeat;
  writtenMelody[printedIndex].forEach(([writtenMidi, durationBeats]) => {
    partEvents.push({
      startBeat: cursor,
      durationBeats,
      midi: writtenMidi - 2,
      velocity: .78,
      track: "part",
      instrumentFamily: "woodwind",
      midiProgram: 72,
    });
    cursor += durationBeats;
  });

  const chord = triad(roots[printedIndex]);
  chord.forEach((midi, chordIndex) => {
    backgroundEvents.push({
      startBeat: occurrence.startBeat,
      durationBeats: 3.85,
      midi: midi + (chordIndex === 0 ? -12 : 0),
      velocity: chordIndex === 0 ? .42 : .25,
      track: "background",
    });
  });
  for (let beat = 0; beat < 4; beat += 1) {
    metronomeEvents.push({
      startBeat: occurrence.startBeat + beat,
      durationBeats: .08,
      midi: beat === 0 ? 88 : 81,
      velocity: beat === 0 ? .34 : .22,
      track: "metronome",
    });
  }

  if (occurrenceIndex % 4 === 3) {
    backgroundEvents.push({
      startBeat: occurrence.endBeat - .5,
      durationBeats: .45,
      midi: roots[printedIndex] + 12,
      velocity: .2,
      track: "background",
    });
  }
});

export const testSong = {
  songId: "gate2-human-verified-v1",
  title: "播放核心測試曲",
  subtitle: "Clarinet 3 in B♭ · 人工確認測試資料",
  instrument: "clarinet3" as const,
  bpm: 84,
  totalBeats: timeline[timeline.length - 1].endBeat,
  tempoMap: [{ beat: 0, bpm: 84 }],
  pdfUrl: "/gate2-test-score.pdf",
};
