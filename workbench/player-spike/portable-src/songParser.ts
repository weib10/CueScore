import { INSTRUMENTS, isOwnPart, parseInstrumentId, withPart, type InstrumentId } from "../site/app/instruments";
import { beatInQuarters } from "../site/app/metronome";
import type { PracticeSongData } from "../site/app/PracticePlayer";
import { normalizePracticeStatus, type PracticeStatus } from "../site/app/practiceStatus";
import type {
  InstrumentFamily,
  MeasureOccurrence,
  MeasureRect,
  NoteEvent,
  TempoPoint,
  TrackName,
} from "../site/app/testSong";
import { beatAtScoreSeconds, scoreSecondsAtBeat } from "../site/app/scoreSync";
import { swellBetween } from "../site/app/swell";
import {
  followLoudness, loudnessSign, noteLoudness, partLoudness, unmarkedLevel,
  type Attack, type LoudnessMark, type PartLoudness,
} from "./loudness";
import { applyAutomaticMelodyBalance } from "./melodyBalance";
import { performanceOrder } from "./playbackOrder";
import { scoreWords, type OnlyTimes } from "./scoreWords";
import { swingOf } from "./swing";
import { openingTempo, pauseLength, tempoPlan, withPause, type TempoBar, type TempoMark } from "./tempoPlan";
import {
  homrMeasureContents,
  homrMusicRects,
  homrWeightedRects,
  type HomrSystemHeader,
  type OmrMeasureMap,
} from "./homrLayout";

export type { OmrMeasureMap } from "./homrLayout";

export type ScorePartInfo = {
  id: string;
  name: string;
  abbreviation?: string | null;
  instrumentName?: string | null;
  midiProgram?: number | null;
  midiChannel?: number | null;
  instrumentFamily?: InstrumentFamily;
};

export type SongManifest = {
  id: string;
  title: string;
  /** The part this song is practised on; its library shows only its own instrument's songs. */
  instrument: InstrumentId;
  status: "queued" | "rendering" | "recognizing" | "review" | "confirmed" | "cancelled" | "error";
  statusText: string;
  practiceStatus?: PracticeStatus;
  createdAt: string;
  bpm: number;
  bpmIsFallback?: boolean;
  partPdf: string;
  sourcePageStart?: number;
  sourcePageEnd?: number;
  sourcePageCount?: number;
  totalPdf?: string | null;
  musicXml?: string | null;
  totalMusicXml?: string | null;
  measureMap?: string | null;
  pageUrls: string[];
  /** The picture of the opening staves on the song's card; null while the song has no page. */
  openingUrl?: string | null;
  hasBackgroundDraft?: boolean;
  backgroundProcessing?: boolean;
  backgroundNeedsSource?: boolean;
  backgroundStatus?: string;
  detectedParts?: ScorePartInfo[];
  /** The full-score part that is the song's own part, so the background leaves it out. */
  partId?: string | null;
  legacyBackgroundEnabled?: boolean;
  error?: string | null;
};

const VALID_SONG_STATUSES = new Set<SongManifest["status"]>([
  "queued", "rendering", "recognizing", "review", "confirmed", "cancelled", "error",
]);

const VALID_INSTRUMENT_FAMILIES = new Set<InstrumentFamily>([
  "woodwind", "brass", "strings", "keyboard", "percussion", "voice", "other",
]);

const legacyPlaybackBpm = 76;

const nonEmptyString = (value: unknown): string | null => (
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null
);

const optionalPositiveNumber = (value: unknown): number | undefined => (
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
);

const encodePathSegment = (segment: string): string => {
  try {
    return encodeURIComponent(decodeURIComponent(segment));
  } catch {
    return encodeURIComponent(segment);
  }
};

/**
 * Resolve a song asset path without double-prefixing rooted or external URLs
 * and with proper path-segment encoding for song IDs and filenames.
 */
export function resolveSongAssetUrl(songId: string, assetPath: string | null | undefined): string {
  const trimmed = typeof assetPath === "string" ? assetPath.trim() : "";
  if (!trimmed) return "";
  if (trimmed.startsWith("/") || /^https?:\/\//i.test(trimmed)) return trimmed;
  const cleanId = songId.trim();
  if (!cleanId) return "";
  const encodedPath = trimmed
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map(encodePathSegment)
    .join("/");
  return encodedPath ? `/library/${encodeURIComponent(cleanId)}/${encodedPath}` : "";
}

function normalizeDetectedParts(raw: unknown): ScorePartInfo[] {
  if (!Array.isArray(raw)) return [];
  const parts: ScorePartInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = nonEmptyString(record.id) ?? (typeof record.id === "number" && Number.isFinite(record.id) ? String(record.id) : null);
    if (!id) continue;
    const name = nonEmptyString(record.name) ?? id;
    const abbreviation = nonEmptyString(record.abbreviation);
    const instrumentName = nonEmptyString(record.instrumentName);
    const midiProgram = typeof record.midiProgram === "number" && Number.isFinite(record.midiProgram)
      ? record.midiProgram
      : null;
    const midiChannel = typeof record.midiChannel === "number" && Number.isFinite(record.midiChannel)
      ? record.midiChannel
      : null;
    const rawFamily = record.instrumentFamily;
    const instrumentFamily = typeof rawFamily === "string" && VALID_INSTRUMENT_FAMILIES.has(rawFamily as InstrumentFamily)
      ? (rawFamily as InstrumentFamily)
      : familyForPart(
        [name, abbreviation, instrumentName].filter(Boolean).join(" "),
        midiProgram,
        midiChannel,
      );
    parts.push({
      id,
      name,
      abbreviation,
      instrumentName,
      midiProgram,
      midiChannel,
      instrumentFamily,
    });
  }
  return parts;
}

/**
 * Normalize an untrusted API/disk song manifest at the frontend boundary so
 * missing arrays, legacy `pdf` fields, or nullable strings never throw downstream.
 */
export function normalizeSongManifest(raw: unknown): SongManifest {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const id = nonEmptyString(record.id) ?? "";
  const title = nonEmptyString(record.title) ?? (id || "未命名曲目");
  const musicXml = nonEmptyString(record.musicXml);
  const rawStatus = record.status;
  const status: SongManifest["status"] = typeof rawStatus === "string" && VALID_SONG_STATUSES.has(rawStatus as SongManifest["status"])
    ? (rawStatus as SongManifest["status"])
    : (musicXml ? "review" : "error");
  const statusText = typeof record.statusText === "string" ? record.statusText : "";
  const practiceStatus = normalizePracticeStatus(record.practiceStatus);
  const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
  const bpm = optionalPositiveNumber(record.bpm);
  const partPdf = nonEmptyString(record.partPdf) ?? nonEmptyString(record.pdf) ?? "";
  const pageUrls = Array.isArray(record.pageUrls)
    ? record.pageUrls
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
    : [];

  return {
    id,
    title,
    instrument: parseInstrumentId(record.instrument),
    status,
    statusText,
    practiceStatus,
    createdAt,
    bpm: bpm ?? legacyPlaybackBpm,
    // The service has always written 76 for imports without a declared tempo.
    bpmIsFallback: bpm === undefined || (typeof record.bpmIsFallback === "boolean"
      ? record.bpmIsFallback
      : bpm === legacyPlaybackBpm),
    partPdf,
    sourcePageStart: optionalPositiveNumber(record.sourcePageStart),
    sourcePageEnd: optionalPositiveNumber(record.sourcePageEnd),
    sourcePageCount: optionalPositiveNumber(record.sourcePageCount),
    totalPdf: nonEmptyString(record.totalPdf),
    musicXml,
    totalMusicXml: nonEmptyString(record.totalMusicXml),
    measureMap: nonEmptyString(record.measureMap),
    pageUrls,
    openingUrl: nonEmptyString(record.openingUrl),
    hasBackgroundDraft: Boolean(record.hasBackgroundDraft),
    backgroundProcessing: Boolean(record.backgroundProcessing),
    backgroundNeedsSource: Boolean(record.backgroundNeedsSource),
    backgroundStatus: typeof record.backgroundStatus === "string" ? record.backgroundStatus : undefined,
    detectedParts: normalizeDetectedParts(record.detectedParts),
    // Before songs had an instrument this was clarinetPartId; a partId the server sends wins, even a null one.
    partId: nonEmptyString(Object.prototype.hasOwnProperty.call(record, "partId") ? record.partId : record.clarinetPartId),
    legacyBackgroundEnabled: Boolean(record.legacyBackgroundEnabled),
    error: nonEmptyString(record.error),
  };
}

type ParsedNote = {
  start: number;
  duration: number;
  midi: number;
  /** The printed level this note stands under. What swells or falls in between is in the part's loudness. */
  level: number;
  /** How much louder or softer than that its own marks make it: an accent, a dot. */
  accent: number;
  attack?: Attack;
  /** How much of its written length a note with a dot sounds. */
  short?: number;
  /** Where it is written, when it swings. */
  written?: { start: number; duration: number };
  onlyTimes?: OnlyTimes;
  /** Its head says that it is blown without a tone. */
  air?: true;
  /** It stands under a pizz. */
  plucked?: true;
  voice: string;
  staff: string;
  tieStart: boolean;
  tieStop: boolean;
  slurred: boolean;
  legatoOut: boolean;
  /**
   * A grace note: its place among the `count` that lead to the same note. `start` is where that note starts;
   * once placed before it, `leadsTo` keeps that. `ending`: no note follows it in its bar (the end of a trill),
   * so it belongs to the bar it is in.
   */
  grace?: { index: number; count: number; ending?: boolean; leadsTo?: number };
  /**
   * A tremolo sign: this note alternates with the next one (start, stop) or repeats (single), every `step`
   * quarters.
   */
  tremolo?: { type: string; step: number };
  ornament?: Ornament;
};

/** A trill, turn or mordent, and how many semitones its upper and lower neighbours are away from the note. */
type Ornament = { sign: string; up: number; down: number };

/** An ornament on a note that sounds. `until`: where a trill ends when it is tied to a short last note. */
type PlayedOrnament = Ornament & { until?: number };

type ParsedMeasure = TempoBar & {
  noteStops?: MeasureRect["noteStops"];
  sequenceIndex: number;
  printedNumber: number;
  printedLabel: string;
  printedMeasureId: string;
  timeSignature?: MeasureOccurrence["timeSignature"];
  notes: ParsedNote[];
  /** Where the music stops for a moment: a caesura, or a fermata over the bar line. */
  pauses: number[];
  swings: boolean;
  repeatForward: boolean;
  repeatBackward: boolean;
  repeatTimes: number;
  endingNumbers: number[];
  segno?: string;
  coda?: string;
  dalSegno?: string;
  toCoda?: string;
  pageIndex: number;
  systemIndex: number;
  layoutVisible: boolean;
  layoutWidth: number;
  /** Quarters at each engraved horizontal position: chords deduped, rests included. */
  slotQuarters: number[];
  /** Engraving-law `[beatFraction, xFraction]` playhead anchors for single-bar measures. */
  beatCurve?: Array<[number, number]>;
  /** Carries MusicXML's `<measure-style><multiple-rest>` marker. */
  multiRest: boolean;
  systemLeftMargin?: number;
  systemRightMargin?: number;
  topSystemDistance?: number;
  systemDistance?: number;
  systemHeader: HomrSystemHeader;
};

type ParsedPart = {
  info: ScorePartInfo;
  measures: ParsedMeasure[];
  loudness: PartLoudness;
};

type ParsedScore = {
  parts: ParsedPart[];
  pageWidth: number;
  pageHeight: number;
  topMargin: number;
};

type SongDataOptions = {
  measureMap?: OmrMeasureMap | null;
  backgroundXmlText?: string | null;
};

type TieState = {
  event: NoteEvent;
  endBeat: number;
  sourceMeasureIndex: number;
  /** The note's own accent, and how loud it is by now without it; nothing when it keeps the loudness of its sf. */
  accent: number;
  level?: number;
};

const stepSemitones: Record<string, number> = {
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
};

function firstChild(element: Element | undefined, name: string): Element | undefined {
  if (!element) return undefined;
  const children = element.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.localName === name) return child;
  }
  return undefined;
}

function childText(element: Element | undefined, name: string): string {
  return firstChild(element, name)?.textContent?.trim() ?? "";
}

const finiteNumber = (value: string | null | undefined, fallback = 0): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

function parseXml(xmlText: string): XMLDocument {
  const xml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (xml.getElementsByTagName("parsererror").length) {
    throw new Error("MusicXML 格式損壞，請重新辨識");
  }
  if (xml.documentElement.localName !== "score-partwise") {
    throw new Error("目前只支援 MusicXML score-partwise 格式");
  }
  return xml;
}

function familyForPart(name: string, midiProgram?: number | null, midiChannel?: number | null): InstrumentFamily {
  const normalized = name.toLocaleLowerCase();
  if (midiChannel === 10 || /percussion|drum|timpani|mallet|打擊|鼓/.test(normalized)) return "percussion";
  if (/electric bass|bass guitar|electric guitar|吉他|貝斯/.test(normalized)) return "other";
  if (/flute|piccolo|oboe|clarinet|bassoon|sax|recorder|woodwind|長笛|雙簧|單簧|薩克斯|木管/.test(normalized)) return "woodwind";
  if (/horn|trumpet|trombone|tuba|euphonium|cornet|brass|法國號|小號|長號|低音號|銅管/.test(normalized)) return "brass";
  if (/violin|viola|cello|contrabass|double bass|harp|strings|弦|提琴|豎琴/.test(normalized)) return "strings";
  if (/voice|choir|vocal|soprano|alto|tenor|baritone|bass|人聲|合唱/.test(normalized)) return "voice";
  if (/piano|organ|keyboard|celesta|harpsichord|鋼琴|風琴|鍵盤/.test(normalized)) return "keyboard";
  if (midiProgram) {
    if (midiProgram <= 24) return "keyboard";
    if (midiProgram >= 41 && midiProgram <= 55) return "strings";
    if (midiProgram >= 57 && midiProgram <= 64) return "brass";
    if (midiProgram >= 65 && midiProgram <= 80) return "woodwind";
    if (midiProgram >= 53 && midiProgram <= 55) return "voice";
  }
  return "other";
}

function scorePartInfo(xml: XMLDocument): Map<string, ScorePartInfo> {
  const result = new Map<string, ScorePartInfo>();
  const partList = firstChild(xml.documentElement, "part-list");
  if (!partList) return result;
  const partListChildren = partList.children;
  for (let i = 0; i < partListChildren.length; i += 1) {
    const scorePart = partListChildren[i];
    if (scorePart.localName !== "score-part") continue;
    const id = scorePart.getAttribute("id") ?? `part-${result.size + 1}`;
    let partNameEl: Element | undefined;
    let partAbbrevEl: Element | undefined;
    let instrumentNameEl: Element | undefined;
    let midiInstrument: Element | undefined;
    const spChildren = scorePart.children;
    for (let j = 0; j < spChildren.length; j += 1) {
      const child = spChildren[j];
      const tag = child.localName;
      if (!partNameEl && tag === "part-name") {
        partNameEl = child;
      } else if (!partAbbrevEl && tag === "part-abbreviation") {
        partAbbrevEl = child;
      } else if (!instrumentNameEl && tag === "score-instrument") {
        instrumentNameEl = firstChild(child, "instrument-name");
      } else if (!instrumentNameEl && tag === "instrument-name") {
        instrumentNameEl = child;
      } else if (!midiInstrument && tag === "midi-instrument") {
        midiInstrument = child;
      }
    }
    const name = partNameEl?.textContent?.trim() || `聲部 ${result.size + 1}`;
    const abbreviation = partAbbrevEl?.textContent?.trim() || undefined;
    const instrumentName = instrumentNameEl?.textContent?.trim() || undefined;
    const midiProgram = finiteNumber(childText(midiInstrument, "midi-program"), 0) || undefined;
    const midiChannel = finiteNumber(childText(midiInstrument, "midi-channel"), 0) || undefined;
    const familyName = [name, abbreviation, instrumentName].filter(Boolean).join(" ");
    result.set(id, {
      id, name, abbreviation, instrumentName, midiProgram, midiChannel,
      instrumentFamily: familyForPart(familyName, midiProgram, midiChannel),
    });
  }
  return result;
}

export function scorePartsFromMusicXml(xmlText: string): ScorePartInfo[] {
  return Array.from(scorePartInfo(parseXml(xmlText)).values());
}

function parseEndingNumbers(value: string | null): number[] {
  if (!value) return [];
  return value.split(/[,.\s-]+/).map(Number).filter((item) => Number.isFinite(item) && item > 0);
}

function parseBeatCount(value: string): number {
  const parts = value.split("+").map(Number).filter(Number.isFinite);
  return parts.length ? parts.reduce((sum, item) => sum + item, 0) : 4;
}

function beatUnitInQuarters(value: string): number {
  const units: Record<string, number> = {
    maxima: 32, longa: 16, breve: 8, whole: 4, half: 2,
    quarter: 1, eighth: .5, "16th": .25, "32nd": .125, "64th": .0625,
  };
  return units[value] ?? 1;
}

const beatUnitNames: Record<string, string> = {
  whole: "全音符", half: "二分音符", quarter: "四分音符", eighth: "八分音符", "16th": "十六分音符",
};

/** A tempo mark in quarter notes per minute, and how it is printed when that is not in plain quarter notes. */
function metronomeTempo(metronome: Element): { bpm: number; printed?: string } | null {
  let perMinuteText = "";
  let hasPerMinute = false;
  let beatUnitText = "";
  let hasBeatUnit = false;
  let dots = 0;
  const children = metronome.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const tag = child.localName;
    if (!hasPerMinute && tag === "per-minute") {
      hasPerMinute = true;
      perMinuteText = child.textContent?.trim() ?? "";
    } else if (!hasBeatUnit && tag === "beat-unit") {
      hasBeatUnit = true;
      beatUnitText = child.textContent?.trim() ?? "";
    } else if (tag === "beat-unit-dot") {
      dots += 1;
    }
  }
  const perMinute = finiteNumber(perMinuteText, 0);
  if (perMinute <= 0) return null;
  const unit = beatUnitInQuarters(beatUnitText);
  const dottedMultiplier = dots > 0 ? 2 - (1 / (2 ** dots)) : 1;
  const name = beatUnitNames[beatUnitText];
  return {
    bpm: perMinute * unit * dottedMultiplier,
    ...(name && (beatUnitText !== "quarter" || dots > 0) ? { printed: `${dots > 0 ? "附點" : ""}${name} = ${perMinute}` } : {}),
  };
}

function computePitch(pitch: Element | undefined, unpitched: Element | undefined, transpose: number): number | null {
  const source = pitch ?? unpitched;
  if (!source) return null;
  const isPitch = Boolean(pitch);
  const stepTag = isPitch ? "step" : "display-step";
  const octaveTag = isPitch ? "octave" : "display-octave";
  let stepText = "";
  let hasStep = false;
  let alterText = "";
  let hasAlter = false;
  let octaveText = "";
  let hasOctave = false;
  const children = source.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const tag = child.localName;
    if (!hasStep && tag === stepTag) {
      hasStep = true;
      stepText = child.textContent?.trim() ?? "";
    } else if (isPitch && !hasAlter && tag === "alter") {
      hasAlter = true;
      alterText = child.textContent?.trim() ?? "";
    } else if (!hasOctave && tag === octaveTag) {
      hasOctave = true;
      octaveText = child.textContent?.trim() ?? "";
    }
  }
  const step = stepText || "C";
  const alter = isPitch ? finiteNumber(alterText, 0) : 0;
  const octave = finiteNumber(octaveText, 4);
  return (octave + 1) * 12 + (stepSemitones[step] ?? 0) + alter + transpose;
}

const noteLetters = "CDEFGAB";
const sharpOrder = "FCGDAEB";
const accidentalAlters: Record<string, number> = {
  sharp: 1, flat: -1, natural: 0, "double-sharp": 2, "sharp-sharp": 2, "flat-flat": -2, "natural-sharp": 1, "natural-flat": -1,
};
const ornamentSigns = new Set([
  "trill-mark", "turn", "delayed-turn", "inverted-turn", "delayed-inverted-turn", "mordent", "inverted-mordent",
]);

/** The note above (1) or below (-1) as the page has it: its letter and octave, and its alteration by the key. */
function neighbourOf(pitch: Element, direction: 1 | -1, fifths: number): { place: string; natural: number; keyAlter: number } {
  const position = noteLetters.indexOf(childText(pitch, "step")) + direction;
  const letter = noteLetters[(position + 7) % 7];
  const octave = finiteNumber(childText(pitch, "octave"), 4) + Math.floor(position / 7);
  const sharps = sharpOrder.indexOf(letter);
  return {
    place: `${letter}${octave}`,
    natural: (octave + 1) * 12 + stepSemitones[letter],
    keyAlter: fifths > sharps ? 1 : -fifths > 6 - sharps ? -1 : 0,
  };
}

function hasActiveSlur(activeSlurs: Set<string>, prefix: string): boolean {
  if (activeSlurs.size === 0) return false;
  for (const key of activeSlurs) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

type MeasureOnset = {
  beat: number;
  hasAccidental: boolean;
  hasGrace?: boolean;
  graceCount?: number;
  isRest?: boolean;
  midBarHeaderPad?: number;
};

type BeatCurveOptions = {
  multiRest?: boolean;
  hasMidTime?: boolean;
  midKeyAccidentals?: number;
  hasMidClef?: boolean;
  hasRepeatForward?: boolean;
  hasRepeatBackward?: boolean;
  trailingGraceCount?: number;
  trailingMidHeaderPad?: number;
  cautionaryRightTime?: boolean;
  cautionaryRightKeyAccidentals?: number;
  cautionaryRightClef?: boolean;
};

const graceRunPad = (count: number): number => (
  count > 0 ? 0.15 + 0.30 * Math.min(4, count) : 0
);

const onsetGraceCount = (onset: MeasureOnset): number => (
  Math.min(4, Math.max(0, onset.graceCount ?? (onset.hasGrace ? 1 : 0)))
);

const headerWidthPad = (
  hasTime: boolean,
  keyAccidentals: number,
  hasClef: boolean,
  scale = 1,
): number => (
  (hasTime ? 1.15 * scale : 0)
  + (keyAccidentals > 0 ? 0.35 * scale * Math.min(6, keyAccidentals) : 0)
  + (hasClef ? 0.95 * scale : 0)
);

/**
 * Build a piecewise-linear `[beatFraction, xFraction]` playhead curve for one printed
 * measure using the classical Gourlay / LilyPond non-linear optical spacing law
 * (`width ∝ 0.28 + Δbeat^0.55`) plus barline, repeat, mid-system/mid-bar header,
 * cautionary right-edge, accidental, and grace-run padding.
 * Returns `undefined` for plain whole-bar rests and multi-rest measures so they sweep linearly.
 */
export function buildMeasureBeatCurve(
  onsets: MeasureOnset[],
  measureDuration: number,
  options: BeatCurveOptions = {},
): Array<[number, number]> | undefined {
  if (options.multiRest || !(measureDuration > 0)) return undefined;
  const ordered = onsets
    .filter((item) => Number.isFinite(item.beat) && item.beat >= 0 && item.beat < measureDuration - 1e-4)
    .sort((a, b) => a.beat - b.beat);
  if (ordered.length === 0) return undefined;

  const first = ordered[0];
  const hasMidHeader = Boolean(
    options.hasMidTime
    || (options.midKeyAccidentals && options.midKeyAccidentals > 0)
    || options.hasMidClef,
  );
  const firstGrace = onsetGraceCount(first);
  const trailingGrace = Math.min(4, Math.max(0, options.trailingGraceCount ?? 0));
  if (
    ordered.length === 1
    && first.isRest === true
    && first.beat <= 1e-4
    && !first.hasAccidental
    && firstGrace === 0
    && !(first.midBarHeaderPad && first.midBarHeaderPad > 0)
    && !hasMidHeader
    && !options.hasRepeatForward
    && !options.hasRepeatBackward
    && trailingGrace === 0
    && !(options.trailingMidHeaderPad && options.trailingMidHeaderPad > 0)
  ) {
    return undefined;
  }

  let leftPad = 0.38
    + headerWidthPad(Boolean(options.hasMidTime), options.midKeyAccidentals ?? 0, Boolean(options.hasMidClef))
    + (options.hasRepeatForward ? 0.32 : 0)
    + (first.hasAccidental ? 0.30 : 0)
    + graceRunPad(firstGrace)
    + (first.midBarHeaderPad ?? 0);
  if (first.beat > 1e-4) {
    leftPad += Math.sqrt(first.beat);
  }

  const segmentWeights: number[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const curBeat = ordered[i].beat;
    const nextBeat = i + 1 < ordered.length ? ordered[i + 1].beat : measureDuration;
    const dt = Math.max(0.0625, nextBeat - curBeat);
    let weight = 0.28 + Math.pow(dt, 0.55);
    if (i + 1 < ordered.length) {
      const next = ordered[i + 1];
      if (next.hasAccidental) weight += 0.32;
      weight += graceRunPad(onsetGraceCount(next));
      if (next.midBarHeaderPad) weight += next.midBarHeaderPad;
    } else {
      weight *= 0.88;
    }
    segmentWeights.push(weight);
  }

  const rightPad = (options.hasRepeatBackward ? 0.26 : 0)
    + graceRunPad(trailingGrace)
    + (options.trailingMidHeaderPad ?? 0)
    + headerWidthPad(
      Boolean(options.cautionaryRightTime),
      options.cautionaryRightKeyAccidentals ?? 0,
      Boolean(options.cautionaryRightClef),
      0.74,
    );

  const totalWeight = leftPad + segmentWeights.reduce((sum, value) => sum + value, 0) + rightPad;
  if (!(totalWeight > 0)) return undefined;

  const curve: Array<[number, number]> = [];
  let accWeight = leftPad;
  if (first.beat > 1e-4) {
    curve.push([0, 0]);
  }
  for (let i = 0; i < ordered.length; i += 1) {
    const beatFrac = Math.max(0, Math.min(1, ordered[i].beat / measureDuration));
    const xFrac = Math.max(0, Math.min(1, accWeight / totalWeight));
    curve.push([beatFrac, xFrac]);
    accWeight += segmentWeights[i];
  }
  curve.push([1, 1]);
  return curve;
}

/** Flags on the stem of a short note: a tremolo's strokes come on top of them. */
const noteFlags: Record<string, number> = { eighth: 1, "16th": 2, "32nd": 3 };

/**
 * Write tremolos out as the notes they stand for. Two notes with the sign between them share one written length and
 * alternate, slurred; a sign on one stem repeats that note. A sign whose other note is missing is left as written.
 */
function playTremolos(notes: ParsedNote[]): ParsedNote[] {
  const written = new Map<ParsedNote, ParsedNote[]>();
  for (const marked of notes) {
    const sign = marked.tremolo;
    if (!sign || sign.type === "stop" || written.has(marked)) continue;
    const voice = notes.filter((note) => !note.grace && note.voice === marked.voice && note.staff === marked.staff);
    const chordAt = (start: number) => voice.filter((note) => Math.abs(note.start - start) < .001);
    const chords = [chordAt(marked.start)];
    if (sign.type === "start") {
      const next = Math.min(...voice.filter((note) => note.start > marked.start + .001).map((note) => note.start));
      const other = chordAt(next);
      if (!other.some((note) => note.tremolo?.type === "stop")) continue;
      chords.push(other);
    }
    const last = chords[chords.length - 1][0];
    const length = last.start + last.duration - marked.start;
    const count = Math.round(length / sign.step);
    if (count < 2) continue;
    const step = length / count;
    const slurred = chords.length > 1;
    const strokes = Array.from({ length: count }, (_, index) => chords[index % chords.length].map((note) => ({
      ...note,
      start: marked.start + index * step,
      duration: step,
      accent: index ? 1 : note.accent, // the accent is for the first stroke only
      short: undefined,
      tieStart: false,
      tieStop: false,
      slurred: slurred || note.slurred,
      legatoOut: index < count - 1 ? slurred : last.legatoOut,
    }))).flat();
    for (const note of chords.flat()) written.set(note, []);
    written.set(chords[0][0], strokes);
  }
  return written.size ? notes.flatMap((note) => written.get(note) ?? [note]) : notes;
}

/** Where the part comes in again after a rest of a quarter or more. */
function entriesAfterRests(measures: ParsedMeasure[]): number[] {
  const entries: number[] = [];
  let soundsUntil = 0;
  for (const measure of measures) {
    for (const note of measure.notes.filter(({ grace }) => !grace).sort((a, b) => a.start - b.start)) {
      const at = measure.at + note.start;
      if (at - soundsUntil > .99) entries.push(at);
      soundsUntil = Math.max(soundsUntil, at + note.duration);
    }
  }
  return entries;
}

/** A mark is written on one note of a chord and is for all of them. */
function markChord(chord: ParsedNote[], marks: Set<string>): void {
  const accent = (marks.has("accent") ? 1.12 : 1) * (marks.has("strong-accent") ? 1.2 : 1) * (marks.has("staccato") ? .92 : 1);
  const held = marks.has("tenuto") || chord.some(({ slurred }) => slurred);
  const short = marks.has("staccatissimo") ? .3 : marks.has("staccato") ? (held ? .7 : .5) : undefined;
  for (const note of chord) {
    note.accent = accent;
    note.short = note.grace ? undefined : short;
  }
}

type PrintedStops = NonNullable<OmrMeasureMap["measures"][number]["noteStops"]>;
type WrittenGlyph = Pick<PrintedStops[number]["glyphs"][number], "voice" | "pitch" | "alter" | "duration">;

/** Compare the written notes before repeats, transposition, ties and swing change playback. */
function matchingStops(stops: PrintedStops, written: Map<number, WrittenGlyph[]>, duration: number) {
  if (!Array.isArray(stops) || !stops.length || stops.length !== written.size) return;
  let lastX = -1;
  let lastBeat = -1;
  const unit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
  for (const stop of stops) {
    if (!stop) return;
    const { beat, x, glyphs } = stop;
    if (!unit(x) || x <= lastX || !Number.isFinite(beat) || beat < 0 || beat >= duration || beat <= lastBeat) return;
    const notes = written.get(Math.round(beat * 1e6));
    if (!notes || !Array.isArray(glyphs) || notes.length !== glyphs.length) return;
    const unmatched = notes.slice();
    for (const h of glyphs) {
      if (!h || !unit(h.x) || !Number.isFinite(h.y) || !unit(h.width) || !unit(h.height) || !h.width || !h.height
        || typeof h.path !== "string" || !/^M[MLZ0-9. ,+-]+Z$/.test(h.path)) return;
      const i = unmatched.findIndex((n) => h.pitch === n.pitch && h.voice === n.voice && h.alter === n.alter
        && Math.abs(h.duration - n.duration) < 1e-5);
      if (i < 0) return;
      unmatched.splice(i, 1);
    }
    lastX = x;
    lastBeat = beat;
  }
  return stops;
}

function parsePart(
  part: Element,
  info: ScorePartInfo,
  forcedTranspose?: number,
  map?: OmrMeasureMap,
): ParsedPart {
  let divisions = 1;
  let nominalMeasureDuration = 4;
  let timeSignature: ParsedMeasure["timeSignature"];
  let activeTimeKey: string | undefined;
  let transpose = forcedTranspose ?? 0;
  let keyFifths = 0;
  let activeKeyFifths = 0;
  const clefByStaff = new Map<string, string>();
  let currentLevel = unmarkedLevel;
  const loudnessMarks: LoudnessMark[] = [];
  /** The hairpins that have not stopped yet, by staff and number. */
  const openHairpins = new Map<string, { stop?: number }>();
  let measureAt = 0;
  let swings = false;
  /** The voices under a pizz., and whether those that no pizz. or arco names are. */
  let plucked = { others: false, voices: new Map<string, boolean>() };
  let onlyTimes: { bar: number; offset: number; times: OnlyTimes } | undefined;
  let pageIndex = 0;
  let systemIndex = 0;
  let activeEndingNumbers: number[] = [];
  const activeSlurs = new Set<string>();

  type PendingMeasureCurve = {
    onsets: MeasureOnset[];
    duration: number;
    multiRest: boolean;
    isSystemStart: boolean;
    hasStartTimeChange: boolean;
    startKeyChangeAccidentals: number;
    hasStartClefChange: boolean;
    repeatForward: boolean;
    repeatBackward: boolean;
    trailingGraceCount: number;
    trailingMidHeaderPad: number;
  };
  const pendingCurves: PendingMeasureCurve[] = [];
  const measures: ParsedMeasure[] = [];
  const partChildren = part.children;
  for (let pIndex = 0; pIndex < partChildren.length; pIndex += 1) {
    const measure = partChildren[pIndex];
    if (measure.localName !== "measure") continue;
    const sequenceIndex = measures.length;
    let print: Element | undefined;
    let hasNewPage = false;
    let hasNewSystem = false;
    let hasTimeSignature = false;
    let endingStops = false;
    let repeatForward = false;
    let repeatBackward = false;
    let repeatTimes = 2;
    let multiRest = false;
    let segno: string | undefined;
    let coda: string | undefined;
    let dalSegno: string | undefined;
    let toCoda: string | undefined;

    const recordSoundNavigation = (sound: Element): void => {
      if (segno === undefined) {
        const value = sound.getAttribute("segno")?.trim();
        if (value) segno = value;
      }
      if (coda === undefined) {
        const value = sound.getAttribute("coda")?.trim();
        if (value) coda = value;
      }
      if (dalSegno === undefined) {
        const value = sound.getAttribute("dalsegno")?.trim();
        if (value) dalSegno = value;
      }
      if (toCoda === undefined) {
        const value = sound.getAttribute("tocoda")?.trim();
        if (value) toCoda = value;
      }
    };

    type BeatAttrEvent =
      | { beat: number; order: number; kind: "key"; fifths: number; visible: boolean }
      | { beat: number; order: number; kind: "time"; timeKey: string; visible: boolean }
      | { beat: number; order: number; kind: "clef"; staff: string; clefKey: string; visible: boolean };

    let cursor = 0;
    let furthest = 0;
    /** The grace notes of each voice that are still waiting for the note they lead to. */
    const openGraces = new Map<string, Array<NonNullable<ParsedNote["grace"]>>>();
    const closeGraces = (voiceKey: string, ending = false): void => {
      const group = openGraces.get(voiceKey);
      if (!group) return;
      const count = group[group.length - 1].index + 1;
      for (const place of group) {
        place.count = count;
        if (ending) place.ending = true;
      }
      openGraces.delete(voiceKey);
    };
    let lastNoteStart = 0;
    /** Where this bar changes between pizz. and arco: in one voice, or in all, also in one that is read before them. */
    const pluckChanges: Array<{ offset: number; on: boolean; voice?: string }> = [];
    /** The chord being read, and the marks on any of its notes. */
    let chordNotes: ParsedNote[] = [];
    let chordMarks = new Set<string>();
    let hasStartTimeChange = false;
    let startKeyChangeAccidentals = 0;
    let hasStartClefChange = false;
    let pendingGraceCount = 0;
    let trailingGraceCount = 0;
    let trailingMidHeaderPad = 0;
    const notes: ParsedNote[] = [];
    /** The alterations written so far in this bar, by staff, letter and octave: they hold for an ornament's neighbour. */
    const barAlters = new Map<string, number>();
    const slotQuarterByOnset = new Map<number, number>();
    const stops = map?.measures[sequenceIndex]?.noteStops;
    const written = stops ? new Map<number, WrittenGlyph[]>() : undefined;
    const onsetMetaByKey = new Map<number, MeasureOnset>();
    const graceCountByKey = new Map<number, number>();
    const midHeaderPadByKey = new Map<number, number>();
    const attrEvents: BeatAttrEvent[] = [];
    const tempoMarks: TempoMark[] = [];
    const holds: ParsedMeasure["holds"] = [];
    const sectionLine = { atStart: false, atEnd: false };
    const pauses: number[] = [];
    let pausesAtEnd = false;

    // Beat where the pending grace run began, so a later <forward>/<backup>
    // cannot move the run away from the onset it decorates.
    let pendingGraceBeat = 0;
    const flushPendingGrace = (): void => {
      if (pendingGraceCount > 0) {
        const graceKey = Math.round(pendingGraceBeat * 1e6);
        graceCountByKey.set(graceKey, Math.max(graceCountByKey.get(graceKey) ?? 0, pendingGraceCount));
        pendingGraceCount = 0;
      }
    };

    const measureChildren = measure.children;
    for (let mIndex = 0; mIndex < measureChildren.length; mIndex += 1) {
      const item = measureChildren[mIndex];
      const tag = item.localName;

      if (tag === "print") {
        if (!print) print = item;
        if (item.getAttribute("new-page") === "yes") hasNewPage = true;
        if (item.getAttribute("new-system") === "yes") hasNewSystem = true;
        continue;
      }

      if (tag === "attributes") {
        let keyEl: Element | undefined;
        let divisionsEl: Element | undefined;
        let timeEl: Element | undefined;
        let transposeEl: Element | undefined;
        const clefEls: Element[] = [];
        const attrChildren = item.children;
        for (let ai = 0; ai < attrChildren.length; ai += 1) {
          const ac = attrChildren[ai];
          const aTag = ac.localName;
          if (!keyEl && aTag === "key") {
            keyEl = ac;
          } else if (!divisionsEl && aTag === "divisions") {
            divisionsEl = ac;
          } else if (!timeEl && aTag === "time") {
            timeEl = ac;
          } else if (!transposeEl && aTag === "transpose") {
            transposeEl = ac;
          } else if (aTag === "clef") {
            clefEls.push(ac);
          } else if (aTag === "measure-style") {
            const msChildren = ac.children;
            for (let mi = 0; mi < msChildren.length; mi += 1) {
              const mc = msChildren[mi];
              if (mc.localName === "multiple-rest" && finiteNumber(mc.textContent?.trim(), 0) > 1) {
                multiRest = true;
              }
            }
          }
        }
        if (keyEl) {
          keyFifths = finiteNumber(childText(keyEl, "fifths"), 0);
          attrEvents.push({
            beat: cursor,
            order: attrEvents.length,
            kind: "key",
            fifths: keyFifths,
            visible: keyEl.getAttribute("print-object") !== "no",
          });
        }
        if (divisionsEl) {
          const nextDivisions = finiteNumber(divisionsEl.textContent?.trim(), 0);
          if (nextDivisions > 0) divisions = nextDivisions;
        }
        if (timeEl) {
          if (timeEl.getAttribute("print-object") !== "no") hasTimeSignature = true;
          const counts: string[] = [];
          const units: number[] = [];
          let firstBeatTypeText = "";
          let hasBeatType = false;
          let hasSenzaMisura = false;
          const timeChildren = timeEl.children;
          for (let ti = 0; ti < timeChildren.length; ti += 1) {
            const tc = timeChildren[ti];
            const tTag = tc.localName;
            if (tTag === "beats") {
              counts.push(tc.textContent?.trim() ?? "");
            } else if (tTag === "beat-type") {
              const raw = tc.textContent;
              units.push(Number(raw));
              if (!hasBeatType) {
                hasBeatType = true;
                firstBeatTypeText = raw?.trim() ?? "";
              }
            } else if (tTag === "senza-misura") {
              hasSenzaMisura = true;
            }
          }
          const beats = counts.reduce((sum, count) => sum + parseBeatCount(count), 0);
          const beatType = units[0];
          timeSignature = counts.length === units.length && counts.length > 0
            && counts.every((count) => /^[1-9]\d*(\s*\+\s*[1-9]\d*)*$/.test(count))
            && Number.isSafeInteger(beats) && Number.isSafeInteger(beatType) && beatType > 0
            && units.every((unit) => unit === beatType) ? { beats, beatType } : undefined;
          if (!hasSenzaMisura) {
            const nominalBeats = parseBeatCount(counts[0] ?? "");
            const nominalBeatType = finiteNumber(firstBeatTypeText, 4);
            if (nominalBeats > 0 && nominalBeatType > 0) nominalMeasureDuration = nominalBeats * 4 / nominalBeatType;
          }
          const nextTimeKey = `${counts.join("+")}/${units.join("+")}${hasSenzaMisura ? ":s" : ""}`;
          attrEvents.push({
            beat: cursor,
            order: attrEvents.length,
            kind: "time",
            timeKey: nextTimeKey,
            visible: timeEl.getAttribute("print-object") !== "no",
          });
        }
        for (let ci = 0; ci < clefEls.length; ci += 1) {
          const clefEl = clefEls[ci];
          const clefStaff = clefEl.getAttribute("number")?.trim() || "1";
          const clefKey = `${childText(clefEl, "sign")}:${childText(clefEl, "line")}:${childText(clefEl, "clef-octave-change") || "0"}`;
          attrEvents.push({
            beat: cursor,
            order: attrEvents.length,
            kind: "clef",
            staff: clefStaff,
            clefKey,
            visible: clefEl.getAttribute("print-object") !== "no",
          });
        }
        if (forcedTranspose === undefined && transposeEl) {
          transpose = finiteNumber(childText(transposeEl, "chromatic"), 0)
            + finiteNumber(childText(transposeEl, "octave-change"), 0) * 12;
        }
        continue;
      }

      if (tag === "barline") {
        const atStart = item.getAttribute("location") === "left";
        const barChildren = item.children;
        for (let bi = 0; bi < barChildren.length; bi += 1) {
          const bc = barChildren[bi];
          const bTag = bc.localName;
          if (bTag === "ending") {
            const endingType = bc.getAttribute("type");
            if (endingType === "start") {
              activeEndingNumbers = parseEndingNumbers(bc.getAttribute("number"));
            } else if (endingType === "stop" || endingType === "discontinue") {
              endingStops = true;
            }
          } else if (bTag === "repeat") {
            const direction = bc.getAttribute("direction");
            if (direction === "forward") repeatForward = true;
            else if (direction === "backward") repeatBackward = true;
            const times = finiteNumber(bc.getAttribute("times"), 2);
            if (times > repeatTimes) repeatTimes = times;
            sectionLine[atStart ? "atStart" : "atEnd"] = true;
          } else if (bTag === "bar-style") {
            if (/^(light|heavy)-(light|heavy)$/.test(bc.textContent?.trim() ?? "")) sectionLine[atStart ? "atStart" : "atEnd"] = true;
          } else if (bTag === "fermata") {
            if (atStart) pauses.push(0);
            else pausesAtEnd = true;
          }
        }
        continue;
      }

      if (tag === "sound") {
        recordSoundNavigation(item);
        continue;
      }

      if (tag === "direction") {
        let firstSound: Element | undefined;
        let firstMetronome: Element | undefined;
        let offsetEl: Element | undefined;
        let level: number | undefined;
        let attack: { kind: "attack"; then?: number } | undefined;
        const texts: string[] = [];
        const hairpins: Element[] = [];
        const dirChildren = item.children;
        for (let di = 0; di < dirChildren.length; di += 1) {
          const dc = dirChildren[di];
          const dTag = dc.localName;
          if (dTag === "sound") {
            if (!firstSound) firstSound = dc;
            recordSoundNavigation(dc);
          } else if (!offsetEl && dTag === "offset") {
            offsetEl = dc;
          } else if (dTag === "direction-type") {
            const dtChildren = dc.children;
            for (let dti = 0; dti < dtChildren.length; dti += 1) {
              const dtc = dtChildren[dti];
              const dtTag = dtc.localName;
              if (dtTag === "dynamics") {
                const sign = dtc.children[0];
                const mark = loudnessSign(sign?.localName === "other-dynamics" ? sign.textContent?.trim().toLowerCase() ?? "" : sign?.localName ?? "");
                if (mark?.kind === "level") level ??= mark.velocity;
                else attack ??= mark;
              } else if (dtTag === "words") {
                texts.push(dtc.textContent ?? "");
              } else if (dtTag === "wedge") {
                hairpins.push(dtc);
              } else if (!firstMetronome && dtTag === "metronome") {
                firstMetronome = dtc;
              }
            }
          }
        }
        // Beside an sf or fp the number is the loudness of that one note.
        const soundDynamics = attack ? 0 : finiteNumber(firstSound?.getAttribute("dynamics"), 0);
        if (soundDynamics > 0) level = Math.max(.08, Math.min(1, soundDynamics / 127));
        if (level !== undefined) {
          currentLevel = level;
          loudnessMarks.push({ kind: "level", at: measureAt + cursor, velocity: level });
        }
        if (attack) {
          loudnessMarks.push({ ...attack, at: measureAt + cursor });
        }
        const offset = Math.max(0, cursor + finiteNumber(offsetEl?.textContent?.trim(), 0) / divisions);
        for (const hairpin of hairpins) {
          const name = `${childText(item, "staff")}:${hairpin.getAttribute("number") ?? ""}`;
          const type = hairpin.getAttribute("type");
          if (type === "stop") {
            const open = openHairpins.get(name);
            if (open) open.stop = measureAt + offset;
            openHairpins.delete(name);
          } else if (type === "crescendo" || type === "diminuendo") {
            const mark: LoudnessMark = { kind: "swell", at: measureAt + offset, direction: type === "crescendo" ? 1 : -1 };
            loudnessMarks.push(mark);
            openHairpins.set(name, mark);
          }
        }
        if (texts.length) {
          const printed = texts.join(" ").replace(/\s+/g, " ").trim();
          for (const word of scoreWords(printed)) {
            if (word.kind === "swell") loudnessMarks.push({ ...word, at: measureAt + offset });
            else if (word.kind === "swing") swings = word.on;
            else if (word.kind === "plucked") pluckChanges.push({ offset, on: word.on, voice: childText(item, "voice") || undefined });
            else if (word.kind === "onlyTimes") onlyTimes = { bar: sequenceIndex, offset, times: word };
            else if (word.kind === "everyTime") onlyTimes = undefined;
            else tempoMarks.push({ ...word, offset: "fromNextBar" in word ? Infinity : offset, printed });
          }
        }
        let tempo: number | null = null;
        const soundTempo = finiteNumber(firstSound?.getAttribute("tempo"), 0);
        if (soundTempo > 0) {
          tempo = soundTempo;
        }
        const mark = firstMetronome ? metronomeTempo(firstMetronome) : null;
        if (tempo === null && mark) tempo = mark.bpm;
        if (tempo !== null) {
          tempoMarks.push({ kind: "number", offset, bpm: tempo, printed: mark && Math.abs(mark.bpm - tempo) < 1 ? mark.printed : undefined });
        }
        continue;
      }

      if (tag === "backup" || tag === "forward") {
        flushPendingGrace();
        const offset = finiteNumber(childText(item, "duration"), 0) / divisions;
        cursor = tag === "backup" ? Math.max(0, cursor - offset) : cursor + offset;
        furthest = Math.max(furthest, cursor);
        continue;
      }

      if (tag !== "note") continue;

      const printObjectNo = item.getAttribute("print-object") === "no";
      let grace = false;
      let chord = false;
      let cue = false;
      let isRest = false;
      let durationEl: Element | undefined;
      let voiceEl: Element | undefined;
      let staffEl: Element | undefined;
      let pitchEl: Element | undefined;
      let unpitchedEl: Element | undefined;
      let tieStart = false;
      let tieStop = false;
      const marks = new Set<string>();
      let blowsAir = false;
      let hasFermata = false;
      let hasAccidental = false;
      let noteType = "";
      let tremoloType = "";
      let tremoloStrokes = 0;
      let ornamentSign = "";
      const ornamentAlters: { above?: number; below?: number } = {};
      let slurEntries: Array<{ number: string; type: string }> | null = null;

      const noteChildren = item.children;
      for (let ni = 0; ni < noteChildren.length; ni += 1) {
        const nc = noteChildren[ni];
        const nTag = nc.localName;
        if (nTag === "pitch") {
          if (!pitchEl) pitchEl = nc;
        } else if (nTag === "duration") {
          if (!durationEl) durationEl = nc;
        } else if (nTag === "voice") {
          if (!voiceEl) voiceEl = nc;
        } else if (nTag === "staff") {
          if (!staffEl) staffEl = nc;
        } else if (nTag === "chord") {
          chord = true;
        } else if (nTag === "grace") {
          grace = true;
        } else if (nTag === "cue") {
          cue = true;
        } else if (nTag === "rest") {
          isRest = true;
        } else if (nTag === "accidental") {
          hasAccidental = true;
        } else if (nTag === "type") {
          noteType = nc.textContent?.trim() ?? "";
        } else if (nTag === "notehead") {
          blowsAir = /^(?:diamond|x|cross)$/.test(nc.textContent?.trim() ?? "");
        } else if (nTag === "unpitched") {
          if (!unpitchedEl) unpitchedEl = nc;
        } else if (nTag === "tie") {
          const tieType = nc.getAttribute("type");
          if (tieType === "start") tieStart = true;
          else if (tieType === "stop") tieStop = true;
        } else if (nTag === "notations") {
          const notChildren = nc.children;
          for (let nti = 0; nti < notChildren.length; nti += 1) {
            const ntc = notChildren[nti];
            const ntTag = ntc.localName;
            if (ntTag === "slur") {
              if (!slurEntries) slurEntries = [];
              slurEntries.push({
                number: ntc.getAttribute("number") || "1",
                type: ntc.getAttribute("type") || "",
              });
            } else if (ntTag === "tied") {
              const tieType = ntc.getAttribute("type");
              if (tieType === "start") tieStart = true;
              else if (tieType === "stop") tieStop = true;
            } else if (ntTag === "articulations") {
              const artChildren = ntc.children;
              for (let arti = 0; arti < artChildren.length; arti += 1) marks.add(artChildren[arti].localName);
            } else if (ntTag === "fermata") {
              hasFermata = true;
            } else if (ntTag === "ornaments") {
              const sign = firstChild(ntc, "tremolo");
              if (sign) {
                tremoloType = sign.getAttribute("type") || "single";
                tremoloStrokes = finiteNumber(sign.textContent?.trim(), 0);
              }
              for (let oi = 0; oi < ntc.children.length; oi += 1) {
                const mark = ntc.children[oi];
                if (ornamentSigns.has(mark.localName)) ornamentSign ||= mark.localName;
                else if (mark.localName === "accidental-mark") {
                  const alter = accidentalAlters[mark.textContent?.trim() ?? ""];
                  ornamentAlters[mark.getAttribute("placement") === "below" ? "below" : "above"] ??= alter;
                }
              }
            }
          }
        }
      }

      const rawDuration = finiteNumber(durationEl?.textContent?.trim(), 0) / divisions;
      const duration = rawDuration > 0 ? rawDuration : grace ? .16 : 0;
      const noteStart = chord ? lastNoteStart : cursor;
      if (chord) {
        for (const mark of marks) chordMarks.add(mark);
      } else {
        chordMarks = marks;
        chordNotes = [];
      }
      // One engraved slot per distinct onset: a chord's members collapse onto
      // the slot their base note opened, and a rest is a `note` too, so it
      // claims a slot of its own.
      if (hasFermata && !grace) holds.push({ offset: noteStart, duration });
      if (marks.has("caesura")) pauses.push(noteStart + (grace ? 0 : duration));
      const slotKey = Math.round(noteStart * 1e6);
      slotQuarterByOnset.set(slotKey, Math.max(slotQuarterByOnset.get(slotKey) ?? 0, duration));
      if (!printObjectNo) {
        if (grace) {
          if (!chord) {
            if (pendingGraceCount === 0) pendingGraceBeat = noteStart;
            pendingGraceCount += 1;
          }
        } else {
          const existingOnset = onsetMetaByKey.get(slotKey);
          if (existingOnset) {
            existingOnset.hasAccidental = existingOnset.hasAccidental || hasAccidental;
            existingOnset.graceCount = Math.max(existingOnset.graceCount ?? 0, pendingGraceCount);
            existingOnset.isRest = Boolean(existingOnset.isRest) && isRest;
          } else {
            onsetMetaByKey.set(slotKey, {
              beat: noteStart,
              hasAccidental,
              graceCount: pendingGraceCount,
              isRest,
            });
          }
          pendingGraceCount = 0;
        }
      }
      const voice = voiceEl?.textContent?.trim() || "1";
      const staff = staffEl?.textContent?.trim() || "1";
      if (written && !grace && !printObjectNo) {
        const group = written.get(slotKey) ?? [];
        if (pitchEl) group.push({
          pitch: childText(pitchEl, "step") + childText(pitchEl, "octave"),
          voice, duration, alter: finiteNumber(childText(pitchEl, "alter"), 0),
        });
        if (isRest) group.push({ pitch: null, voice, duration, alter: 0 });
        written.set(slotKey, group);
      }
      const slurPrefix = `${voice}:${staff}:`;
      if (!grace && !chord) closeGraces(slurPrefix);
      const slurredBefore = hasActiveSlur(activeSlurs, slurPrefix);
      if (slurEntries) {
        for (let si = 0; si < slurEntries.length; si += 1) {
          if (slurEntries[si].type === "stop") activeSlurs.delete(`${slurPrefix}${slurEntries[si].number}`);
        }
        for (let si = 0; si < slurEntries.length; si += 1) {
          const sType = slurEntries[si].type;
          if (sType === "start" || sType === "continue") activeSlurs.add(`${slurPrefix}${slurEntries[si].number}`);
        }
      }
      const slurred = slurredBefore || slurEntries !== null;
      const legatoOut = hasActiveSlur(activeSlurs, slurPrefix);
      if (pitchEl) {
        barAlters.set(
          `${staff}:${childText(pitchEl, "step")}${childText(pitchEl, "octave")}`,
          finiteNumber(childText(pitchEl, "alter"), 0),
        );
      }
      if (!cue) {
        const midi = computePitch(pitchEl, unpitchedEl, transpose);
        let ornament: Ornament | undefined;
        if (ornamentSign && midi !== null && !grace) {
          const distance = (direction: 1 | -1, written: number | undefined): number => {
            if (!pitchEl) return 0;
            const { place, natural, keyAlter } = neighbourOf(pitchEl, direction, keyFifths);
            if (written !== undefined) barAlters.set(`${staff}:${place}`, written);
            return natural + (barAlters.get(`${staff}:${place}`) ?? keyAlter) + transpose - midi;
          };
          ornament = {
            sign: ornamentSign,
            up: distance(1, ornamentAlters.above),
            down: distance(-1, ornamentAlters.below),
          };
        }
        if (midi !== null && duration > 0) {
          let gracePlace: ParsedNote["grace"];
          if (grace) {
            const group = openGraces.get(slurPrefix) ?? [];
            const last = group[group.length - 1]?.index ?? -1;
            gracePlace = { index: chord ? Math.max(0, last) : last + 1, count: 1 };
            group.push(gracePlace);
            openGraces.set(slurPrefix, group);
          }
          const note: ParsedNote = {
            start: noteStart,
            duration,
            midi,
            level: currentLevel,
            accent: 1,
            ...(blowsAir ? { air: true as const } : {}),
            ...(onlyTimes && (onlyTimes.bar < sequenceIndex || noteStart > onlyTimes.offset - .001) ? { onlyTimes: onlyTimes.times } : {}),
            voice,
            staff,
            tieStart,
            tieStop,
            slurred,
            legatoOut,
            ...(gracePlace ? { grace: gracePlace } : {}),
            ...(tremoloStrokes > 0 && !grace ? {
              tremolo: {
                type: tremoloType,
                step: .5 ** (tremoloStrokes + (noteFlags[noteType] ?? 0)),
              },
            } : {}),
            ...(ornament ? { ornament } : {}),
          };
          notes.push(note);
          chordNotes.push(note);
          markChord(chordNotes, chordMarks);
        }
      }
      if (!chord) {
        lastNoteStart = noteStart;
        if (!grace) cursor += rawDuration;
      }
      // A grace note takes no time of its own: one after the last note must not make the bar longer.
      furthest = Math.max(furthest, noteStart + (grace ? 0 : duration));
    }
    flushPendingGrace();
    for (const voiceKey of [...openGraces.keys()]) closeGraces(voiceKey, true);
    pluckChanges.sort((a, b) => a.offset - b.offset);
    for (const note of notes) {
      const change = pluckChanges.findLast(({ offset, voice }) => offset < note.start + .001 && (!voice || voice === note.voice));
      if (change?.on ?? plucked.voices.get(note.voice) ?? plucked.others) note.plucked = true;
    }
    for (const { on, voice } of pluckChanges) {
      if (voice) plucked.voices.set(voice, on);
      else plucked = { others: on, voices: new Map() };
    }
    attrEvents.sort((a, b) => (a.beat - b.beat) || (a.order - b.order));
    for (let ei = 0; ei < attrEvents.length; ei += 1) {
      const ev = attrEvents[ei];
      let pad = 0;
      if (ev.kind === "key") {
        if (ev.visible && ev.fifths !== activeKeyFifths) {
          const acc = Math.max(Math.abs(ev.fifths), Math.abs(ev.fifths - activeKeyFifths));
          if (ev.beat <= 1e-4) {
            if (acc > startKeyChangeAccidentals) startKeyChangeAccidentals = acc;
          } else {
            pad = headerWidthPad(false, acc, false);
          }
        }
        activeKeyFifths = ev.fifths;
      } else if (ev.kind === "time") {
        if (ev.visible && ev.timeKey !== activeTimeKey) {
          if (ev.beat <= 1e-4) {
            hasStartTimeChange = true;
          } else {
            pad = headerWidthPad(true, 0, false);
          }
        }
        activeTimeKey = ev.timeKey;
      } else {
        const prevClefKey = clefByStaff.get(ev.staff);
        const changed = ev.visible
          && ev.staff === "1"
          && (prevClefKey !== undefined ? ev.clefKey !== prevClefKey : (sequenceIndex > 0 && ev.clefKey !== "G:2:0"));
        if (changed) {
          if (ev.beat <= 1e-4) {
            hasStartClefChange = true;
          } else {
            pad = headerWidthPad(false, 0, true);
          }
        }
        clefByStaff.set(ev.staff, ev.clefKey);
      }
      if (pad > 0) {
        const attrKey = Math.round(ev.beat * 1e6);
        midHeaderPadByKey.set(attrKey, (midHeaderPadByKey.get(attrKey) ?? 0) + pad);
      }
    }

    const orderedOnsets = Array.from(onsetMetaByKey.entries()).sort(([a], [b]) => a - b);
    for (const [graceKey, count] of graceCountByKey.entries()) {
      const target = orderedOnsets.find(([onsetKey]) => onsetKey >= graceKey - 100);
      if (target) {
        target[1].graceCount = Math.max(target[1].graceCount ?? 0, count);
      } else {
        trailingGraceCount = Math.max(trailingGraceCount, count);
      }
    }
    for (const [attrKey, pad] of midHeaderPadByKey.entries()) {
      const target = orderedOnsets.find(([onsetKey]) => onsetKey >= attrKey - 100);
      if (target) {
        target[1].midBarHeaderPad = (target[1].midBarHeaderPad ?? 0) + pad;
      } else {
        trailingMidHeaderPad += pad;
      }
    }

    const isSystemStart = sequenceIndex === 0 || hasNewPage || hasNewSystem;
    if (sequenceIndex > 0 && hasNewPage) {
      pageIndex += 1;
      systemIndex = 0;
    } else if (sequenceIndex > 0 && hasNewSystem) {
      systemIndex += 1;
    }

    const endingNumbers = [...activeEndingNumbers];
    if (endingStops) activeEndingNumbers = [];

    const printedLabel = measure.getAttribute("number")?.trim() || String(sequenceIndex + 1);
    const numericLabel = Number(printedLabel);
    const printedNumber = Number.isFinite(numericLabel) ? numericLabel : sequenceIndex + 1;
    const implicit = measure.getAttribute("implicit") === "yes" || printedNumber === 0;
    const contentDuration = Math.max(cursor, furthest);
    const duration = implicit
      ? Math.max(contentDuration, .25)
      : Math.max(contentDuration, nominalMeasureDuration, .25);
    const systemLayout = print ? firstChild(print, "system-layout") : undefined;
    const systemMargins = systemLayout ? firstChild(systemLayout, "system-margins") : undefined;

    pendingCurves.push({
      onsets: orderedOnsets.map(([, onset]) => onset),
      duration,
      multiRest,
      isSystemStart,
      hasStartTimeChange,
      startKeyChangeAccidentals,
      hasStartClefChange,
      repeatForward,
      repeatBackward,
      trailingGraceCount,
      trailingMidHeaderPad,
    });
    measures.push({
      ...(stops && written ? { noteStops: matchingStops(stops, written, duration) } : {}),
      sequenceIndex,
      printedNumber,
      printedLabel,
      printedMeasureId: `measure-${sequenceIndex}`,
      at: measureAt,
      duration,
      timeSignature,
      notes: playTremolos(notes),
      tempoMarks,
      holds,
      sectionLine: { atStart: sectionLine.atStart || Boolean(coda), atEnd: sectionLine.atEnd || Boolean(dalSegno) },
      pauses: pausesAtEnd ? [...pauses, duration] : pauses,
      swings,
      repeatForward,
      repeatBackward,
      repeatTimes,
      endingNumbers,
      segno,
      coda,
      dalSegno,
      toCoda,
      pageIndex,
      systemIndex,
      layoutVisible: sequenceIndex === 0 || measure.hasAttribute("width"),
      layoutWidth: Math.max(0, finiteNumber(measure.getAttribute("width"), 0)),
      slotQuarters: Array.from(slotQuarterByOnset.entries())
        .sort(([a], [b]) => a - b)
        .map(([, quarters]) => quarters),
      multiRest,
      systemLeftMargin: finiteNumber(childText(systemMargins, "left-margin"), NaN),
      systemRightMargin: finiteNumber(childText(systemMargins, "right-margin"), NaN),
      topSystemDistance: finiteNumber(childText(systemLayout, "top-system-distance"), NaN),
      systemDistance: finiteNumber(childText(systemLayout, "system-distance"), NaN),
      systemHeader: { sequenceIndex, keyFifths, hasTimeSignature },
    });
    measureAt += duration;
    // The repeat sign, or the first whole bar of rest after it, ends what "2nd time only" is about.
    if (onlyTimes && (repeatBackward || (onlyTimes.bar < sequenceIndex && !notes.length))) onlyTimes = undefined;
  }

  for (let i = 0; i < measures.length; i += 1) {
    const cur = pendingCurves[i];
    const next = i + 1 < pendingCurves.length ? pendingCurves[i + 1] : undefined;
    const nextCautionary = Boolean(next && next.isSystemStart);
    measures[i].beatCurve = buildMeasureBeatCurve(cur.onsets, cur.duration, {
      multiRest: cur.multiRest,
      hasMidTime: !cur.isSystemStart && cur.hasStartTimeChange,
      midKeyAccidentals: !cur.isSystemStart ? cur.startKeyChangeAccidentals : 0,
      hasMidClef: !cur.isSystemStart && cur.hasStartClefChange,
      hasRepeatForward: cur.repeatForward,
      hasRepeatBackward: cur.repeatBackward,
      trailingGraceCount: cur.trailingGraceCount,
      trailingMidHeaderPad: cur.trailingMidHeaderPad,
      cautionaryRightTime: nextCautionary && next!.hasStartTimeChange,
      cautionaryRightKeyAccidentals: nextCautionary ? next!.startKeyChangeAccidentals : 0,
      cautionaryRightClef: nextCautionary && next!.hasStartClefChange,
    });
  }

  const loudness = partLoudness(loudnessMarks, entriesAfterRests(measures));
  for (const measure of measures) {
    for (const note of measure.notes) if (!note.grace) note.attack = loudness.attackAt(measure.at + note.start);
  }
  return { info, measures, loudness };
}

function parseScore(xmlText: string, forcedTranspose?: number, map?: OmrMeasureMap): ParsedScore {
  const xml = parseXml(xmlText);
  const root = xml.documentElement;
  const infos = scorePartInfo(xml);
  const defaults = firstChild(root, "defaults");
  const pageLayout = defaults ? firstChild(defaults, "page-layout") : undefined;
  const margins = pageLayout ? firstChild(pageLayout, "page-margins") : undefined;
  const parts: ParsedPart[] = [];
  const rootChildren = root.children;
  for (let i = 0; i < rootChildren.length; i += 1) {
    const child = rootChildren[i];
    if (child.localName !== "part") continue;
    const index = parts.length;
    const id = child.getAttribute("id") ?? `part-${index + 1}`;
    const fallback: ScorePartInfo = {
      id,
      name: `聲部 ${index + 1}`,
      instrumentFamily: "other",
    };
    parts.push(parsePart(child, infos.get(id) ?? fallback, forcedTranspose, index === 0 ? map : undefined));
  }
  return {
    parts,
    pageWidth: Math.max(1, finiteNumber(childText(pageLayout, "page-width"), 1000)),
    pageHeight: Math.max(1, finiteNumber(childText(pageLayout, "page-height"), 1400)),
    topMargin: Math.max(0, finiteNumber(childText(margins, "top-margin"), 60)),
  };
}

function fallbackRawMeasureRects(score: ParsedScore, measures: ParsedMeasure[]): OmrMeasureMap["measures"] {
  const pageSystems = new Map<number, Map<number, ParsedMeasure[]>>();
  for (const measure of measures.filter((item) => item.layoutVisible)) {
    if (!pageSystems.has(measure.pageIndex)) pageSystems.set(measure.pageIndex, new Map());
    const systems = pageSystems.get(measure.pageIndex)!;
    if (!systems.has(measure.systemIndex)) systems.set(measure.systemIndex, []);
    systems.get(measure.systemIndex)!.push(measure);
  }

  const result: OmrMeasureMap["measures"] = [];
  let sequenceIndex = 0;
  for (const [pageIndex, systemMap] of pageSystems) {
    const systems = Array.from(systemMap.values());
    let previousStaffTop = 0;
    systems.forEach((systemMeasures, systemOffset) => {
      const first = systemMeasures[0];
      let staffTop: number;
      if (systemOffset === 0 && Number.isFinite(first.topSystemDistance)) {
        staffTop = (score.topMargin + (first.topSystemDistance ?? 0)) / score.pageHeight;
      } else if (systemOffset > 0 && Number.isFinite(first.systemDistance)) {
        staffTop = previousStaffTop + (40 + (first.systemDistance ?? 0)) / score.pageHeight;
      } else {
        staffTop = .1 + systemOffset * .82 / Math.max(1, systems.length);
      }
      previousStaffTop = staffTop;
      const left = Number.isFinite(first.systemLeftMargin)
        ? Math.max(0, (first.systemLeftMargin ?? 0) / score.pageWidth)
        : .05;
      const right = Number.isFinite(first.systemRightMargin)
        ? Math.max(0, (first.systemRightMargin ?? 0) / score.pageWidth)
        : .05;
      const availableWidth = Math.max(.2, 1 - left - right);
      const fallbackWidth = availableWidth / Math.max(1, systemMeasures.length);
      const totalWeight = systemMeasures.reduce((sum, measure) => sum + (measure.layoutWidth || fallbackWidth), 0);
      let x = left;
      for (const measure of systemMeasures) {
        const width = availableWidth * (measure.layoutWidth || fallbackWidth) / Math.max(.001, totalWeight);
        result.push({
          pageIndex,
          sequenceIndex: sequenceIndex++,
          rect: {
            x,
            y: Math.max(0, staffTop - .018),
            width,
            height: Math.min(.06, Math.max(.035, 95 / score.pageHeight)),
          },
        });
        x += width;
      }
    });
  }
  return result;
}

const IDENTICAL_RECT_TOLERANCE = 1e-6;

function isSameMappedRect(
  group: MeasureRect,
  source: OmrMeasureMap["measures"][number],
): boolean {
  return (
    group.pageIndex === source.pageIndex
    && Math.abs(group.rect.x - source.rect.x) <= IDENTICAL_RECT_TOLERANCE
    && Math.abs(group.rect.y - source.rect.y) <= IDENTICAL_RECT_TOLERANCE
    && Math.abs(group.rect.width - source.rect.width) <= IDENTICAL_RECT_TOLERANCE
    && Math.abs(group.rect.height - source.rect.height) <= IDENTICAL_RECT_TOLERANCE
  );
}

/**
 * `layoutVisible` reads MusicXML's engraving hint `width`, which only survives
 * when the file came straight out of the recognizer. A hand-rebuilt part can
 * carry one rectangle per measure and no `width` at all; grouping by the hint
 * would then collapse the whole piece into the first rectangle. One rectangle
 * per measure is already an unambiguous pairing, so trust the count instead,
 * while collapsing consecutive identical rectangles (an expanded multi-measure
 * rest sharing one printed box) into a single clickable hotspot.
 */
export function attachMeasureIdentities(
  measures: ParsedMeasure[],
  rawRects: OmrMeasureMap["measures"],
): MeasureRect[] {
  const oneRectPerMeasure = rawRects.length === measures.length;
  const groups: Array<MeasureRect & { printedMeasureIds: string[] }> = [];
  let rawIndex = -1;
  let current: (MeasureRect & { printedMeasureIds: string[] }) | undefined;
  for (const measure of measures) {
    if (oneRectPerMeasure || measure.layoutVisible || !current) {
      rawIndex += 1;
      const source = rawRects[rawIndex];
      if (!source) {
        current = undefined;
        continue;
      }
      if (oneRectPerMeasure && current && isSameMappedRect(current, source)) {
        current.printedMeasureIds.push(measure.printedMeasureId);
        const span = current.noteStops?.[0]?.span;
        if (!span || measure.noteStops?.[0]?.span !== span) delete current.noteStops;
        current.beatCurve = undefined;
        continue;
      }
      current = {
        printedMeasureId: measure.printedMeasureId,
        printedMeasureIds: [measure.printedMeasureId],
        printedNumber: measure.printedNumber,
        pageIndex: source.pageIndex,
        rect: source.rect,
        ...(oneRectPerMeasure && measure.noteStops ? { noteStops: measure.noteStops } : {}),
        ...(measure.beatCurve ? { beatCurve: measure.beatCurve } : {}),
      };
      groups.push(current);
    } else {
      current.printedMeasureIds.push(measure.printedMeasureId);
      current.beatCurve = undefined;
    }
  }
  for (const group of groups) {
    const span = group.noteStops?.[0]?.span;
    if (span && group.printedMeasureIds.length !== span) delete group.noteStops;
  }
  return groups;
}

function backgroundMeasureFor(
  part: ParsedPart,
  mainMeasure: ParsedMeasure,
  labelIndexCache: WeakMap<ParsedPart, Map<string, ParsedMeasure>>,
): ParsedMeasure | undefined {
  const sameIndex = part.measures[mainMeasure.sequenceIndex];
  if (sameIndex?.printedLabel === mainMeasure.printedLabel) return sameIndex;
  let byLabel = labelIndexCache.get(part);
  if (!byLabel) {
    byLabel = new Map<string, ParsedMeasure>();
    for (let i = 0; i < part.measures.length; i += 1) {
      const m = part.measures[i];
      if (!byLabel.has(m.printedLabel)) byLabel.set(m.printedLabel, m);
    }
    labelIndexCache.set(part, byLabel);
  }
  return byLabel.get(mainMeasure.printedLabel) ?? sameIndex;
}

/** How long a grace note sounds, in quarters, when the note before it leaves the room. */
const graceBeats = .16;

/**
 * Give grace notes their own moment: just before the beat of the note they lead to, taken from the end of the
 * note before (at most half of it). With nothing before them they start on the beat, and their note follows.
 * Returns the notes with their real starts; `lastNotes` holds what each voice played last, across bars.
 */
function placeGraceNotes(
  notes: ParsedNote[],
  baseBeat: number,
  scale: number,
  lastNotes: Map<string, NoteEvent[]>,
  partId: string,
): ParsedNote[] {
  if (!notes.some((note) => note.grace)) return notes;
  const placed: ParsedNote[] = [];
  /** Per voice: where its last note in this bar started, and how far its next note is pushed back. */
  const previousStart = new Map<string, number>();
  const pushed = new Map<string, { start: number; by: number }>();
  let step = 0;
  let first = 0;
  for (const note of notes) {
    const voiceKey = `${partId}:${note.voice}:${note.staff}`;
    if (!note.grace) {
      const push = pushed.get(voiceKey);
      const by = push && Math.abs(push.start - note.start) < .001 ? Math.min(push.by, note.duration / 2) : 0;
      placed.push(by ? { ...note, start: note.start + by, duration: note.duration - by } : note);
      previousStart.set(voiceKey, note.start);
      continue;
    }
    if (note.grace.index === 0) {
      const wanted = note.grace.count * graceBeats;
      const inThisBar = previousStart.get(voiceKey);
      const before = lastNotes.get(voiceKey)?.[0]?.startBeat;
      const room = inThisBar !== undefined ? (note.start - inThisBar) / 2
        : before !== undefined ? (note.start - (before - baseBeat) / scale) / 2
        : note.start + baseBeat / scale;
      const taken = room > .001 ? Math.min(wanted, room) : 0;
      if (!taken) pushed.set(voiceKey, { start: note.start, by: wanted });
      step = (taken || wanted) / note.grace.count;
      first = note.start - taken;
    }
    placed.push({
      ...note,
      start: first + note.grace.index * step,
      duration: step,
      ...(first < note.start && !note.grace.ending ? { grace: { ...note.grace, leadsTo: note.start } } : {}),
    });
  }
  return placed;
}

function appendNotes(
  output: NoteEvent[],
  activeTies: Map<string, TieState>,
  notes: ParsedNote[],
  options: {
    baseBeat: number;
    measureDuration: number;
    sourceMeasureIndex: number;
    /** Where this bar is in the part's loudness. */
    printedAt: number;
    loudness: PartLoudness;
    part: ScorePartInfo;
    track: TrackName;
    scale?: number;
    /** What each voice played last; shared by all bars of the performance. */
    lastNotes: Map<string, NoteEvent[]>;
    /** The notes with an ornament, for playOrnaments. */
    ornaments: Map<NoteEvent, PlayedOrnament>;
  },
): void {
  const scale = options.scale ?? 1;
  const barEnd = options.printedAt + options.measureDuration / scale;
  const stretches = options.loudness.stretches.filter(({ from, to }) => from < barEnd && to > options.printedAt);
  const sounding = (level: number, accent: number): number => (
    Math.max(.08, Math.min(1, level * accent)) * (options.track === "background" ? .72 : 1)
  );
  const swellOf = (moments: Array<{ at: number; velocity: number }>, accent: number) => moments.map(({ at, velocity }) => ({
    beat: options.baseBeat + (at - options.printedAt) * scale,
    velocity: sounding(velocity, accent),
  }));
  for (const [key, state] of activeTies) {
    if (state.endBeat < options.baseBeat - .01) activeTies.delete(key);
  }
  for (const note of placeGraceNotes(notes, options.baseBeat, scale, options.lastNotes, options.part.id)) {
    const startBeat = options.baseBeat + note.start * scale;
    const voiceKey = `${options.part.id}:${note.voice}:${note.staff}`;
    const last = options.lastNotes.get(voiceKey);
    if (note.grace) {
      for (const event of last ?? []) {
        if (event.startBeat < startBeat - .001) {
          event.durationBeats = Math.min(event.durationBeats, startBeat - event.startBeat);
        }
      }
    }
    const rawEnd = startBeat + note.duration * scale;
    // A slur joins different pitches rather than merging them like a tie.  A
    // tiny overlap removes the artificial gap left by the synth envelope,
    // including when the slur crosses a barline.
    // The first notes of a tie sound for their full length: a dot is for its end.
    const share = note.tieStart ? undefined : note.short;
    const legatoOverlap = note.legatoOut && !note.tieStart && !share ? .03 : 0;
    const endBeat = Math.min(
      options.baseBeat + options.measureDuration + legatoOverlap,
      rawEnd + legatoOverlap,
    );
    if (endBeat <= startBeat + .001) continue;
    // A grace note may start before its bar, and the bar printed before this one need not be the one played before it.
    const written = note.written ?? note;
    const from = options.printedAt + Math.max(0, written.start);
    const to = Math.max(from, options.printedAt + written.start + written.duration);
    const tieKey = `${options.part.id}:${note.voice}:${note.staff}:${note.midi}`;
    const active = activeTies.get(tieKey);
    const canContinue = Boolean(
      note.tieStop
      && active
      && [active.sourceMeasureIndex, active.sourceMeasureIndex + 1].includes(options.sourceMeasureIndex)
      && Math.abs(active.endBeat - startBeat) < .04,
    );
    if (canContinue && active) {
      const ornament = options.ornaments.get(active.event);
      if (ornament && !note.tieStart && !note.ornament && note.duration <= .5) ornament.until = startBeat;
      active.event.durationBeats = Math.max(
        share ? 0 : active.event.durationBeats,
        startBeat + (endBeat - startBeat) * (share ?? 1) - active.event.startBeat,
      );
      active.event.legato = active.event.legato || note.slurred;
      if (active.level !== undefined) {
        const { startBeat: first, swell } = active.event;
        const lastBeat = swell?.[swell.length - 1].beat ?? first;
        const last = { at: options.printedAt + (lastBeat - options.baseBeat) / scale, velocity: active.level };
        const moments = followLoudness(stretches, last, from, to);
        if (moments.length) {
          active.event.swell = [...active.event.swell ?? [], ...swellOf(moments, active.accent)];
          active.level = moments[moments.length - 1].velocity;
        }
      }
      active.endBeat = endBeat;
      active.sourceMeasureIndex = options.sourceMeasureIndex;
      if (!note.tieStart) activeTies.delete(tieKey);
      continue;
    }

    const rawDuration = endBeat - startBeat;
    const { velocity, moments, held } = noteLoudness(stretches, note, from, to);
    const event: NoteEvent = {
      startBeat,
      durationBeats: note.tieStart ? rawDuration : Math.max(.04, rawDuration * (share ?? .96)),
      midi: note.midi,
      velocity: sounding(velocity, note.accent),
      ...(moments.length ? { swell: swellOf(moments, note.accent) } : {}),
      // On a string instrument such a head is a harmonic.
      ...(note.air && options.track === "part" && options.part.instrumentFamily === "woodwind" ? { air: note.air } : {}),
      ...(note.plucked && options.track === "part" && options.part.instrumentFamily === "strings" ? { plucked: note.plucked } : {}),
      track: options.track,
      legato: note.slurred,
      ...(note.grace?.leadsTo !== undefined ? { leadsTo: options.baseBeat + note.grace.leadsTo * scale } : {}),
      instrumentFamily: options.part.instrumentFamily ?? familyForPart(
        [options.part.name, options.part.abbreviation, options.part.instrumentName].filter(Boolean).join(" "),
        options.part.midiProgram,
        options.part.midiChannel,
      ),
      midiProgram: options.part.midiProgram ?? undefined,
      partId: options.part.id,
      partName: options.part.name,
    };
    output.push(event);
    // The full scores are read by machine, and the turns and mordents found in them were slurs: only trills count there.
    if (note.ornament && (options.track === "part" || note.ornament.sign === "trill-mark")) {
      options.ornaments.set(event, { ...note.ornament });
    }
    if (last && Math.abs(last[0].startBeat - startBeat) < .001) last.push(event);
    else options.lastNotes.set(voiceKey, [event]);
    // Keep the immediately preceding matching note as a repair candidate too.
    // OMR sometimes recognizes only the tie-stop end of a printed tie; that
    // explicit stop is still enough to join it safely when pitch, voice,
    // staff, time and adjacent source measure all agree.
    activeTies.set(tieKey, {
      event,
      endBeat,
      sourceMeasureIndex: options.sourceMeasureIndex,
      accent: note.accent,
      level: held ? undefined : moments[moments.length - 1]?.velocity ?? velocity,
    });
  }
}

/** How many notes a second an ornament plays, whatever the tempo. */
const ornamentRate = 13;

/**
 * Write trills, turns and mordents out as the notes they stand for. It works on the notes as they sound, after ties
 * have joined them and grace notes have taken their time, so a trill runs on over its ties and stops for its ending.
 */
function playOrnaments(events: NoteEvent[], ornaments: Map<NoteEvent, PlayedOrnament>, tempoMap: TempoPoint[]): NoteEvent[] {
  if (!ornaments.size) return events;
  return events.flatMap((event) => {
    const ornament = ornaments.get(event);
    if (!ornament) return [event];
    // On percussion a trill sign is a roll.
    const drum = event.instrumentFamily === "percussion";
    const up = drum ? 0 : ornament.up;
    const down = drum ? 0 : ornament.down;
    const bpm = tempoMap.reduce((found, point) => (point.beat <= event.startBeat + .001 ? point.bpm : found), tempoMap[0]?.bpm ?? legacyPlaybackBpm);
    const quick = bpm / 60 / ornamentRate;
    const length = event.durationBeats;
    /** Each note's distance from the written one, and where it starts; the last one lasts as long as the note. */
    let played: Array<[distance: number, start: number]>;
    if (ornament.sign === "trill-mark") {
      const until = ornament.until ?? event.startBeat + length;
      const trilled = until - event.startBeat;
      // The fingers do not slow down with the band: in a rit. the notes are as quick as before, only fewer to the beat.
      const slows = tempoMap.some(({ beat, passing }) => passing && beat > event.startBeat + .001 && beat < until - .001);
      const from = slows ? scoreSecondsAtBeat(event.startBeat, tempoMap, bpm) : 0;
      const seconds = slows ? scoreSecondsAtBeat(until, tempoMap, bpm) - from : 0;
      const count = Math.max(3, 2 * Math.round(((slows ? seconds * ornamentRate : trilled / quick) - 1) / 2) + 1); // odd: it ends on the written note
      played = Array.from({ length: count }, (_, index) => [index % 2 ? up : 0, slows
        ? beatAtScoreSeconds(from + index * seconds / count, tempoMap, bpm) - event.startBeat : index * trilled / count]);
    } else {
      const turn = ornament.sign.includes("inverted-turn") ? [down, 0, up, 0] : [up, 0, down, 0];
      const figure = ornament.sign.endsWith("turn") ? turn : [0, ornament.sign === "mordent" ? down : up, 0];
      const delayed = ornament.sign.startsWith("delayed");
      const step = Math.min(quick, length / (figure.length + (delayed ? 2 : 1)));
      const first = delayed ? length - step * figure.length : 0;
      played = figure.map((distance, index) => [distance, first + index * step]);
      if (delayed) played.unshift([0, 0]);
    }
    return played.map(([distance, start], index) => {
      const end = index < played.length - 1 ? Math.min(length, played[index + 1][1] + .03) : length;
      return {
        ...event,
        midi: event.midi + distance,
        startBeat: event.startBeat + start,
        durationBeats: end - start,
        legato: true,
        ...(event.swell ? swellBetween(event, event.startBeat + start, event.startBeat + end) : {}),
      };
    });
  });
}

/** How long a bar of this time signature is, in quarters. */
function fullDuration({ timeSignature, duration }: ParsedMeasure): number {
  return timeSignature ? timeSignature.beats * 4 / timeSignature.beatType : duration;
}

/**
 * What a bar lacks at its start, in quarters. A pickup, to the piece or to a section, is the end of a bar, so its beats
 * are counted from there. A short bar that closes the piece or a repeat, or that the next short bar completes, is the
 * start of one.
 */
function missingAtStart(measure: ParsedMeasure, next: ParsedMeasure | undefined): number {
  const full = fullDuration(measure);
  const completedByNext = next !== undefined && next.duration < fullDuration(next) - .001
    && measure.duration + next.duration <= full + .001;
  const startsBar = !next || measure.repeatBackward || completedByNext;
  return startsBar ? 0 : Math.max(0, full - measure.duration);
}

/** Where the score metronome clicks in a bar, in quarters from its start: the beats of its time signature. */
function measureClicks(measure: ParsedMeasure, next: ParsedMeasure | undefined): Array<{ offset: number; accent: boolean }> {
  const signature = measure.timeSignature;
  const beat = signature ? beatInQuarters(signature) : 1;
  const missing = missingAtStart(measure, next);
  const clicks: Array<{ offset: number; accent: boolean }> = [];
  for (let index = Math.ceil((missing - .001) / beat); index * beat - missing < measure.duration - .001; index += 1) {
    clicks.push({ offset: Math.max(0, index * beat - missing), accent: index === 0 });
  }
  return clicks;
}

/** The notes of a swung bar where they are played. */
function swungNotes(notes: ParsedNote[], missing: number): ParsedNote[] {
  const played = swingOf(notes.filter(({ grace }) => !grace), missing);
  return notes.map((note) => {
    const start = played(note.start);
    return {
      ...note, start, duration: note.grace ? note.duration : played(note.start + note.duration) - start,
      written: { start: note.start, duration: note.duration },
    };
  });
}

/** A swung bar as it is played: what is printed over a note, and the playhead, stay with it. */
function swungMeasure(measure: ParsedMeasure, missing: number): ParsedMeasure {
  const played = swingOf(measure.notes.filter(({ grace }) => !grace), missing);
  return {
    ...measure,
    notes: swungNotes(measure.notes, missing),
    holds: measure.holds.map(({ offset, duration }) => ({ offset: played(offset), duration: played(offset + duration) - played(offset) })),
    pauses: measure.pauses.map(played),
    noteStops: measure.noteStops?.map((stop) => ({ ...stop, beat: played(stop.beat) })),
    beatCurve: measure.beatCurve?.map(([beat, x]) => [played(beat * measure.duration) / measure.duration, x]),
  };
}

/** Where a meter is counted in dotted quarters or in eighths, eighths have nothing to swing in. */
function countsInQuarters({ timeSignature }: ParsedMeasure): boolean {
  return !timeSignature || beatInQuarters(timeSignature) % 1 === 0;
}

/** Whether a note sounds the `pass`th time of `passes` through its bar. A time that never comes is one written out elsewhere. */
function soundsThen({ onlyTimes }: ParsedNote, pass: number, passes: number): boolean {
  if (!onlyTimes || passes < 2) return true;
  const times = onlyTimes.times.map((time) => (time === "last" ? passes : time)).filter((time) => time <= passes);
  return !times.length || times.includes(pass) === onlyTimes.played;
}

/** Nothing sounds from here to the beat: a note that would is cut short, and so is its trill. */
function silenceBefore(beat: number, from: number, events: NoteEvent[], ornaments: Map<NoteEvent, PlayedOrnament>): void {
  for (const event of events) {
    if (event.startBeat >= from || event.startBeat + event.durationBeats <= from) continue;
    event.durationBeats = from - event.startBeat;
    const ornament = ornaments.get(event);
    if (ornament?.until !== undefined && ornament.until > from && ornament.until <= beat) ornament.until = from;
  }
}

export function songDataFromMusicXml(
  xmlText: string,
  manifest: SongManifest,
  options: SongDataOptions = {},
): PracticeSongData {
  const normalizedManifest = normalizeSongManifest(manifest);
  const instrument = INSTRUMENTS[normalizedManifest.instrument];
  // The part transposes by its instrument (Clarinet 3 is always in B♭), even when OMR labels it as "Voice".
  const map = options.measureMap;
  const partScore = parseScore(xmlText, instrument.transposeSemitones, map?.source === "pdf-vector-v1" ? map : undefined);
  const ownPart = partScore.parts[0];
  if (!ownPart?.measures.length) throw new Error(withPart("MusicXML 裡找不到{part}聲部或小節", instrument.id));
  // Whatever the OMR named it, the part is played by its instrument: the GM program picks its samples.
  const ownPartInfo: ScorePartInfo = { ...ownPart.info, midiProgram: instrument.midiProgram, instrumentFamily: instrument.family };

  const pickups = ownPart.measures.map((measure, index) => missingAtStart(measure, ownPart.measures[index + 1]));
  ownPart.measures = ownPart.measures.map((measure, index) => (
    measure.swings && countsInQuarters(measure) ? swungMeasure(measure, pickups[index]) : measure
  ));
  const order = performanceOrder(ownPart.measures);
  const timeline: MeasureOccurrence[] = [];
  const partEvents: NoteEvent[] = [];
  const backgroundEvents: NoteEvent[] = [];
  const metronomeEvents: NoteEvent[] = [];
  let tempoMap: TempoPoint[] = [];
  /** The beats the music stops before, and the bar whose end or middle that is. */
  const pauses: Array<{ beat: number; bar: ParsedMeasure }> = [];
  const partTies = new Map<string, TieState>();
  const lastNotes = new Map<string, NoteEvent[]>();
  const ornaments = new Map<NoteEvent, PlayedOrnament>();
  let beat = 0;
  const opening = openingTempo(ownPart.measures)
    ?? partScore.parts.slice(1).map((part) => openingTempo(part.measures)).find((tempo) => tempo?.isNumber);
  // A speed someone set for this song goes before the usual speed of a word.
  const scoreTempo = opening?.isNumber ? opening.bpm : normalizedManifest.bpmIsFallback ? undefined : normalizedManifest.bpm;
  const baseTempo = scoreTempo ?? opening?.bpm ?? legacyPlaybackBpm;
  const speeds = tempoPlan(ownPart.measures, baseTempo);
  const passCounts = new Map<number, number>();
  const passes = new Map<number, number>();
  for (const measureIndex of order) passes.set(measureIndex, (passes.get(measureIndex) ?? 0) + 1);

  let backgroundParts: ParsedPart[] = [];
  if (options.backgroundXmlText) {
    const backgroundScore = parseScore(options.backgroundXmlText);
    // As on the server, only a single match counts: with "Cello 1" and "Cello 2" the library asks which
    // one is the player's, and until then none is left out.
    const ownParts = backgroundScore.parts.filter((part) => isOwnPart(part.info, instrument.id));
    const excludedId = normalizedManifest.partId ?? (ownParts.length === 1 ? ownParts[0].info.id : undefined);
    backgroundParts = backgroundScore.parts.filter((part) => part.info.id !== excludedId);
  }
  const backgroundTies = new Map<string, TieState>();
  const lastBackgroundNotes = new Map<string, NoteEvent[]>();
  const backgroundLabelIndexCache = new WeakMap<ParsedPart, Map<string, ParsedMeasure>>();

  order.forEach((measureIndex, occurrenceIndex) => {
    const measure = ownPart.measures[measureIndex];
    const pass = (passCounts.get(measureIndex) ?? 0) + 1;
    passCounts.set(measureIndex, pass);
    timeline.push({
      occurrenceId: `play-${String(occurrenceIndex + 1).padStart(4, "0")}`,
      printedMeasureId: measure.printedMeasureId,
      printedNumber: measure.printedNumber,
      startBeat: beat,
      endBeat: beat + measure.duration,
      pass,
      timeSignature: measure.timeSignature,
    });
    const { start, points } = speeds[measureIndex];
    const lastTempo = tempoMap[tempoMap.length - 1];
    if (!lastTempo || Math.abs(lastTempo.bpm - start.bpm) > .001 || lastTempo.passing !== start.passing) {
      tempoMap.push({ beat, ...start });
    }
    for (const { offset, ...tempo } of points) {
      const tempoBeat = beat + offset;
      const previous = tempoMap[tempoMap.length - 1];
      // A held note does not hide the speed of the piece that starts under it.
      if (Math.abs(previous.beat - tempoBeat) < .001 && (previous.passing || !tempo.passing)) {
        tempoMap[tempoMap.length - 1] = { beat: previous.beat, ...tempo };
      } else if (Math.abs(previous.bpm - tempo.bpm) > .001 || previous.passing !== tempo.passing) {
        tempoMap.push({ beat: tempoBeat, ...tempo });
      }
    }
    const soundingNow = (notes: ParsedNote[]) => notes.filter((note) => soundsThen(note, pass, passes.get(measureIndex) ?? 1));
    for (const offset of measure.pauses) {
      if (!pauses.some((other) => Math.abs(other.beat - beat - offset) < .001)) pauses.push({ beat: beat + offset, bar: measure });
    }
    appendNotes(partEvents, partTies, soundingNow(measure.notes), {
      baseBeat: beat,
      measureDuration: measure.duration,
      sourceMeasureIndex: measureIndex,
      printedAt: measure.at,
      loudness: ownPart.loudness,
      part: ownPartInfo,
      track: "part",
      lastNotes,
      ornaments,
    });

    for (const part of backgroundParts) {
      const backgroundMeasure = backgroundMeasureFor(part, measure, backgroundLabelIndexCache);
      if (!backgroundMeasure) continue;
      const scale = backgroundMeasure.duration > 0 ? measure.duration / backgroundMeasure.duration : 1;
      const backgroundNotes = measure.swings && countsInQuarters(measure)
        ? swungNotes(backgroundMeasure.notes, pickups[measureIndex]) : backgroundMeasure.notes;
      appendNotes(backgroundEvents, backgroundTies, soundingNow(backgroundNotes), {
        baseBeat: beat,
        measureDuration: measure.duration,
        sourceMeasureIndex: backgroundMeasure.sequenceIndex,
        printedAt: backgroundMeasure.at,
        loudness: part.loudness,
        part: part.info,
        track: "background",
        lastNotes: lastBackgroundNotes,
        ornaments,
        scale: scale >= .5 && scale <= 2 ? scale : 1,
      });
    }

    for (const { offset, accent } of measureClicks(measure, ownPart.measures[measureIndex + 1])) {
      metronomeEvents.push({
        startBeat: beat + offset,
        durationBeats: .07,
        midi: accent ? 88 : 81,
        velocity: accent ? .34 : .22,
        track: "metronome",
        instrumentFamily: "percussion",
      });
    }
    beat += measure.duration;
  });

  const sounding = [...partEvents, ...backgroundEvents];
  for (const { beat: at, bar } of pauses) {
    if (at < pauseLength || at > beat - .001) continue; // before the first note, and after the last one
    // The grace notes that lead into the next note come after the silence.
    const next = Math.min(at, ...sounding.filter(({ leadsTo }) => leadsTo !== undefined && Math.abs(leadsTo - at) < .001).map(({ startBeat }) => startBeat));
    tempoMap = withPause(tempoMap, next, bar);
    silenceBefore(next, next - pauseLength, sounding, ornaments);
  }
  applyAutomaticMelodyBalance(backgroundEvents, timeline);

  const pageUrls = normalizedManifest.pageUrls
    .map((url) => resolveSongAssetUrl(normalizedManifest.id, url))
    .filter(Boolean);
  const rawRects = options.measureMap?.measures?.length
    ? homrWeightedRects(
      options.measureMap,
      homrMusicRects(options.measureMap, ownPart.measures.map((measure) => measure.systemHeader)),
      homrMeasureContents(ownPart.measures, options.measureMap.measures.length),
    )
    : fallbackRawMeasureRects(partScore, ownPart.measures);
  const measureRects = attachMeasureIdentities(ownPart.measures, rawRects);
  const hasBackground = backgroundEvents.length > 0;
  const backgroundStatus = hasBackground
    ? `已加入 ${backgroundParts.length} 個總譜分部`
    : normalizedManifest.backgroundStatus || (normalizedManifest.totalPdf ? "總譜背景尚未成功建立" : "這首曲目沒有提供總譜");

  return {
    song: {
      songId: normalizedManifest.id,
      title: normalizedManifest.title,
      subtitle: `${instrument.subtitle} · 原始分部譜`,
      instrument: instrument.id,
      bpm: baseTempo,
      scoreTempoAvailable: scoreTempo !== undefined,
      ...(opening?.printed && (opening.isNumber || scoreTempo === undefined) ? { printedTempo: opening.printed } : {}),
      totalBeats: beat,
      tempoMap,
      pdfUrl: resolveSongAssetUrl(normalizedManifest.id, normalizedManifest.partPdf),
      totalPdfUrl: normalizedManifest.totalPdf
        ? resolveSongAssetUrl(normalizedManifest.id, normalizedManifest.totalPdf) || undefined
        : undefined,
      pageUrls,
      musicXml: xmlText,
      practiceStatus: normalizePracticeStatus(normalizedManifest.practiceStatus),
      hasBackground,
      backgroundStatus,
    },
    timeline,
    measureRects,
    partEvents: playOrnaments(partEvents, ornaments, tempoMap).sort((a, b) => a.startBeat - b.startBeat),
    backgroundEvents: playOrnaments(backgroundEvents, ornaments, tempoMap).sort((a, b) => a.startBeat - b.startBeat),
    metronomeEvents,
  };
}
