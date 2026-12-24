/** 1: louder or faster. -1: softer or slower. */
export type Direction = 1 | -1;

/** What a printed word asks the player to do. */
export type ScoreWord =
  /** cresc., dim. `farAhead`: "poco a poco" says that it goes on to the next mark, however far that is. */
  { kind: "swell"; direction: Direction; farAhead: boolean };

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
  return words;
}
