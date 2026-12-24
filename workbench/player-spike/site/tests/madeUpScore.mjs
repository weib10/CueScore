// Made-up scores for the parser tests: bars written as MusicXML, played by the real songParser.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStrictMinimalDomParser } from "./minimalDom.mjs";

const buildDir = mkdtempSync(join(tmpdir(), "cuescore-made-up-score-"));
after(() => rmSync(buildDir, { recursive: true, force: true }));

/** A module of the player, by its path from this folder. */
export async function load(source) {
  const output = join(buildDir, `${source.replace(/\W+/g, "-")}.mjs`);
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
    fileURLToPath(new URL(source, import.meta.url)),
    "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
  ]);
  return import(pathToFileURL(output).href);
}

const { songDataFromMusicXml } = await load("../../portable-src/songParser.ts");

/** Four divisions to the quarter: 16 is a whole note. */
export const note = (step, duration, extra = "") => (
  `<note>${extra}<pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration><voice>1</voice></note>`
);
export const time = (beats, beatType) => (
  `<attributes><divisions>4</divisions><time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time></attributes>`
);

const partOf = (id, bars) => `<part id="${id}">${bars.map((bar, index) => {
  const [attributes, contents] = Array.isArray(bar) ? bar : [`number="${index + 1}"`, bar];
  return `<measure ${attributes}>${contents}</measure>`;
}).join("")}</part>`;
const scoreOf = (parts) => (
  `<score-partwise><part-list>${parts.map(({ name }, index) => `<score-part id="P${index + 1}"><part-name>${name}</part-name></score-part>`).join("")}</part-list>`
  + `${parts.map(({ bars }, index) => partOf(`P${index + 1}`, bars)).join("")}</score-partwise>`
);

/**
 * A one-part song from its bars; a bar is its contents, or [attributes of <measure>, contents]. `manifest` is what the
 * library says about the song, `background` the other parts of its full score: [{ name, bars }], and `measureMap` where
 * its bars are on the page.
 */
export function perform(bars, { manifest = {}, background, measureMap } = {}) {
  const previous = globalThis.DOMParser;
  globalThis.DOMParser = createStrictMinimalDomParser({
    totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0,
  });
  try {
    return songDataFromMusicXml(
      scoreOf([{ name: "Clarinet", bars }]),
      { id: "synthetic", title: "Synthetic", status: "confirmed", musicXml: "clarinet3.musicxml", pageUrls: [], ...manifest },
      { measureMap, ...(background ? { backgroundXmlText: scoreOf(background) } : {}) },
    );
  } finally {
    globalThis.DOMParser = previous;
  }
}
export const play = (...bars) => perform(bars);

export const near = (value) => Math.round(value * 1000) / 1000;
