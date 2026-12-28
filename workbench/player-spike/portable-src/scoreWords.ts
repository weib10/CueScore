/** 1: louder or faster. -1: softer or slower. */
export type Direction = 1 | -1;

/** poco, nothing, molto. */
export type Amount = "little" | "normal" | "much";

/** Which times through a repeated bar a text is about, and whether the notes under it are played then or left out. */
export type OnlyTimes = { times: Array<number | "last">; played: boolean };

/** `fromNextBar`: it stands behind a rit. in one text, "rit. - - a tempo", so its place is further on. */
type AboutSpeed = { fromNextBar?: true };

/** What a printed word asks the player to do. */
export type ScoreWord =
  /** cresc., dim. `farAhead`: "poco a poco" says that it goes on to the next mark, however far that is. */
  | { kind: "swell"; direction: Direction; farAhead: boolean }
  /** Allegro: so many beats of the time signature in a minute. */
  | { kind: "tempo"; beatsPerMinute: number } & AboutSpeed
  /** Più mosso, slower. */
  | { kind: "change"; direction: Direction; amount: Amount } & AboutSpeed
  /** L'istesso tempo: the beat keeps its speed in the new meter. */
  | { kind: "sameBeat" }
  /** A tempo, and Tempo I. */
  | { kind: "return"; to: "before" | "start" } & AboutSpeed
  /** rit., accel. */
  | { kind: "gradual"; direction: Direction; amount: Amount; farAhead: boolean }
  /** Swing, shuffle, and what ends them: straight, no swing, or a style in even eighths. */
  | { kind: "swing"; on: boolean }
  /** 2nd time only, tacet 1st time. */
  | { kind: "onlyTimes" } & OnlyTimes
  /** Both times, which ends it. */
  | { kind: "everyTime" }
  /** Pizz., and arco, which ends it. */
  | { kind: "plucked"; on: boolean };

/** "no rit.", "senza cresc.", "not too fast": what they say does not happen. */
const denied = /\b(?:no|not|non|senza|without|don.?t)(?: (?:too|so|tanto|troppo))* [a-z]+/g;
/** "slow gliss.", "medium hard mallets", "fade slowly": how one note is played, not how fast the music goes. */
const playing = "(?:air|breath|gliss|falls?|bends?|doits?|scoops?|smears?|trills?|vib|tongu|fingers?|releas|attacks?|mallets?|sticks?|brush|fade|rise|rolls?|shakes?)[a-z]*";
const howFast = "(?:slow(?:ly|er)?|fast(?:er)?|medium)";
const aboutPlaying = new RegExp(`\\b${howFast}(?: [a-z]+)? ${playing}|\\b${playing} (?:[a-z]+ )?${howFast}\\b`, "g");

/** The usual speed of the tempo words, in beats per minute. */
const usualSpeeds: Record<string, number> = {
  largo: 50, lento: 52, larghetto: 60, slow: 63, slowly: 63, adagio: 66,
  andante: 84, andantino: 92,
  moderato: 112, moderate: 112, moderately: 112, medium: 112, allegretto: 112, "allegro moderato": 116,
  "tempo di marcia": 120, allegro: 126, vivace: 144, vivo: 144, fast: 144, presto: 176,
  "moderately slow": 76, "medium slow": 76, "moderately fast": 126, "medium fast": 126,
};
// "Half as fast" compares.
const tempoWord = new RegExp(`(?<!\\bas )\\b(?:${Object.keys(usualSpeeds).sort((a, b) => b.length - a.length).join("|")})\\b(?! down\\b)`);

const faster = /\bfaster\b|\bpiu (?:mosso|allegro|vivo|presto)\b/;
const slower = /\bslower\b|\bmeno (?:mosso|allegro|vivo|presto)\b|\bpiu (?:lento|largo|adagio)\b/;
const slowingDown = /\b(?:rit(?:ard(?:ando)?|en(?:uto)?)?|rall(?:ent(?:ando)?)?|allarg(?:ando)?|slargando|calando|morendo|smorz(?:ando)?|slow(?:ing)? down)\b/;
// "string." is also the strings of the orchestra.
const speedingUp = /\b(?:accel(?:erando)?|stringendo)\b|(?<=\bpoco )string\b|^string\b\W*$/;

// Swung sixteenths leave the eighths even.
const swinging = /(?<!\b16ths? )\b(?:swing|swung|shuffle)\b(?! (?:the )?16)/;
// "Straight ahead" is a way to swing.
const even = /\b(?:straight(?! mute| ahead)|even (?:8ths?|eighths?)|rock|latin|bossa|samba|funk|disco)\b/;

// With the left hand it is that one note, between bowed ones.
const pluckedOrBowed = /(?<!\b(?:l\. ?h\.|lh|left hand|quasi) )\b(?:(pizz(?:icato)?)|arco)\b/;

const ordinals: Record<string, number | "last"> = { first: 1, second: 2, third: 3, last: "last" };
const oneTime = "(?:\\d(?: ?(?:st|nd|rd|th))?|first|second|third|last|d\\. ?s\\.|ds)";
const timesThrough = `(${oneTime}(?:(?:, ?| ?& ?| and )${oneTime})*)(?: times?| ?x)`;
// Not over a comma: "play 1st time, tacet 2nd time".
const leftOutThen = new RegExp(`\\b(?:tacet|rest)[^\\w,;]*${timesThrough}\\b|\\b${timesThrough}[^\\w,;]*(?:tacet|rest)\\b`);
// With other words in front it is about those: "8va 2nd time only". And "1st only" is about the first player.
const playedThen = new RegExp(`^\\W*(?:play )?${timesThrough}\\W*only\\b|^\\W*play ${timesThrough}\\b|^\\W*(d\\. ?s\\.|ds) only\\b`);
/** "Play 3 times" says how often, not when. */
const howOften = /\b\d times\b|\bplay \d ?x\b(?!\W*only)/;
/** "rit. 2nd time only". A bar has one speed for all its times, so the music does not slow down in any of them. */
const inOneTime = new RegExp(`\\b${timesThrough}\\b|\\bon (?:the )?d\\. ?s\\.`);
const everyTime = /\b(?:both|all|every) (?:times?|x)\b/;

function onlyTimesIn(text: string): OnlyTimes | undefined {
  if (howOften.test(text)) return undefined;
  const leftOut = leftOutThen.exec(text);
  const found = leftOut ?? playedThen.exec(text);
  const listed = found?.[1] ?? found?.[2] ?? found?.[3];
  if (!listed) return undefined;
  // The time after a D.S. is the last one.
  const times = listed.match(new RegExp(oneTime, "g"))?.map((time) => ordinals[time] ?? (/^\d/.test(time) ? Number.parseInt(time, 10) : "last"));
  return { times: times ?? [], played: !leftOut };
}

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
  const all = printed.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  const text = all.replace(denied, ",").replace(aboutPlaying, ",");
  const words: ScoreWord[] = [];
  const pocoAPoco = text.includes("poco a poco");

  // "dim. - cresc. (D.S. time)": the first one, which is for the first time through.
  const swell = /\b(?:(cresc(?:endo)?)|decresc(?:endo)?|dim(?:in(?:uendo)?)?)\b/.exec(text);
  if (swell) words.push({ kind: "swell", direction: swell[1] ? 1 : -1, farAhead: pocoAPoco });

  // As long as it was, so that everything keeps its place in the text.
  const rest = text.replaceAll("poco a poco", ",".repeat("poco a poco".length));
  const gradual = inOneTime.test(text) ? null : slowingDown.exec(rest) ?? speedingUp.exec(rest);
  const place = (found: RegExpExecArray): AboutSpeed => (gradual && gradual.index < found.index ? { fromNextBar: true } : {});

  const toStart = /\btempo (?:io?|1o?|primo)\b/.exec(text);
  const returns = toStart ?? /\b(?:a ?|in )tempo\b|^\W*tempo\W*$/.exec(text);
  if (returns) words.push({ kind: "return", to: toStart ? "start" : "before", ...place(returns) });
  if (text.includes("istesso")) words.push({ kind: "sameBeat" });
  const change = inOneTime.test(text) ? null : faster.exec(text) ?? slower.exec(text);
  // "Allegro ♩ = 120": the number is the speed, wherever it is written down.
  const hasNumber = /=\D*\d|\d ?ca\b/.test(text);
  const tempo = returns || hasNumber ? null : tempoWord.exec(change ? text.replace(change[0], ",".repeat(change[0].length)) : text);
  if (tempo) words.push({ kind: "tempo", beatsPerMinute: usualSpeeds[tempo[0]], ...place(tempo) });
  else if (change) words.push({ kind: "change", direction: faster.test(text) ? 1 : -1, amount: amountOf(text, change), ...place(change) });

  if (gradual) {
    words.push({
      kind: "gradual",
      direction: slowingDown.test(rest) ? -1 : 1,
      amount: amountOf(rest, gradual),
      farAhead: pocoAPoco || /\bal fine\b|\bto (?:the )?end\b/.test(text),
    });
  }

  if (swinging.test(text)) words.push({ kind: "swing", on: true });
  else if (even.test(text) || swinging.test(all)) words.push({ kind: "swing", on: false });
  const onlyTimes = onlyTimesIn(text);
  if (onlyTimes) words.push({ kind: "onlyTimes", ...onlyTimes });
  else if (everyTime.test(text)) words.push({ kind: "everyTime" });
  const plucked = pluckedOrBowed.exec(text);
  if (plucked) words.push({ kind: "plucked", on: Boolean(plucked[1]) });
  return words;
}
