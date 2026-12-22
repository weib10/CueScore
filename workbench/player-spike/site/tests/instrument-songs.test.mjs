import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { createStrictMinimalDomParser } from "./minimalDom.mjs";

// A song belongs to an instrument (Clarinet 3 or 大提琴): it decides how the part sounds and which
// part of a full score is the player's own.  These run the real songParser on small scores.
const buildDirectory = mkdtempSync(join(tmpdir(), "cuescore-instrument-songs-"));
const output = join(buildDirectory, "song-parser.mjs");
execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url)),
  fileURLToPath(new URL("../../portable-src/songParser.ts", import.meta.url)),
  "--bundle", "--format=esm", "--platform=node", `--outfile=${output}`,
]);
const { normalizeSongManifest, songDataFromMusicXml } = await import(pathToFileURL(output).href);
after(() => rmSync(buildDirectory, { recursive: true, force: true }));

const stats = () => ({ totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0 });
const previousDomParser = globalThis.DOMParser;
globalThis.DOMParser = createStrictMinimalDomParser(stats());
after(() => { globalThis.DOMParser = previousDomParser; });

const manifest = (fields = {}) => ({
  id: "song-1",
  title: "合成測試曲",
  status: "review",
  pageUrls: ["page-1.png"],
  musicXml: "clarinet3.musicxml",
  ...fields,
});

/** One measure of 4/4 holding one whole note, in each part given as [id, name, program, clef, step, octave]. */
function score(parts) {
  const partList = parts.map(([id, name, program]) => `
    <score-part id="${id}"><part-name>${name}</part-name>${program
      ? `<midi-instrument id="${id}-I1"><midi-program>${program}</midi-program></midi-instrument>` : ""}</score-part>`).join("");
  const bodies = parts.map(([id, , , clef, step, octave]) => `
  <part id="${id}"><measure number="1">
    <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time>
      <clef><sign>${clef[0]}</sign><line>${clef[1]}</line></clef></attributes>
    <note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><type>whole</type></note>
  </measure></part>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0"><part-list>${partList}</part-list>${bodies}
</score-partwise>`;
}
const TREBLE = ["G", 2];
const BASS = ["F", 4];

test("a manifest's instrument: missing, unknown or the old wording is Clarinet 3; partId falls back to clarinetPartId", () => {
  assert.equal(normalizeSongManifest(manifest()).instrument, "clarinet3", "a song from before instruments");
  assert.equal(normalizeSongManifest(manifest({ instrument: "B-flat Clarinet 3" })).instrument, "clarinet3");
  assert.equal(normalizeSongManifest(manifest({ instrument: "kazoo" })).instrument, "clarinet3");
  assert.equal(normalizeSongManifest(manifest({ instrument: "cello" })).instrument, "cello");
  assert.equal(normalizeSongManifest(manifest({ instrument: "toString" })).instrument, "clarinet3", "not a property of every object");

  assert.equal(normalizeSongManifest(manifest({ clarinetPartId: "P3" })).partId, "P3", "a choice saved before the rename still counts");
  assert.equal(normalizeSongManifest(manifest({ partId: "P4", clarinetPartId: "P3" })).partId, "P4");
  assert.equal(normalizeSongManifest(manifest({ partId: null, clarinetPartId: "P3" })).partId, null, "a manifest with partId speaks for itself");
  assert.equal(normalizeSongManifest(manifest()).partId, null);
  assert.equal("clarinetPartId" in normalizeSongManifest(manifest({ clarinetPartId: "P3" })), false);
});

test("the part sounds where its instrument plays it: a written C4 is 58 on Clarinet 3 (in B♭) and 60 on 大提琴", () => {
  const clarinet = songDataFromMusicXml(score([["P1", "Clarinet 3", 72, TREBLE, "C", 4]]), manifest());
  assert.deepEqual(clarinet.partEvents.map((event) => event.midi), [58]);
  assert.equal(clarinet.song.instrument, "clarinet3");
  assert.equal(clarinet.song.subtitle, "Clarinet 3 in B♭ · 原始分部譜");
  assert.deepEqual(clarinet.partEvents.map((event) => [event.track, event.midiProgram, event.instrumentFamily]), [["part", 72, "woodwind"]]);

  const cello = songDataFromMusicXml(score([["P1", "Cello", 43, BASS, "C", 4]]), manifest({ instrument: "cello" }));
  assert.deepEqual(cello.partEvents.map((event) => event.midi), [60]);
  assert.equal(cello.song.instrument, "cello");
  assert.equal(cello.song.subtitle, "大提琴 · 原始分部譜");
  assert.deepEqual(cello.partEvents.map((event) => [event.track, event.midiProgram, event.instrumentFamily]), [["part", 43, "strings"]]);

  // Whatever the OMR called the part, it is the song's instrument that plays it.
  const unnamed = songDataFromMusicXml(score([["P1", "Voice", 53, BASS, "G", 2]]), manifest({ instrument: "cello" }));
  assert.deepEqual(unnamed.partEvents.map((event) => [event.midi, event.midiProgram, event.instrumentFamily]), [[43, 43, "strings"]]);
});

test("a cello song's background leaves out the cello part, keeps the double bass, and a chosen part wins", () => {
  const ownPart = score([["P1", "Violoncello", 43, BASS, "C", 3]]);
  const fullScore = score([
    ["P1", "Violin I", 41, TREBLE, "E", 5],
    ["P2", "Clarinet 3 in Bb", 72, TREBLE, "D", 5],
    ["P3", "Violoncello", 43, BASS, "C", 3],
    ["P4", "Contrabass", 44, BASS, "C", 2],
  ]);
  const backgroundParts = (data) => [...new Set(data.backgroundEvents.map((event) => event.partName))];

  const cello = songDataFromMusicXml(ownPart, manifest({ instrument: "cello" }), { backgroundXmlText: fullScore });
  assert.deepEqual(backgroundParts(cello), ["Violin I", "Clarinet 3 in Bb", "Contrabass"]);
  assert.equal(cello.song.backgroundStatus, "已加入 3 個總譜分部");

  const clarinet = songDataFromMusicXml(ownPart, manifest(), { backgroundXmlText: fullScore });
  assert.deepEqual(backgroundParts(clarinet), ["Violin I", "Violoncello", "Contrabass"], "a Clarinet 3 song leaves out Clarinet 3");

  const chosen = songDataFromMusicXml(ownPart, manifest({ instrument: "cello", partId: "P4" }), { backgroundXmlText: fullScore });
  assert.deepEqual(backgroundParts(chosen), ["Violin I", "Clarinet 3 in Bb", "Violoncello"], "the part the player chose is left out");

  // A cello in the background keeps its own program and family.
  const celloInBackground = clarinet.backgroundEvents.filter((event) => event.partName === "Violoncello");
  assert.deepEqual(celloInBackground.map((event) => [event.midi, event.midiProgram, event.instrumentFamily]), [[48, 43, "strings"]]);
});

test("with two parts that could be the player's own, none is left out until the player chooses", () => {
  const ownPart = score([["P1", "Violoncello", 43, BASS, "C", 3]]);
  const fullScore = score([
    ["P1", "Violin I", 41, TREBLE, "E", 5],
    ["P2", "Cello 1", 43, BASS, "G", 3],
    ["P3", "Cello 2", 43, BASS, "C", 3],
  ]);
  const backgroundParts = (fields) => [...new Set(
    songDataFromMusicXml(ownPart, manifest({ instrument: "cello", ...fields }), { backgroundXmlText: fullScore })
      .backgroundEvents.map((event) => event.partName),
  )];
  assert.deepEqual(backgroundParts({}), ["Violin I", "Cello 1", "Cello 2"], "neither cello is dropped by a guess");
  assert.deepEqual(backgroundParts({ partId: "P3" }), ["Violin I", "Cello 1"]);
});

test("a score with no part at all names the song's instrument", () => {
  assert.throws(
    () => songDataFromMusicXml(`<?xml version="1.0"?><score-partwise version="4.0"><part-list/></score-partwise>`, manifest({ instrument: "cello" })),
    { message: "MusicXML 裡找不到大提琴聲部或小節" },
  );
  assert.throws(
    () => songDataFromMusicXml(`<?xml version="1.0"?><score-partwise version="4.0"><part-list/></score-partwise>`, manifest()),
    { message: "MusicXML 裡找不到 Clarinet 3 聲部或小節" },
  );
});
