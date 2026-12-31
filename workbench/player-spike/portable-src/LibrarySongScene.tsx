import type { CSSProperties } from "react";

/**
 * The picture on a song's card: its opening staves over a coloured sky and hills, fading into the title below.
 * By day the sky is light and the notes are dark; the dark theme makes it night, with glowing notes.
 *
 * Which colours and which hills is `place`, the song's place in the order the library's songs were added:
 * they are how a song is recognized, so they never follow the filter or the practice status.
 */

// Sky, horizon, hills, printed notes, sun; then the night's sky, its horizon, and the notes and small text in it.
const COLOURS = [
  ["#83d5cc", "#fff1c8", "#117a76", "#103e43", "#fff5cd", "#102940", "#277e80", "#98f1df"],
  ["#ffab88", "#ffe2b8", "#c75235", "#662f28", "#fff6d5", "#321f43", "#a34752", "#ffc3a2"],
  ["#92b9ee", "#fbe1df", "#4562ad", "#202f59", "#fff6df", "#121d49", "#4857a5", "#b8d9ff"],
  ["#f4c666", "#fff1c8", "#b46a1c", "#573617", "#fff9dc", "#30263b", "#98602f", "#ffda89"],
  ["#d6a9df", "#ffdeca", "#96518e", "#532d55", "#fff1d6", "#2a1e46", "#804981", "#f1bdf7"],
  ["#b4d58e", "#fff1bc", "#518043", "#27472e", "#fff9da", "#132f31", "#4b784c", "#d2efa1"],
  ["#faabb8", "#ffe4c7", "#b94b69", "#622741", "#fff6da", "#381f39", "#954466", "#ffb6d0"],
  ["#7fcde3", "#f8edcb", "#247ba2", "#183e56", "#fff7d8", "#102641", "#25648b", "#a4eaff"],
  ["#eeb181", "#ffeecc", "#ac5836", "#582f24", "#fff8df", "#332034", "#975344", "#ffc796"],
  ["#afa9ec", "#ffe1dc", "#6855a9", "#382e62", "#fff4dd", "#211f47", "#635099", "#d0c6ff"],
  ["#e2adbc", "#ffe9ce", "#9f5265", "#602d3f", "#fffad8", "#312039", "#884957", "#ffc1cb"],
  ["#9ecce7", "#e2f5d2", "#347690", "#183b55", "#fffae2", "#10273e", "#376795", "#aae5ff"],
  ["#eec485", "#ffd9ba", "#a95736", "#602d20", "#fff5d3", "#38232d", "#965144", "#ffc09c"],
] as const;
const COLOUR_NAMES = ["--sky", "--dawn", "--hill", "--print", "--sun", "--night", "--dusk", "--glow"] as const;

// Three ranges of hills, far to near, in a 400 × 250 view. The lists have different lengths, so the
// combination comes round again only after 140 songs.
const FAR_HILLS = [
  "M0 202 Q46 191 92 198 T199 192 C248 174 252 187 297 176 S356 151 400 166",
  "M0 153 C75 161 97 206 185 202 S301 177 400 193",
  "M0 195 L54 192 73 188 98 190 149 178 173 181 195 176 253 194 331 197 400 187",
  "M0 184 Q50 169 102 195 C190 225 273 202 315 178 Q366 148 400 148",
  "M0 190 Q63 194 117 185 T221 189 Q260 198 306 185 T400 181",
  "M0 160 L36 174 59 170 95 185 138 194 166 189 221 202 284 199 351 180 400 175",
  "M0 205 C124 213 192 168 264 184 S342 199 400 162",
];
const HILLS = [
  "M0 202 Q57 190 127 208 T263 204 C324 183 351 197 400 171",
  "M0 178 C65 184 82 207 174 211 S327 192 400 204",
  "M0 210 C94 212 106 191 185 198 S319 223 400 185",
  "M0 191 Q25 209 108 208 T253 204 Q333 212 400 190",
  "M0 199 C56 204 60 184 118 197 S198 221 285 210 S376 180 400 182",
];
const NEAR_HILLS = [
  "M0 205 C87 198 120 234 243 215 S354 212 400 192",
  "M0 190 Q99 222 236 218 T400 208",
  "M0 220 C96 223 165 204 245 211 S350 220 400 203",
  "M0 203 Q48 219 150 221 C282 223 337 204 400 178",
];
/** Where the horizon is brightest, in percent of the width. */
const LIGHT = [83, 22, 91, 68, 44, 12, 75];
/** The sun by day and the moon by night, on some of the cards: centre and radius. */
const ORBS = [[343, 177, 25], null, [361, 84, 17], null, [278, 198, 15], null, null, [357, 161, 31], null] as const;

const pick = <T,>(list: readonly T[], place: number): T => list[place % list.length];

/** The card's colours as custom properties: library-cards.css paints the card, its text and its scene with them. */
export function sceneColours(place: number): CSSProperties {
  const colours = pick(COLOURS, place);
  return Object.fromEntries([
    ...COLOUR_NAMES.map((name, index) => [name, colours[index]]),
    ["--light", `${pick(LIGHT, place)}%`],
  ]) as CSSProperties;
}

/** Small stars in the margin the notes fade out in, clear of the moon. */
function stars(place: number) {
  const orb = pick(ORBS, place);
  return Array.from({ length: 6 }, (_, index) => ({
    x: 352 + (17 * index + place * 11) % 39,
    y: 14 + (43 * index + place * 19) % 131,
    r: index % 3 === 0 ? 1.15 : .65,
  })).filter(({ x, y }) => !orb || Math.hypot(x - orb[0], y - orb[1]) >= orb[2] + 7);
}

const loadedOpeningUrls = new Set<string>();

type LibrarySongSceneProps = {
  place: number;
  /** The song's opening staves, or null while there are none: the scene is then drawn without notes. */
  openingUrl: string | null;
};

export function LibrarySongScene({ place, openingUrl }: LibrarySongSceneProps) {
  const orb = pick(ORBS, place);
  const alreadyLoaded = openingUrl !== null && loadedOpeningUrls.has(openingUrl);
  return (
    <div className="song-scene" aria-hidden="true">
      <svg viewBox="0 0 400 250" preserveAspectRatio="none" fill="currentColor" focusable="false">
        <g className="song-scene-stars">
          {stars(place).map(({ x, y, r }) => <circle key={`${x} ${y}`} cx={x} cy={y} r={r} />)}
        </g>
        {orb && <circle className="song-scene-orb" cx={orb[0]} cy={orb[1]} r={orb[2]} />}
        <path opacity=".26" d={`${pick(FAR_HILLS, place)} V254H0Z`} />
        <path opacity=".44" d={`${pick(HILLS, place)} V254H0Z`} />
        <path opacity=".75" d={`${pick(NEAR_HILLS, place)} V254H0Z`} />
      </svg>
      {openingUrl && (
        <div className="song-scene-notes">
          <img
            key={openingUrl}
            src={openingUrl}
            alt=""
            width={1000}
            height={680}
            loading={alreadyLoaded ? "eager" : "lazy"}
            decoding={alreadyLoaded ? "sync" : "async"}
            ref={(image) => {
              if (image?.complete && image.naturalWidth > 0) loadedOpeningUrls.add(openingUrl);
            }}
            onLoad={() => { loadedOpeningUrls.add(openingUrl); }}
            // A picture that cannot be had leaves the scene without notes, not with the browser's broken-picture sign.
            onError={(event) => {
              loadedOpeningUrls.delete(openingUrl);
              event.currentTarget.style.visibility = "hidden";
            }}
          />
        </div>
      )}
    </div>
  );
}
