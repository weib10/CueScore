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
import { applyAutomaticMelodyBalance } from "./melodyBalance";
import { performanceOrder } from "./playbackOrder";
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
  hasBackgroundDraft?: boolean;
  backgroundProcessing?: boolean;
  backgroundNeedsSource?: boolean;
  backgroundStatus?: string;
  detectedParts?: ScorePartInfo[];
  clarinetPartId?: string | null;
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
    hasBackgroundDraft: Boolean(record.hasBackgroundDraft),
    backgroundProcessing: Boolean(record.backgroundProcessing),
    backgroundNeedsSource: Boolean(record.backgroundNeedsSource),
    backgroundStatus: typeof record.backgroundStatus === "string" ? record.backgroundStatus : undefined,
    detectedParts: normalizeDetectedParts(record.detectedParts),
    clarinetPartId: nonEmptyString(record.clarinetPartId),
    legacyBackgroundEnabled: Boolean(record.legacyBackgroundEnabled),
    error: nonEmptyString(record.error),
  };
}

type ParsedNote = {
  start: number;
  duration: number;
  midi: number;
  velocity: number;
  voice: string;
  staff: string;
  tieStart: boolean;
  tieStop: boolean;
  slurred: boolean;
  legatoOut: boolean;
};

type ParsedMeasure = {
  sequenceIndex: number;
  printedNumber: number;
  printedLabel: string;
  printedMeasureId: string;
  duration: number;
  timeSignature?: MeasureOccurrence["timeSignature"];
  notes: ParsedNote[];
  startTempo?: number;
  tempoEvents: Array<{ offset: number; bpm: number }>;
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
};

type ParsedScore = {
  parts: ParsedPart[];
  pageWidth: number;
  pageHeight: number;
  topMargin: number;
  firstTempo?: number;
};

type SongDataOptions = {
  measureMap?: OmrMeasureMap | null;
  backgroundXmlText?: string | null;
};

type TieState = {
  event: NoteEvent;
  endBeat: number;
  sourceMeasureIndex: number;
};

const stepSemitones: Record<string, number> = {
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
};

const dynamics: Record<string, number> = {
  pppp: .18, ppp: .24, pp: .32, p: .4, mp: .52,
  mf: .66, f: .78, ff: .9, fff: .98, ffff: 1,
};

const elementChildren = (element: Element, name?: string): Element[] => (
  Array.from(element.children).filter((child) => !name || child.localName === name)
);
const firstChild = (element: Element | undefined, name: string): Element | undefined => (
  element ? elementChildren(element, name)[0] : undefined
);
const childText = (element: Element | undefined, name: string): string => (
  element ? firstChild(element, name)?.textContent?.trim() ?? "" : ""
);

function navigationLabel(measure: Element, attribute: "segno" | "coda" | "dalsegno" | "tocoda"): string | undefined {
  for (const sound of descendants(measure, "sound")) {
    const value = sound.getAttribute(attribute)?.trim();
    if (value) return value;
  }
  return undefined;
}
const descendants = (element: Element, name: string): Element[] => (
  Array.from(element.getElementsByTagName("*")).filter((child) => child.localName === name)
);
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
  const partList = elementChildren(xml.documentElement, "part-list")[0];
  if (!partList) return result;
  for (const scorePart of elementChildren(partList, "score-part")) {
    const id = scorePart.getAttribute("id") ?? `part-${result.size + 1}`;
    const name = childText(scorePart, "part-name") || `聲部 ${result.size + 1}`;
    const abbreviation = childText(scorePart, "part-abbreviation") || undefined;
    const instrumentName = descendants(scorePart, "instrument-name")[0]?.textContent?.trim() || undefined;
    const midiInstrument = descendants(scorePart, "midi-instrument")[0];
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

function noteVelocity(note: Element, current: number): number {
  let velocity = current;
  const articulationNames = descendants(note, "articulations").flatMap((element) => elementChildren(element).map((child) => child.localName));
  if (articulationNames.includes("accent")) velocity *= 1.12;
  if (articulationNames.includes("strong-accent")) velocity *= 1.2;
  if (articulationNames.includes("staccato")) velocity *= .92;
  return Math.max(.08, Math.min(1, velocity));
}

function directionVelocity(direction: Element, current: number): number {
  const sound = elementChildren(direction, "sound")[0];
  const soundValue = finiteNumber(sound?.getAttribute("dynamics"), 0);
  if (soundValue > 0) return Math.max(.08, Math.min(1, soundValue / 127));
  for (const dynamic of descendants(direction, "dynamics")) {
    const mark = elementChildren(dynamic)[0]?.localName;
    if (mark && dynamics[mark] !== undefined) return dynamics[mark];
  }
  return current;
}

function beatUnitInQuarters(value: string): number {
  const units: Record<string, number> = {
    maxima: 32, longa: 16, breve: 8, whole: 4, half: 2,
    quarter: 1, eighth: .5, "16th": .25, "32nd": .125, "64th": .0625,
  };
  return units[value] ?? 1;
}

function directionTempo(direction: Element): number | null {
  const sound = elementChildren(direction, "sound")[0];
  const soundTempo = finiteNumber(sound?.getAttribute("tempo"), 0);
  if (soundTempo > 0) return soundTempo;
  const metronome = descendants(direction, "metronome")[0];
  if (!metronome) return null;
  const perMinute = finiteNumber(childText(metronome, "per-minute"), 0);
  if (perMinute <= 0) return null;
  const unit = beatUnitInQuarters(childText(metronome, "beat-unit"));
  const dots = elementChildren(metronome, "beat-unit-dot").length;
  const dottedMultiplier = dots > 0 ? 2 - (1 / (2 ** dots)) : 1;
  return perMinute * unit * dottedMultiplier;
}

function measurePitch(note: Element, transpose: number): number | null {
  const pitch = firstChild(note, "pitch");
  const unpitched = firstChild(note, "unpitched");
  const source = pitch ?? unpitched;
  if (!source) return null;
  const step = childText(source, pitch ? "step" : "display-step") || "C";
  const alter = pitch ? finiteNumber(childText(source, "alter"), 0) : 0;
  const octave = finiteNumber(childText(source, pitch ? "octave" : "display-octave"), 4);
  return (octave + 1) * 12 + (stepSemitones[step] ?? 0) + alter + transpose;
}

function parsePart(
  part: Element,
  info: ScorePartInfo,
  forcedTranspose?: number,
): ParsedPart {
  let divisions = 1;
  let nominalMeasureDuration = 4;
  let timeSignature: ParsedMeasure["timeSignature"];
  let transpose = forcedTranspose ?? 0;
  let keyFifths = 0;
  let currentVelocity = .7;
  let currentTempo: number | undefined;
  let pageIndex = 0;
  let systemIndex = 0;
  let activeEndingNumbers: number[] = [];
  const activeSlurs = new Set<string>();

  const measures = elementChildren(part, "measure").map((measure, sequenceIndex): ParsedMeasure => {
    const startTempo = currentTempo;
    const print = firstChild(measure, "print");
    if (sequenceIndex > 0 && print?.getAttribute("new-page") === "yes") {
      pageIndex += 1;
      systemIndex = 0;
    } else if (sequenceIndex > 0 && print?.getAttribute("new-system") === "yes") {
      systemIndex += 1;
    }

    let hasTimeSignature = false;
    for (const attributes of elementChildren(measure, "attributes")) {
      const key = firstChild(attributes, "key");
      if (key) keyFifths = finiteNumber(childText(key, "fifths"), 0);
      const nextDivisions = finiteNumber(childText(attributes, "divisions"), 0);
      if (nextDivisions > 0) divisions = nextDivisions;
      const time = firstChild(attributes, "time");
      if (time && time.getAttribute("print-object") !== "no") hasTimeSignature = true;
      if (time) {
        const counts = elementChildren(time, "beats").map((element) => element.textContent?.trim() ?? "");
        const units = elementChildren(time, "beat-type").map((element) => Number(element.textContent));
        const beats = counts.reduce((sum, count) => sum + parseBeatCount(count), 0);
        const beatType = units[0];
        timeSignature = counts.length === units.length && counts.length > 0
          && counts.every((count) => /^[1-9]\d*(\s*\+\s*[1-9]\d*)*$/.test(count))
          && Number.isSafeInteger(beats) && Number.isSafeInteger(beatType) && beatType > 0
          && units.every((unit) => unit === beatType) ? { beats, beatType } : undefined;
      }
      if (time && !firstChild(time, "senza-misura")) {
        const beats = parseBeatCount(childText(time, "beats"));
        const beatType = finiteNumber(childText(time, "beat-type"), 4);
        if (beats > 0 && beatType > 0) nominalMeasureDuration = beats * 4 / beatType;
      }
      if (forcedTranspose === undefined) {
        const transposeElement = firstChild(attributes, "transpose");
        if (transposeElement) {
          transpose = finiteNumber(childText(transposeElement, "chromatic"), 0)
            + finiteNumber(childText(transposeElement, "octave-change"), 0) * 12;
        }
      }
    }

    const endingElements = descendants(measure, "ending");
    for (const ending of endingElements) {
      if (ending.getAttribute("type") === "start") activeEndingNumbers = parseEndingNumbers(ending.getAttribute("number"));
    }
    const endingNumbers = [...activeEndingNumbers];

    let cursor = 0;
    let furthest = 0;
    let lastNoteStart = 0;
    const notes: ParsedNote[] = [];
    const slotQuarterByOnset = new Map<number, number>();
    const tempoEvents: ParsedMeasure["tempoEvents"] = [];
    for (const item of elementChildren(measure)) {
      if (item.localName === "direction") {
        currentVelocity = directionVelocity(item, currentVelocity);
        const tempo = directionTempo(item);
        if (tempo !== null) {
          const directionOffset = finiteNumber(childText(item, "offset"), 0) / divisions;
          const offset = Math.max(0, cursor + directionOffset);
          tempoEvents.push({ offset, bpm: tempo });
          currentTempo = tempo;
        }
        continue;
      }
      if (item.localName === "backup" || item.localName === "forward") {
        const offset = finiteNumber(childText(item, "duration"), 0) / divisions;
        cursor = item.localName === "backup" ? Math.max(0, cursor - offset) : cursor + offset;
        furthest = Math.max(furthest, cursor);
        continue;
      }
      if (item.localName !== "note") continue;

      const grace = Boolean(firstChild(item, "grace"));
      const rawDuration = finiteNumber(childText(item, "duration"), 0) / divisions;
      const duration = rawDuration > 0 ? rawDuration : grace ? .16 : 0;
      const chord = Boolean(firstChild(item, "chord"));
      const noteStart = chord ? lastNoteStart : cursor;
      // One engraved slot per distinct onset: a chord's members collapse onto
      // the slot their base note opened, and a rest is a `note` too, so it
      // claims a slot of its own.
      const slotKey = Math.round(noteStart * 1e6);
      slotQuarterByOnset.set(slotKey, Math.max(slotQuarterByOnset.get(slotKey) ?? 0, duration));
      const voice = childText(item, "voice") || "1";
      const staff = childText(item, "staff") || "1";
      const slurPrefix = `${voice}:${staff}:`;
      const slurElements = descendants(item, "slur");
      const slurredBefore = Array.from(activeSlurs).some((key) => key.startsWith(slurPrefix));
      const slurEntries = slurElements.map((slur) => ({
        key: `${slurPrefix}${slur.getAttribute("number") || "1"}`,
        type: slur.getAttribute("type") || "",
      }));
      for (const slur of slurEntries) {
        if (slur.type === "stop") activeSlurs.delete(slur.key);
      }
      for (const slur of slurEntries) {
        if (slur.type === "start" || slur.type === "continue") activeSlurs.add(slur.key);
      }
      const slurred = slurredBefore || slurEntries.length > 0;
      const legatoOut = Array.from(activeSlurs).some((key) => key.startsWith(slurPrefix));
      if (!firstChild(item, "cue")) {
        const midi = measurePitch(item, transpose);
        if (midi !== null && duration > 0) {
          const tieTypes = [
            ...elementChildren(item, "tie").map((tie) => tie.getAttribute("type")),
            ...descendants(item, "tied").map((tie) => tie.getAttribute("type")),
          ];
          notes.push({
            start: noteStart,
            duration,
            midi,
            velocity: noteVelocity(item, currentVelocity),
            voice,
            staff,
            tieStart: tieTypes.includes("start"),
            tieStop: tieTypes.includes("stop"),
            slurred,
            legatoOut,
          });
        }
      }
      if (!chord) {
        lastNoteStart = noteStart;
        if (!grace) cursor += rawDuration;
      }
      furthest = Math.max(furthest, noteStart + duration);
    }

    const printedLabel = measure.getAttribute("number")?.trim() || String(sequenceIndex + 1);
    const numericLabel = Number(printedLabel);
    const printedNumber = Number.isFinite(numericLabel) ? numericLabel : sequenceIndex + 1;
    const implicit = measure.getAttribute("implicit") === "yes" || printedNumber === 0;
    const contentDuration = Math.max(cursor, furthest);
    const duration = implicit
      ? Math.max(contentDuration, .25)
      : Math.max(contentDuration, nominalMeasureDuration, .25);
    const repeatElements = descendants(measure, "repeat");
    // <measure-style><multiple-rest>N</multiple-rest>: this measure prints as
    // (the head of) one wide multi-measure rest symbol. N=1 prints normally.
    const multiRest = descendants(measure, "multiple-rest")
      .some((element) => finiteNumber(element.textContent?.trim(), 0) > 1);
    const systemLayout = print ? firstChild(print, "system-layout") : undefined;
    const systemMargins = systemLayout ? firstChild(systemLayout, "system-margins") : undefined;

    for (const ending of endingElements) {
      if (["stop", "discontinue"].includes(ending.getAttribute("type") ?? "")) activeEndingNumbers = [];
    }

    return {
      sequenceIndex,
      printedNumber,
      printedLabel,
      printedMeasureId: `measure-${sequenceIndex}`,
      duration,
      timeSignature,
      notes,
      startTempo,
      tempoEvents,
      repeatForward: repeatElements.some((repeat) => repeat.getAttribute("direction") === "forward"),
      repeatBackward: repeatElements.some((repeat) => repeat.getAttribute("direction") === "backward"),
      repeatTimes: Math.max(2, ...repeatElements.map((repeat) => finiteNumber(repeat.getAttribute("times"), 2))),
      endingNumbers,
      segno: navigationLabel(measure, "segno"),
      coda: navigationLabel(measure, "coda"),
      dalSegno: navigationLabel(measure, "dalsegno"),
      toCoda: navigationLabel(measure, "tocoda"),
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
    };
  });

  return { info, measures };
}

function parseScore(xmlText: string, forcedTranspose?: number): ParsedScore {
  const xml = parseXml(xmlText);
  const root = xml.documentElement;
  const infos = scorePartInfo(xml);
  const defaults = elementChildren(root, "defaults")[0];
  const pageLayout = defaults ? firstChild(defaults, "page-layout") : undefined;
  const margins = pageLayout ? descendants(pageLayout, "page-margins")[0] : undefined;
  const parts = elementChildren(root, "part").map((part, index) => {
    const id = part.getAttribute("id") ?? `part-${index + 1}`;
    const fallback: ScorePartInfo = {
      id,
      name: `聲部 ${index + 1}`,
      instrumentFamily: "other",
    };
    return parsePart(part, infos.get(id) ?? fallback, forcedTranspose);
  });
  const firstTempo = parts
    .flatMap((part) => part.measures.flatMap((measure) => measure.tempoEvents))
    .find((tempo) => tempo.bpm > 0)?.bpm;
  return {
    parts,
    pageWidth: Math.max(1, finiteNumber(childText(pageLayout, "page-width"), 1000)),
    pageHeight: Math.max(1, finiteNumber(childText(pageLayout, "page-height"), 1400)),
    topMargin: Math.max(0, finiteNumber(childText(margins, "top-margin"), 60)),
    firstTempo,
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

/**
 * `layoutVisible` reads MusicXML's engraving hint `width`, which only survives
 * when the file came straight out of the recognizer. A hand-rebuilt part can
 * carry one rectangle per measure and no `width` at all; grouping by the hint
 * would then collapse the whole piece into the first rectangle. One rectangle
 * per measure is already an unambiguous pairing, so trust the count instead.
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
      current = {
        printedMeasureId: measure.printedMeasureId,
        printedMeasureIds: [measure.printedMeasureId],
        printedNumber: measure.printedNumber,
        pageIndex: source.pageIndex,
        rect: source.rect,
      };
      groups.push(current);
    } else {
      current.printedMeasureIds.push(measure.printedMeasureId);
    }
  }
  return groups;
}

function isClarinetThree(info: ScorePartInfo): boolean {
  const value = [info.name, info.abbreviation, info.instrumentName].filter(Boolean).join(" ").toLocaleLowerCase();
  return [
    /(?:3rd|third|3)\s*(?:b[♭b]\s*)?(?:cl(?:arinet)?|klarinette)/,
    /(?:cl(?:arinet)?|klarinette)\s*(?:in\s*b[♭b]\s*)?(?:3rd|third|3)/,
    /單簧管\s*(?:第\s*)?3/,
  ].some((pattern) => pattern.test(value));
}

function backgroundMeasureFor(part: ParsedPart, mainMeasure: ParsedMeasure): ParsedMeasure | undefined {
  const sameIndex = part.measures[mainMeasure.sequenceIndex];
  if (sameIndex?.printedLabel === mainMeasure.printedLabel) return sameIndex;
  return part.measures.find((measure) => measure.printedLabel === mainMeasure.printedLabel) ?? sameIndex;
}

function appendNotes(
  output: NoteEvent[],
  activeTies: Map<string, TieState>,
  notes: ParsedNote[],
  options: {
    baseBeat: number;
    measureDuration: number;
    sourceMeasureIndex: number;
    part: ScorePartInfo;
    track: TrackName;
    scale?: number;
  },
): void {
  const scale = options.scale ?? 1;
  for (const [key, state] of activeTies) {
    if (state.endBeat < options.baseBeat - .01) activeTies.delete(key);
  }
  for (const note of notes) {
    const startBeat = options.baseBeat + note.start * scale;
    const rawEnd = startBeat + note.duration * scale;
    // A slur joins different pitches rather than merging them like a tie.  A
    // tiny overlap removes the artificial gap left by the synth envelope,
    // including when the slur crosses a barline.
    const legatoOverlap = note.legatoOut && !note.tieStart ? .03 : 0;
    const endBeat = Math.min(
      options.baseBeat + options.measureDuration + legatoOverlap,
      rawEnd + legatoOverlap,
    );
    if (endBeat <= startBeat + .001) continue;
    const tieKey = `${options.part.id}:${note.voice}:${note.staff}:${note.midi}`;
    const active = activeTies.get(tieKey);
    const canContinue = Boolean(
      note.tieStop
      && active
      && [active.sourceMeasureIndex, active.sourceMeasureIndex + 1].includes(options.sourceMeasureIndex)
      && Math.abs(active.endBeat - startBeat) < .04,
    );
    if (canContinue && active) {
      active.event.durationBeats = Math.max(active.event.durationBeats, endBeat - active.event.startBeat);
      active.event.legato = active.event.legato || note.slurred;
      active.endBeat = endBeat;
      active.sourceMeasureIndex = options.sourceMeasureIndex;
      if (!note.tieStart) activeTies.delete(tieKey);
      continue;
    }

    const rawDuration = endBeat - startBeat;
    const event: NoteEvent = {
      startBeat,
      durationBeats: note.tieStart ? rawDuration : Math.max(.04, rawDuration * .96),
      midi: note.midi,
      velocity: options.track === "background" ? note.velocity * .72 : note.velocity,
      track: options.track,
      legato: note.slurred,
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
    // Keep the immediately preceding matching note as a repair candidate too.
    // OMR sometimes recognizes only the tie-stop end of a printed tie; that
    // explicit stop is still enough to join it safely when pitch, voice,
    // staff, time and adjacent source measure all agree.
    activeTies.set(tieKey, {
      event,
      endBeat,
      sourceMeasureIndex: options.sourceMeasureIndex,
    });
  }
}

export function songDataFromMusicXml(
  xmlText: string,
  manifest: SongManifest,
  options: SongDataOptions = {},
): PracticeSongData {
  const normalizedManifest = normalizeSongManifest(manifest);
  // Clarinet 3 is always a B-flat transposing part, even when OMR labels it as "Voice".
  const clarinetScore = parseScore(xmlText, -2);
  const clarinetPart = clarinetScore.parts[0];
  if (!clarinetPart?.measures.length) throw new Error("MusicXML 裡找不到 Clarinet 3 聲部或小節");

  const order = performanceOrder(clarinetPart.measures);
  const timeline: MeasureOccurrence[] = [];
  const clarinetEvents: NoteEvent[] = [];
  const backgroundEvents: NoteEvent[] = [];
  const metronomeEvents: NoteEvent[] = [];
  const tempoMap: TempoPoint[] = [];
  const clarinetTies = new Map<string, TieState>();
  let beat = 0;
  const scoreTempo = clarinetScore.firstTempo ?? (normalizedManifest.bpmIsFallback ? undefined : normalizedManifest.bpm);
  const baseTempo = scoreTempo ?? legacyPlaybackBpm;
  const passCounts = new Map<number, number>();

  let backgroundParts: ParsedPart[] = [];
  if (options.backgroundXmlText) {
    const backgroundScore = parseScore(options.backgroundXmlText);
    const excludedId = normalizedManifest.clarinetPartId
      ?? backgroundScore.parts.find((part) => isClarinetThree(part.info))?.info.id;
    backgroundParts = backgroundScore.parts.filter((part) => part.info.id !== excludedId);
  }
  const backgroundTies = new Map<string, TieState>();

  order.forEach((measureIndex, occurrenceIndex) => {
    const measure = clarinetPart.measures[measureIndex];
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
    const occurrenceTempo = measure.startTempo || baseTempo;
    const lastTempo = tempoMap[tempoMap.length - 1];
    if (!lastTempo || Math.abs(lastTempo.bpm - occurrenceTempo) > .001) {
      tempoMap.push({ beat, bpm: occurrenceTempo });
    }
    for (const tempo of measure.tempoEvents) {
      const tempoBeat = beat + Math.max(0, Math.min(measure.duration, tempo.offset));
      const previous = tempoMap[tempoMap.length - 1];
      if (previous && Math.abs(previous.beat - tempoBeat) < .001) {
        previous.bpm = tempo.bpm;
      } else if (!previous || Math.abs(previous.bpm - tempo.bpm) > .001) {
        tempoMap.push({ beat: tempoBeat, bpm: tempo.bpm });
      }
    }
    appendNotes(clarinetEvents, clarinetTies, measure.notes, {
      baseBeat: beat,
      measureDuration: measure.duration,
      sourceMeasureIndex: measureIndex,
      part: clarinetPart.info,
      track: "clarinet",
    });

    for (const part of backgroundParts) {
      const backgroundMeasure = backgroundMeasureFor(part, measure);
      if (!backgroundMeasure) continue;
      const scale = backgroundMeasure.duration > 0 ? measure.duration / backgroundMeasure.duration : 1;
      appendNotes(backgroundEvents, backgroundTies, backgroundMeasure.notes, {
        baseBeat: beat,
        measureDuration: measure.duration,
        sourceMeasureIndex: backgroundMeasure.sequenceIndex,
        part: part.info,
        track: "background",
        scale: scale >= .5 && scale <= 2 ? scale : 1,
      });
    }

    for (let metronomeBeat = 0; metronomeBeat < measure.duration - .001; metronomeBeat += 1) {
      metronomeEvents.push({
        startBeat: beat + metronomeBeat,
        durationBeats: .07,
        midi: metronomeBeat === 0 ? 88 : 81,
        velocity: metronomeBeat === 0 ? .34 : .22,
        track: "metronome",
        instrumentFamily: "percussion",
      });
    }
    beat += measure.duration;
  });

  applyAutomaticMelodyBalance(backgroundEvents, timeline);

  const pageUrls = normalizedManifest.pageUrls
    .map((url) => resolveSongAssetUrl(normalizedManifest.id, url))
    .filter(Boolean);
  const rawRects = options.measureMap?.measures?.length
    ? homrWeightedRects(
      options.measureMap,
      homrMusicRects(options.measureMap, clarinetPart.measures.map((measure) => measure.systemHeader)),
      homrMeasureContents(clarinetPart.measures, options.measureMap.measures.length),
    )
    : fallbackRawMeasureRects(clarinetScore, clarinetPart.measures);
  const measureRects = attachMeasureIdentities(clarinetPart.measures, rawRects);
  const hasBackground = backgroundEvents.length > 0;
  const backgroundStatus = hasBackground
    ? `已加入 ${backgroundParts.length} 個總譜分部`
    : normalizedManifest.backgroundStatus || (normalizedManifest.totalPdf ? "總譜背景尚未成功建立" : "這首曲目沒有提供總譜");

  return {
    song: {
      songId: normalizedManifest.id,
      title: normalizedManifest.title,
      subtitle: "Clarinet 3 in B♭ · 原始分部譜",
      bpm: baseTempo,
      scoreTempoAvailable: scoreTempo !== undefined,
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
    clarinetEvents: clarinetEvents.sort((a, b) => a.startBeat - b.startBeat),
    backgroundEvents: backgroundEvents.sort((a, b) => a.startBeat - b.startBeat),
    metronomeEvents,
  };
}
