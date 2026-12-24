/** 1: louder or faster. -1: softer or slower. */
export type Direction = 1 | -1;

/** poco, nothing, molto. */
export type Amount = "little" | "normal" | "much";

/** What a printed word asks the player to do. */
export type ScoreWord =
  /** cresc., dim. `farAhead`: "poco a poco" says that it goes on to the next mark, however far that is. */
  | { kind: "swell"; direction: Direction; farAhead: boolean }
  /** Allegro: so many beats of the time signature in a minute. */
  | { kind: "tempo"; beatsPerMinute: number }
  /** Più mosso, slower. */
  | { kind: "change"; direction: Direction; amount: Amount }
  /** L'istesso tempo: the beat keeps its speed in the new meter. */
  | { kind: "sameBeat" }
  /** A tempo, and Tempo I. */
  | { kind: "return"; to: "before" | "start" }
  /** rit., accel. */
  | { kind: "gradual"; direction: Direction; amount: Amount; farAhead: boolean };

/** The usual speed of the tempo words, in beats per minute. */
const usualSpeeds: Record<string, number> = {
  largo: 50, lento: 52, larghetto: 60, slow: 63, slowly: 63, adagio: 66,
  andante: 84, andantino: 92,
  moderato: 112, moderate: 112, moderately: 112, medium: 112, allegretto: 112, "allegro moderato": 116,
  "tempo di marcia": 120, allegro: 126, vivace: 144, vivo: 144, fast: 144, presto: 176,
};
const tempoWord = new RegExp(`\\b(?:${Object.keys(usualSpeeds).sort((a, b) => b.length - a.length).join("|")})\\b`);

const faster = /\bfaster\b|\bpiu (?:mosso|allegro|vivo|presto)\b/;
const slower = /\bslower\b|\bmeno (?:mosso|allegro|vivo|presto)\b|\bpiu (?:lento|largo|adagio)\b/;
const slowingDown = /\b(?:rit(?:ard(?:ando)?|en(?:uto)?)?|rall(?:ent(?:ando)?)?|allarg(?:ando)?|slargando|calando|morendo|smorz(?:ando)?)\b/;
// "string." is also the strings of the orchestra.
const speedingUp = /\b(?:accel(?:erando)?|stringendo)\b|(?<=\bpoco )string\b|^string\b\W*$/;

/** How much, from the word right before or after this one. */
function amountOf(text: string, { index, 0: found }: RegExpExecArray): Amount {
  const near = /\b(poco|slightly|molto)[ .]*$/.exec(text.slice(0, index)) ?? /^[ .]*(poco|molto)\b/.exec(text.slice(index + found.length));
  return !near ? "normal" : near[1] === "molto" ? "much" : "little";
}

/**
 * The marks a printed text stands for; none for a text that is only there to be read. This is the one place that knows
 * the words. How loud and how fast they make the music is up to loudness.ts and tempoPlan.ts.
 */
export function scoreWords(printed: string): ScoreWord[] {
  // Più, PIÙ and piu are one word.
  const text = printed.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  const words: ScoreWord[] = [];
  const pocoAPoco = text.includes("poco a poco");

  // "dim. - cresc. (D.S. time)": the first one, which is for the first time through.
  const swell = /\b(?:(cresc(?:endo)?)|decresc(?:endo)?|dim(?:in(?:uendo)?)?)\b/.exec(text);
  if (swell) words.push({ kind: "swell", direction: swell[1] ? 1 : -1, farAhead: pocoAPoco });

  const returns = /\btempo (?:i|1o?|primo)\b/.test(text) ? "start" as const : /\ba ?tempo\b/.test(text) ? "before" as const : undefined;
  if (returns) words.push({ kind: "return", to: returns });
  if (text.includes("istesso")) words.push({ kind: "sameBeat" });
  const change = faster.exec(text) ?? slower.exec(text);
  // "Allegro ♩ = 120": the number is the speed, wherever it is written down.
  const hasNumber = /=\D*\d|\d ?ca\b/.test(text);
  const tempo = returns || hasNumber ? null : tempoWord.exec(change ? text.replace(change[0], ",") : text);
  if (tempo) words.push({ kind: "tempo", beatsPerMinute: usualSpeeds[tempo[0]] });
  else if (change) words.push({ kind: "change", direction: faster.test(text) ? 1 : -1, amount: amountOf(text, change) });

  const rest = text.replaceAll("poco a poco", ",");
  const gradual = slowingDown.exec(rest) ?? speedingUp.exec(rest);
  if (gradual) {
    words.push({
      kind: "gradual",
      direction: slowingDown.test(rest) ? -1 : 1,
      amount: amountOf(rest, gradual),
      farAhead: pocoAPoco || /\bal fine\b|\bto (?:the )?end\b/.test(text),
    });
  }
  return words;
}
