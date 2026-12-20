/**
 * Instruments: the part a song is practised on.  Every song and every library folder
 * belongs to one, and the library shows one instrument's songs at a time.
 *
 * The server keeps the same table (INSTRUMENTS in backend/server.py);
 * backend/test_instruments.py fails when the ids or labels here and there lose step.
 */
import type { InstrumentFamily } from "./testSong";

export type InstrumentId = "clarinet3" | "cello";

export type Instrument = {
  id: InstrumentId;
  /** How the UI names the part: "Clarinet 3", "大提琴". */
  label: string;
  /** The score header's line for the part. */
  subtitle: string;
  /** Written pitch to sounding pitch, in semitones: a written C on a B♭ clarinet sounds the B♭ below. */
  transposeSemitones: number;
  /** General MIDI program (counted from 1, as MusicXML writes it).  It picks the samples the part plays with. */
  midiProgram: number;
  family: InstrumentFamily;
  /** A full-score part is this part when its names (lower case) match one of these... */
  partPatterns: readonly RegExp[];
  /** ...and none of these. */
  notPartPatterns: readonly RegExp[];
};

export const INSTRUMENTS: Readonly<Record<InstrumentId, Instrument>> = {
  clarinet3: {
    id: "clarinet3",
    label: "Clarinet 3",
    subtitle: "Clarinet 3 in B♭",
    transposeSemitones: -2,
    midiProgram: 72,
    family: "woodwind",
    partPatterns: [
      /(?:3rd|third|3)\s*(?:b[♭b]\s*)?(?:cl(?:arinet)?|klarinette)/,
      /(?:cl(?:arinet)?|klarinette)\s*(?:in\s*b[♭b]\s*)?(?:3rd|third|3)/,
      /單簧管\s*(?:第\s*)?3/,
    ],
    notPartPatterns: [],
  },
  cello: {
    id: "cello",
    label: "大提琴",
    subtitle: "大提琴",
    transposeSemitones: 0,
    midiProgram: 43,
    family: "strings",
    partPatterns: [/cell[oi]|violoncell|\bvc\b|\bvcl\b|\bvlc\b|大提琴/],
    // 低音大提琴 is the double bass.
    notPartPatterns: [/double\s*bass|contra\s*bass|kontrabass|contrebasse|contrabbass|低音大提琴|低音提琴/],
  },
};

/** Display order of the library's instrument switch. */
export const INSTRUMENT_IDS: readonly InstrumentId[] = ["clarinet3", "cello"];

export const DEFAULT_INSTRUMENT: InstrumentId = "clarinet3";

/** The instrument a stored value names: missing, unknown and the old "B-flat Clarinet 3" text are Clarinet 3. */
export function parseInstrumentId(value: unknown): InstrumentId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(INSTRUMENTS, value)
    ? value as InstrumentId
    : DEFAULT_INSTRUMENT;
}

type PartNames = { name?: string | null; abbreviation?: string | null; instrumentName?: string | null };

/** Whether a full-score part is the instrument's own part, so the background never doubles it. */
export function isOwnPart(part: PartNames, instrumentId: InstrumentId): boolean {
  const instrument = INSTRUMENTS[instrumentId];
  const value = [part.name, part.abbreviation, part.instrumentName].filter(Boolean).join(" ").toLocaleLowerCase();
  return instrument.partPatterns.some((pattern) => pattern.test(value))
    && !instrument.notPartPatterns.some((pattern) => pattern.test(value));
}

const HAN_CHARACTER = /[\u3400-\u9fff]/;
const isLatin = (character: string) => character.charCodeAt(0) < 128;

/**
 * A Chinese sentence naming the part at each "{part}".  A Latin name is set off from
 * Chinese characters by a space: "匯入{part}樂譜" reads 「匯入 Clarinet 3 樂譜」 and
 * 「匯入大提琴樂譜」.  backend/server.py's with_part writes the server's sentences the same way.
 */
export function withPart(template: string, instrumentId: InstrumentId): string {
  const label = INSTRUMENTS[instrumentId].label;
  const [first, ...rest] = template.split("{part}");
  let text = first;
  for (const piece of rest) {
    const before = text && HAN_CHARACTER.test(text[text.length - 1]) && isLatin(label[0]) ? " " : "";
    const after = piece && HAN_CHARACTER.test(piece[0]) && isLatin(label[label.length - 1]) ? " " : "";
    text += before + label + after + piece;
  }
  return text;
}

/** localStorage key for the instrument this device's library shows. */
export const INSTRUMENT_STORAGE_KEY = "library-instrument";

/** The instrument remembered on this device; nothing stored, an unknown one or blocked storage is Clarinet 3. */
export function readRememberedInstrument(storage: Pick<Storage, "getItem"> | null | undefined): InstrumentId {
  try {
    return parseInstrumentId(storage?.getItem(INSTRUMENT_STORAGE_KEY));
  } catch {
    return DEFAULT_INSTRUMENT;
  }
}

export function writeRememberedInstrument(storage: Pick<Storage, "setItem"> | null | undefined, value: InstrumentId): void {
  try {
    storage?.setItem(INSTRUMENT_STORAGE_KEY, value);
  } catch { /* the choice still applies for this visit */ }
}
