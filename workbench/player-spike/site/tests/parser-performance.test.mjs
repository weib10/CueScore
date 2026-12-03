import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const portableSrcDir = fileURLToPath(new URL("../../portable-src", import.meta.url));
const esbuildBin = fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url));
const gate2XmlPath = fileURLToPath(new URL("../../fixtures/gate2-test.musicxml", import.meta.url));

const buildDir = mkdtempSync(join(tmpdir(), "cuescore-wt3-perf-test-"));
after(() => rmSync(buildDir, { recursive: true, force: true }));

function bundleModule(entryPath, outName) {
  const outPath = join(buildDir, outName);
  execFileSync(process.execPath, [
    esbuildBin,
    entryPath,
    "--bundle",
    "--format=esm",
    "--platform=node",
    `--outfile=${outPath}`,
  ]);
  return import(pathToFileURL(outPath).href);
}

const currentSongParser = await bundleModule(join(portableSrcDir, "songParser.ts"), "current-song-parser.mjs");
const currentMelodyBalance = await bundleModule(join(portableSrcDir, "melodyBalance.ts"), "current-melody-balance.mjs");

// Minimal pure-JS XML parser producing DOM nodes compatible with scripts/verify_songparser.mjs.
// Explicitly omits firstElementChild / nextElementSibling (and throws if accessed) to guard compatibility.
function decodeEntities(text) {
  if (!text.includes("&")) return text;
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseMinimalXml(xmlText) {
  const stack = [];
  let root = null;
  let i = 0;
  const len = xmlText.length;

  while (i < len) {
    const lt = xmlText.indexOf("<", i);
    if (lt === -1) break;
    if (lt > i && stack.length > 0) {
      stack[stack.length - 1].textParts.push(decodeEntities(xmlText.slice(i, lt)));
    }
    if (xmlText.startsWith("<!--", lt)) {
      const end = xmlText.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xmlText.startsWith("<?", lt)) {
      const end = xmlText.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xmlText.startsWith("<!DOCTYPE", lt) || xmlText.startsWith("<!doctype", lt)) {
      const end = xmlText.indexOf(">", lt + 9);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (xmlText.startsWith("<![CDATA[", lt)) {
      const end = xmlText.indexOf("]]>", lt + 9);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(xmlText.slice(lt + 9, end === -1 ? len : end));
      }
      i = end === -1 ? len : end + 3;
      continue;
    }
    const gt = xmlText.indexOf(">", lt + 1);
    if (gt === -1) throw new Error("Unclosed XML tag");
    const raw = xmlText.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (raw.startsWith("/")) {
      stack.pop();
      continue;
    }

    const selfClosing = raw.endsWith("/");
    const content = selfClosing ? raw.slice(0, -1).trim() : raw;
    let spaceIdx = -1;
    for (let k = 0; k < content.length; k += 1) {
      const ch = content.charCodeAt(k);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        spaceIdx = k;
        break;
      }
    }
    const rawTag = spaceIdx === -1 ? content : content.slice(0, spaceIdx);
    const colonIdx = rawTag.indexOf(":");
    const tag = colonIdx === -1 ? rawTag : rawTag.slice(colonIdx + 1);
    const attrs = {};
    if (spaceIdx !== -1) {
      const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      attrRe.lastIndex = spaceIdx + 1;
      let match;
      while ((match = attrRe.exec(content)) !== null) {
        attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? "");
      }
    }

    const node = { tag, attrs, textParts: [], children: [] };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }
  if (!root) throw new Error("Empty XML document");
  return root;
}

function createStrictMinimalDomParser(stats, { forbidUnsupportedDomProps = true } = {}) {
  const wrapNode = (rawNode) => {
    const children = rawNode.children.map(wrapNode);
    const fullText = children.length === 0
      ? rawNode.textParts.join("")
      : `${rawNode.textParts.join("")}${children.map((c) => c.textContent).join("")}`;
    const el = {
      tagName: rawNode.tag,
      localName: rawNode.tag,
      nodeName: rawNode.tag,
      textContent: fullText,
      children,
      childNodes: children,
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(rawNode.attrs, name) ? rawNode.attrs[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(rawNode.attrs, name);
      },
      getElementsByTagName(name) {
        stats.totalGetElementsByTagName += 1;
        if (name === "*") stats.wildcardGetElementsByTagName += 1;
        else if (name === "parsererror") stats.parserErrorChecks += 1;
        const out = [];
        const walk = (node) => {
          for (let idx = 0; idx < node.children.length; idx += 1) {
            stats.wildcardVisitedNodes += 1;
            const child = node.children[idx];
            if (name === "*" || child.localName === name) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
    };
    if (forbidUnsupportedDomProps) {
      for (const forbidden of [
        "firstElementChild",
        "lastElementChild",
        "nextElementSibling",
        "previousElementSibling",
        "querySelector",
        "querySelectorAll",
      ]) {
        Object.defineProperty(el, forbidden, {
          get() {
            throw new Error(`Forbidden DOM property accessed (incompatible with verify_songparser.mjs): ${forbidden}`);
          },
        });
      }
    }
    return el;
  };

  return class StrictMinimalDOMParser {
    parseFromString(xmlText) {
      const rootRaw = parseMinimalXml(xmlText);
      const rootEl = wrapNode(rootRaw);
      return {
        documentElement: rootEl,
        getElementsByTagName(name) {
          return rootEl.getElementsByTagName(name);
        },
      };
    }
  };
}

// Deterministic synthetic 20-part x 200-measure wind-band MusicXML generator (~5 MB).
export function generateSyntheticWindBandScore({ partCount = 20, measureCount = 200 } = {}) {
  const partSpecs = [
    { id: "P1", name: "Piccolo", abbrev: "Picc.", inst: "Piccolo", program: 73, channel: 1, transpose: 0, baseOctave: 5 },
    { id: "P2", name: "1st Flute", abbrev: "Fl. 1", inst: "Flute", program: 74, channel: 2, transpose: 0, baseOctave: 5 },
    { id: "P3", name: "2nd Flute", abbrev: "Fl. 2", inst: "Flute", program: 74, channel: 2, transpose: 0, baseOctave: 4 },
    { id: "P4", name: "Oboe", abbrev: "Ob.", inst: "Oboe", program: 69, channel: 3, transpose: 0, baseOctave: 4 },
    { id: "P5", name: "1st Clarinet in Bb", abbrev: "Cl. 1", inst: "Bb Clarinet", program: 72, channel: 4, transpose: -2, baseOctave: 4 },
    { id: "P6", name: "2nd Clarinet in Bb", abbrev: "Cl. 2", inst: "Bb Clarinet", program: 72, channel: 4, transpose: -2, baseOctave: 4 },
    { id: "P7", name: "Clarinet 3 in Bb", abbrev: "Cl. 3", inst: "Bb Clarinet", program: 72, channel: 4, transpose: -2, baseOctave: 4 },
    { id: "P8", name: "Bassoon", abbrev: "Bsn.", inst: "Bassoon", program: 71, channel: 5, transpose: 0, baseOctave: 3 },
    { id: "P9", name: "1st Alto Saxophone", abbrev: "A.Sx. 1", inst: "Alto Saxophone", program: 66, channel: 6, transpose: -9, baseOctave: 4 },
    { id: "P10", name: "2nd Alto Saxophone", abbrev: "A.Sx. 2", inst: "Alto Saxophone", program: 66, channel: 6, transpose: -9, baseOctave: 4 },
    { id: "P11", name: "Tenor Saxophone", abbrev: "T.Sx.", inst: "Tenor Saxophone", program: 67, channel: 7, transpose: -14, baseOctave: 3 },
    { id: "P12", name: "Baritone Saxophone", abbrev: "B.Sx.", inst: "Baritone Saxophone", program: 68, channel: 8, transpose: -21, baseOctave: 3 },
    { id: "P13", name: "1st Trumpet in Bb", abbrev: "Tpt. 1", inst: "Bb Trumpet", program: 57, channel: 9, transpose: -2, baseOctave: 4 },
    { id: "P14", name: "2nd Trumpet in Bb", abbrev: "Tpt. 2", inst: "Bb Trumpet", program: 57, channel: 9, transpose: -2, baseOctave: 4 },
    { id: "P15", name: "1st Horn in F", abbrev: "Hn. 1", inst: "French Horn", program: 61, channel: 11, transpose: -7, baseOctave: 4 },
    { id: "P16", name: "2nd Horn in F", abbrev: "Hn. 2", inst: "French Horn", program: 61, channel: 11, transpose: -7, baseOctave: 3 },
    { id: "P17", name: "Trombone", abbrev: "Tbn.", inst: "Trombone", program: 58, channel: 12, transpose: 0, baseOctave: 3 },
    { id: "P18", name: "Euphonium", abbrev: "Euph.", inst: "Euphonium", program: 59, channel: 13, transpose: 0, baseOctave: 3 },
    { id: "P19", name: "Tuba", abbrev: "Tba.", inst: "Tuba", program: 59, channel: 14, transpose: 0, baseOctave: 2 },
    { id: "P20", name: "Concert Percussion", abbrev: "Perc.", inst: "Snare Drum", program: 48, channel: 10, transpose: 0, baseOctave: 4, unpitched: true },
  ].slice(0, partCount);

  const steps = ["C", "D", "E", "F", "G", "A", "B"];
  const dynamicMarks = ["p", "mp", "mf", "f", "ff"];

  const buildPartMeasures = (spec, pIdx) => {
    const chunks = [`  <part id="${spec.id}">\n`];
    for (let m = 1; m <= measureCount; m += 1) {
      const width = m === 1 || m % 4 !== 0 ? ` width="${220 + (m % 5) * 15}"` : "";
      chunks.push(`    <measure number="${m}"${width}>\n`);

      if (m > 1 && (m - 1) % 32 === 0) {
        chunks.push(`      <print new-page="yes"><system-layout><system-margins><left-margin>50</left-margin><right-margin>50</right-margin></system-margins><top-system-distance>80</top-system-distance></system-layout></print>\n`);
      } else if (m > 1 && (m - 1) % 8 === 0) {
        chunks.push(`      <print new-system="yes"><system-layout><system-margins><left-margin>40</left-margin><right-margin>40</right-margin></system-margins><system-distance>110</system-distance></system-layout></print>\n`);
      }

      if (m === 1 || m === 65 || m === 129 || m === 161) {
        const fifths = m === 1 ? -2 : m === 65 ? -1 : m === 129 ? 0 : -2;
        const beats = m === 65 ? 3 : 4;
        chunks.push(`      <attributes>\n`);
        if (m === 1) chunks.push(`        <divisions>2</divisions>\n`);
        chunks.push(`        <key><fifths>${fifths}</fifths></key>\n`);
        chunks.push(`        <time><beats>${beats}</beats><beat-type>4</beat-type></time>\n`);
        if (m === 1) {
          chunks.push(`        <clef><sign>G</sign><line>2</line></clef>\n`);
          if (spec.transpose !== 0) {
            const octaveChange = Math.trunc(spec.transpose / 12);
            const chromatic = spec.transpose - octaveChange * 12;
            chunks.push(`        <transpose><diatonic>-1</diatonic><chromatic>${chromatic}</chromatic><octave-change>${octaveChange}</octave-change></transpose>\n`);
          }
        }
        if (m === 161 && pIdx === 6) {
          chunks.push(`        <measure-style><multiple-rest>2</multiple-rest></measure-style>\n`);
        }
        chunks.push(`      </attributes>\n`);
      }

      // Navigation & repeat markers
      if (m === 9) {
        chunks.push(`      <barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>\n`);
      }
      if (m === 17) {
        chunks.push(`      <sound segno="S1"/>\n`);
      }
      if (m === 23) {
        chunks.push(`      <barline location="left"><ending number="1" type="start"/></barline>\n`);
      }
      if (m === 24) {
        chunks.push(`      <barline location="right"><bar-style>light-heavy</bar-style><ending number="1" type="stop"/><repeat direction="backward" times="2"/></barline>\n`);
      }
      if (m === 25) {
        chunks.push(`      <barline location="left"><ending number="2" type="start"/></barline>\n`);
      }
      if (m === 26) {
        chunks.push(`      <barline location="right"><ending number="2" type="discontinue"/></barline>\n`);
      }
      if (m === 40) {
        chunks.push(`      <direction placement="above"><direction-type><words>To Coda</words></direction-type><sound tocoda="C1"/></direction>\n`);
      }
      if (m === 80) {
        chunks.push(`      <direction placement="above"><direction-type><words>D.S. al Coda</words></direction-type><sound dalsegno="S1"/></direction>\n`);
      }
      if (m === 81) {
        chunks.push(`      <direction placement="above"><direction-type><coda/></direction-type><sound coda="C1"/></direction>\n`);
      }

      // Tempo & dynamics
      if (m === 1) {
        chunks.push(`      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>108</per-minute></metronome></direction-type><sound tempo="108"/></direction>\n`);
      } else if (m === 65) {
        chunks.push(`      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><beat-unit-dot/><per-minute>80</per-minute></metronome></direction-type><offset>0</offset></direction>\n`);
      } else if (m === 129) {
        chunks.push(`      <direction placement="above"><direction-type><words>Allegro</words></direction-type><sound tempo="132"/></direction>\n`);
      }
      if (m % 8 === 1) {
        const dyn = dynamicMarks[(m + pIdx) % dynamicMarks.length];
        chunks.push(`      <direction placement="below"><direction-type><dynamics><${dyn}/></dynamics></direction-type></direction>\n`);
      }

      const beatsInBar = m >= 65 && m < 129 ? 3 : 4;
      const eighthSlots = beatsInBar * 2;
      const isActiveMelodyPart = (m <= 64 && pIdx === 1) || (m > 64 && m <= 128 && pIdx === 12) || (m > 128 && pIdx === 4);

      if (m === 161 && pIdx === 6) {
        chunks.push(`      <note><rest/><duration>${eighthSlots}</duration><voice>1</voice><type>whole</type></note>\n`);
      } else {
        for (let s = 0; s < eighthSlots; s += 1) {
          const step = steps[(m * 3 + s + pIdx) % steps.length];
          const alter = (m + s + pIdx) % 7 === 0 ? -1 : 0;
          const octave = spec.baseOctave + (isActiveMelodyPart && s % 4 === 2 ? 1 : 0);
          const slurStart = s === 0 && m % 2 === 1;
          const slurStop = s === eighthSlots - 1 && m % 2 === 0;
          const tieStart = s === eighthSlots - 1 && m % 5 === 0;
          const tieStop = s === 0 && m > 1 && (m - 1) % 5 === 0;
          const hasAccent = s === 0 && m % 4 === 1;
          const hasStaccato = s % 2 === 1 && !slurStart && !slurStop && m % 3 === 0;
          const hasNotations = slurStart || slurStop || tieStart || tieStop || hasAccent || hasStaccato;

          chunks.push(`      <note>\n`);
          if (spec.unpitched) {
            chunks.push(`        <unpitched><display-step>${step}</display-step><display-octave>${octave}</display-octave></unpitched>\n`);
          } else {
            chunks.push(`        <pitch><step>${step}</step>${alter !== 0 ? `<alter>${alter}</alter>` : ""}<octave>${octave}</octave></pitch>\n`);
          }
          chunks.push(`        <duration>1</duration><voice>1</voice><type>eighth</type><stem>up</stem>\n`);
          if (tieStart) chunks.push(`        <tie type="start"/>\n`);
          if (tieStop) chunks.push(`        <tie type="stop"/>\n`);
          if (hasNotations) {
            chunks.push(`        <notations>`);
            if (slurStart) chunks.push(`<slur type="start" number="1"/>`);
            if (slurStop) chunks.push(`<slur type="stop" number="1"/>`);
            if (tieStart) chunks.push(`<tied type="start"/>`);
            if (tieStop) chunks.push(`<tied type="stop"/>`);
            if (hasAccent || hasStaccato) {
              chunks.push(`<articulations>${hasAccent ? "<accent/>" : ""}${hasStaccato ? "<staccato/>" : ""}</articulations>`);
            }
            chunks.push(`</notations>\n`);
          }
          chunks.push(`      </note>\n`);

          // Add a chord note on beat 1 for harmony parts so chords are thoroughly exercised
          if (s === 0 && !spec.unpitched && (pIdx === 14 || pIdx === 16) && m % 3 === 0) {
            const chordStep = steps[(m * 3 + s + pIdx + 2) % steps.length];
            chunks.push(`      <note><chord/><pitch><step>${chordStep}</step><octave>${octave}</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type></note>\n`);
          }
        }
      }
      chunks.push(`    </measure>\n`);
    }
    chunks.push(`  </part>\n`);
    return chunks.join("");
  };

  const partListXml = [
    `  <part-list>\n`,
    ...partSpecs.map((spec) => (
      `    <score-part id="${spec.id}"><part-name>${spec.name}</part-name>`
      + `<part-abbreviation>${spec.abbrev}</part-abbreviation>`
      + `<score-instrument id="${spec.id}-I1"><instrument-name>${spec.inst}</instrument-name></score-instrument>`
      + `<midi-instrument id="${spec.id}-I1"><midi-channel>${spec.channel}</midi-channel><midi-program>${spec.program}</midi-program></midi-instrument>`
      + `</score-part>\n`
    )),
    `  </part-list>\n`,
  ].join("");

  const header = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n`
    + `<score-partwise version="4.0">\n`
    + `  <defaults><page-layout><page-height>1683</page-height><page-width>1190</page-width>`
    + `<page-margins type="both"><left-margin>70</left-margin><right-margin>70</right-margin><top-margin>70</top-margin><bottom-margin>70</bottom-margin></page-margins>`
    + `</page-layout></defaults>\n`;

  const clarinetSpec = partSpecs[6] ?? partSpecs[0];
  const clarinetListXml = `  <part-list>\n`
    + `    <score-part id="${clarinetSpec.id}"><part-name>${clarinetSpec.name}</part-name>`
    + `<part-abbreviation>${clarinetSpec.abbrev}</part-abbreviation>`
    + `<score-instrument id="${clarinetSpec.id}-I1"><instrument-name>${clarinetSpec.inst}</instrument-name></score-instrument>`
    + `<midi-instrument id="${clarinetSpec.id}-I1"><midi-channel>${clarinetSpec.channel}</midi-channel><midi-program>${clarinetSpec.program}</midi-program></midi-instrument>`
    + `</score-part>\n  </part-list>\n`;

  const totalXml = `${header}${partListXml}${partSpecs.map((spec, idx) => buildPartMeasures(spec, idx)).join("")}</score-partwise>\n`;
  const clarinetXml = `${header}${clarinetListXml}${buildPartMeasures(clarinetSpec, 6)}</score-partwise>\n`;
  return { clarinetXml, totalXml, partCount: partSpecs.length, measureCount };
}

const syntheticManifest = {
  id: "synthetic-wind-band-20x200",
  title: "Synthetic Wind Band Test Score",
  status: "review",
  statusText: "ok",
  practiceStatus: "practicing",
  createdAt: "2026-11-28T00:00:00Z",
  bpm: 108,
  bpmIsFallback: false,
  partPdf: "clarinet3.pdf",
  totalPdf: "full-score.pdf",
  musicXml: "clarinet3.musicxml",
  totalMusicXml: "total-score.musicxml",
  pageUrls: ["page-1.png", "page-2.png"],
  clarinetPartId: null,
};

function createEdgeCaseXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <defaults>
    <page-layout>
      <page-height>1600</page-height>
      <page-width>1100</page-width>
      <page-margins type="both"><top-margin>55</top-margin></page-margins>
    </page-layout>
  </defaults>
  <part-list>
    <score-part id="P1">
      <part-name>Clarinet 3 in Bb</part-name>
      <part-abbreviation>Cl. 3</part-abbreviation>
      <score-instrument id="P1-I1"><instrument-name>Clarinet</instrument-name></score-instrument>
      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>72</midi-program></midi-instrument>
    </score-part>
    <score-part id="P2">
      <part-name>1st Flute</part-name>
      <score-instrument id="P2-I1"><instrument-name>Flute</instrument-name></score-instrument>
      <midi-instrument id="P2-I1"><midi-channel>2</midi-channel><midi-program>74</midi-program></midi-instrument>
    </score-part>
    <score-part id="P3">
      <part-name>Percussion</part-name>
      <midi-instrument id="P3-I1"><midi-channel>10</midi-channel><midi-program>1</midi-program></midi-instrument>
    </score-part>
  </part-list>
  <part id="P1">
    <measure number="0" implicit="yes" width="120">
      <attributes>
        <divisions>2</divisions>
        <key><fifths>-2</fifths></key>
        <time><beats>2+2</beats><beat-type>4</beat-type></time>
        <transpose><chromatic>-2</chromatic></transpose>
      </attributes>
      <direction><direction-type><dynamics><mf/></dynamics></direction-type><sound dynamics="100" tempo="96"/></direction>
      <note><grace/><pitch><step>F</step><octave>4</octave></pitch><voice>1</voice></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><notations><slur number="1" type="start"/><articulations><accent/><strong-accent/><staccato/></articulations></notations></note>
    </measure>
    <measure number="1" width="240">
      <sound segno="S-FIRST"/>
      <direction><sound segno="S-SECOND" coda="C-FIRST"/></direction>
      <barline location="left"><repeat direction="forward"/><ending number="1" type="start"/></barline>
      <note><cue/><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice></note>
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><tie type="start"/><notations><slur number="1" type="stop"/><slur number="1" type="start"/><tied type="start"/></notations></note>
      <note><chord/><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice></note>
      <backup><duration>4</duration></backup>
      <forward><duration>2</duration></forward>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>2</voice><staff>2</staff></note>
      <barline location="right"><ending number="1" type="stop"/><repeat direction="backward" times="3"/></barline>
    </measure>
    <measure number="2" width="240">
      <attributes><measure-style><multiple-rest>1</multiple-rest></measure-style></attributes>
      <direction><direction-type><metronome><beat-unit>quarter</beat-unit><beat-unit-dot/><per-minute>72</per-minute></metronome></direction-type><offset>2</offset></direction>
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><tie type="stop"/><notations><slur number="1" type="stop"/><tied type="stop"/></notations></note>
      <note><rest/><duration>4</duration><voice>1</voice></note>
    </measure>
    <measure number="3" width="240">
      <attributes><measure-style><multiple-rest>4</multiple-rest></measure-style></attributes>
      <direction><direction-type><dynamics><pp/></dynamics></direction-type><sound tocoda="C-FIRST"/></direction>
      <note><rest/><duration>8</duration><voice>1</voice></note>
    </measure>
    <measure number="4" width="240">
      <sound dalsegno="S-FIRST"/>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1" width="240">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><tie type="start"/></note>
    </measure>
    <measure number="2" width="240">
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><tie type="stop"/></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice></note>
    </measure>
  </part>
  <part id="P3">
    <measure number="1" width="240">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><duration>4</duration><voice>1</voice></note>
    </measure>
  </part>
</score-partwise>`;
}

function loadBaselineFromGit() {
  try {
    execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "a67435c^{commit}"], { stdio: "ignore" });
  } catch {
    return null;
  }
  const baseDir = join(buildDir, "baseline-a67435c");
  const basePortable = join(baseDir, "portable-src");
  const baseSiteApp = join(baseDir, "site", "app");
  execFileSync(process.execPath, [
    "-e",
    `import("node:fs").then((fs) => { fs.mkdirSync(${JSON.stringify(basePortable)}, { recursive: true }); fs.mkdirSync(${JSON.stringify(baseSiteApp)}, { recursive: true }); })`,
  ]);
  const copyFromCommit = (relPath, destPath) => {
    const content = execFileSync("git", ["-C", repoRoot, "show", `a67435c:${relPath}`]);
    writeFileSync(destPath, content);
  };
  for (const name of ["songParser.ts", "melodyBalance.ts", "playbackOrder.ts", "homrLayout.ts"]) {
    copyFromCommit(`workbench/player-spike/portable-src/${name}`, join(basePortable, name));
  }
  for (const name of ["practiceStatus.ts", "testSong.ts"]) {
    copyFromCommit(`workbench/player-spike/site/app/${name}`, join(baseSiteApp, name));
  }
  // PracticePlayer only contributes a type import (`import type { PracticeSongData }`).
  writeFileSync(join(baseSiteApp, "PracticePlayer.ts"), "export type PracticeSongData = any;\n");
  return {
    songParserPath: join(basePortable, "songParser.ts"),
    melodyBalancePath: join(basePortable, "melodyBalance.ts"),
  };
}

const baselinePaths = loadBaselineFromGit();
const baselineSongParser = baselinePaths
  ? await bundleModule(baselinePaths.songParserPath, "baseline-song-parser.mjs")
  : null;
const baselineMelodyBalance = baselinePaths
  ? await bundleModule(baselinePaths.melodyBalancePath, "baseline-melody-balance.mjs")
  : null;

const generated5Mb = generateSyntheticWindBandScore({ partCount: 20, measureCount: 200 });

test("synthetic 20-part x 200-measure wind-band MusicXML falls within 4-6 MB", () => {
  const bytes = Buffer.byteLength(generated5Mb.totalXml, "utf8");
  assert.ok(bytes >= 4 * 1024 * 1024 && bytes <= 6 * 1024 * 1024, `expected 4-6 MB, got ${(bytes / 1024 / 1024).toFixed(2)} MB`);
  assert.equal(generated5Mb.partCount, 20);
  assert.equal(generated5Mb.measureCount, 200);
});

test("songParser makes 0 getElementsByTagName('*') calls and stays 100% compatible with verify_songparser.mjs minimal DOM shim", () => {
  const stats = {
    totalGetElementsByTagName: 0,
    wildcardGetElementsByTagName: 0,
    parserErrorChecks: 0,
    wildcardVisitedNodes: 0,
  };
  const previousDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = createStrictMinimalDomParser(stats, { forbidUnsupportedDomProps: true });
  try {
    const result = currentSongParser.songDataFromMusicXml(generated5Mb.clarinetXml, syntheticManifest, {
      backgroundXmlText: generated5Mb.totalXml,
    });
    assert.equal(stats.wildcardGetElementsByTagName, 0, "must never call getElementsByTagName('*')");
    assert.equal(stats.parserErrorChecks, 2, "only checks parsererror once per XML document");
    assert.ok(result.timeline.length > 200, "repeats and D.S. al Coda expand timeline beyond 200 printed measures");
    assert.ok(result.clarinetEvents.length > 1000, "clarinet events parsed");
    assert.ok(result.backgroundEvents.length > 15000, "19 background parts parsed");
    assert.equal(result.song.hasBackground, true);
    assert.match(result.song.backgroundStatus, /19 個總譜分部/);
  } finally {
    globalThis.DOMParser = previousDOMParser;
  }
});

test("songDataFromMusicXml output is 100% deepEqual to baseline a67435c on gate2 fixture, edge cases, and 5 MB 20-part score", () => {
  if (!baselineSongParser) {
    // History-free exported archive without .git: still assert strict shim parsing of gate2 & edge cases.
    const stats = { totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0 };
    const previousDOMParser = globalThis.DOMParser;
    globalThis.DOMParser = createStrictMinimalDomParser(stats, { forbidUnsupportedDomProps: true });
    try {
      const gate2Xml = readFileSync(gate2XmlPath, "utf8");
      const parsed = currentSongParser.songDataFromMusicXml(gate2Xml, syntheticManifest);
      assert.ok(parsed.timeline.length > 0 && parsed.clarinetEvents.length > 0);
      assert.equal(stats.wildcardGetElementsByTagName, 0);
    } finally {
      globalThis.DOMParser = previousDOMParser;
    }
    return;
  }

  const gate2Xml = readFileSync(gate2XmlPath, "utf8");
  const edgeXml = createEdgeCaseXml();
  const cases = [
    {
      name: "gate2-test.musicxml",
      xml: gate2Xml,
      manifest: { ...syntheticManifest, id: "gate2", title: "Gate 2" },
      options: {},
      expectHighBaselineWildcard: false,
    },
    {
      name: "edge-case-stress.musicxml",
      xml: edgeXml,
      manifest: { ...syntheticManifest, id: "edge-case", title: "Edge Case" },
      options: { backgroundXmlText: edgeXml },
      expectHighBaselineWildcard: false,
    },
    {
      name: "synthetic-5mb-20x200.musicxml",
      xml: generated5Mb.clarinetXml,
      manifest: syntheticManifest,
      options: { backgroundXmlText: generated5Mb.totalXml },
      expectHighBaselineWildcard: true,
    },
  ];

  const previousDOMParser = globalThis.DOMParser;
  try {
    for (const testCase of cases) {
      const beforeStats = { totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0 };
      globalThis.DOMParser = createStrictMinimalDomParser(beforeStats, { forbidUnsupportedDomProps: true });
      const beforeData = baselineSongParser.songDataFromMusicXml(testCase.xml, testCase.manifest, testCase.options);

      const afterStats = { totalGetElementsByTagName: 0, wildcardGetElementsByTagName: 0, parserErrorChecks: 0, wildcardVisitedNodes: 0 };
      globalThis.DOMParser = createStrictMinimalDomParser(afterStats, { forbidUnsupportedDomProps: true });
      const afterData = currentSongParser.songDataFromMusicXml(testCase.xml, testCase.manifest, testCase.options);

      // Strip additive beatCurve (introduced after baseline a67435c) before checking baseline equivalence.
      const normalizedAfterData = {
        ...afterData,
        measureRects: afterData.measureRects.map((item) => {
          const rest = { ...item };
          delete rest.beatCurve;
          return rest;
        }),
      };
      assert.deepEqual(normalizedAfterData, beforeData, `100% deepEqual equivalence failed for ${testCase.name}`);
      assert.equal(afterStats.wildcardGetElementsByTagName, 0, `${testCase.name}: refactored parser must make 0 wildcard calls`);
      if (testCase.expectHighBaselineWildcard) {
        assert.ok(
          beforeStats.wildcardGetElementsByTagName > 50000,
          `expected baseline wildcard calls > 50,000 on 5 MB score, got ${beforeStats.wildcardGetElementsByTagName}`,
        );
      }
    }
  } finally {
    globalThis.DOMParser = previousDOMParser;
  }
});

test("applyAutomaticMelodyBalance preserves overlap-for-emissions vs start-for-gain boundary and matches baseline exactly", () => {
  const timeline = [
    { occurrenceId: "o1", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 4, pass: 1 },
    { occurrenceId: "o2", printedMeasureId: "m2", printedNumber: 2, startBeat: 4, endBeat: 8, pass: 1 },
    { occurrenceId: "o3", printedMeasureId: "m3", printedNumber: 3, startBeat: 8, endBeat: 12, pass: 1 },
  ];
  // Flute starts a long sustained note at beat 3 (inside m1) that overlaps into m2,
  // and plays melodic notes inside m2 and m3. In m1, Trumpet is leader; in m2/m3 Flute is leader.
  // The note starting at beat 3 overlaps m2 (helps Flute win m2) but starts in m1, so its ensembleGain must remain 1!
  const makeEvents = () => ([
    // Unsorted order on purpose
    { startBeat: 8.0, durationBeats: 1, midi: 74, velocity: 0.72, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 9.0, durationBeats: 1, midi: 76, velocity: 0.72, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 10.0, durationBeats: 1, midi: 77, velocity: 0.72, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 11.0, durationBeats: 1, midi: 79, velocity: 0.72, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 0.0, durationBeats: 1, midi: 67, velocity: 0.8, track: "background", partId: "trumpet", partName: "1st Trumpet", instrumentFamily: "brass" },
    { startBeat: 1.0, durationBeats: 1, midi: 69, velocity: 0.8, track: "background", partId: "trumpet", partName: "1st Trumpet", instrumentFamily: "brass" },
    { startBeat: 2.0, durationBeats: 1, midi: 71, velocity: 0.8, track: "background", partId: "trumpet", partName: "1st Trumpet", instrumentFamily: "brass" },
    { startBeat: 3.0, durationBeats: 1, midi: 72, velocity: 0.8, track: "background", partId: "trumpet", partName: "1st Trumpet", instrumentFamily: "brass" },
    // Cross-bar sustained flute note starting at beat 3 (m1) ending at beat 6 (m2)
    { startBeat: 3.0, durationBeats: 3.0, midi: 76, velocity: 0.75, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 6.0, durationBeats: 1.0, midi: 77, velocity: 0.75, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 7.0, durationBeats: 1.0, midi: 79, velocity: 0.75, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    // Zero-duration edge note inside m2 for flute (must still get 1.38 if flute leads m2, matching original predicate)
    { startBeat: 5.0, durationBeats: 0, midi: 76, velocity: 0.7, track: "background", partId: "flute", partName: "1st Flute", instrumentFamily: "woodwind" },
    { startBeat: 0.0, durationBeats: 3.8, midi: 36, velocity: 0.5, track: "background", partId: "tuba", partName: "Tuba", instrumentFamily: "brass" },
  ]);

  const currentEvents = makeEvents();
  const currentLeaders = currentMelodyBalance.applyAutomaticMelodyBalance(currentEvents, timeline);
  assert.equal(currentLeaders[0], "trumpet");
  assert.equal(currentLeaders[1], "flute");
  assert.equal(currentLeaders[2], "flute");

  const crossBarFlute = currentEvents.find((e) => e.partId === "flute" && e.startBeat === 3.0);
  assert.equal(crossBarFlute.ensembleGain, 1, "note starting in previous non-leader measure must NOT get 1.38");
  const zeroDurFlute = currentEvents.find((e) => e.partId === "flute" && e.startBeat === 5.0);
  assert.equal(zeroDurFlute.ensembleGain, 1.38, "startBeat containment still applies to zero-duration notes in leader measure");

  if (baselineMelodyBalance) {
    const baseEvents = makeEvents();
    const baseLeaders = baselineMelodyBalance.applyAutomaticMelodyBalance(baseEvents, timeline);
    assert.deepEqual(currentLeaders, baseLeaders);
    assert.deepEqual(currentEvents, baseEvents);

    // Non-monotonic / overlapping timeline fallback equivalence
    const weirdTimeline = [
      { occurrenceId: "w1", printedMeasureId: "m2", printedNumber: 2, startBeat: 4, endBeat: 8, pass: 1 },
      { occurrenceId: "w2", printedMeasureId: "m1", printedNumber: 1, startBeat: 0, endBeat: 6, pass: 1 },
    ];
    const weirdCurr = makeEvents();
    const weirdBase = makeEvents();
    assert.deepEqual(
      currentMelodyBalance.applyAutomaticMelodyBalance(weirdCurr, weirdTimeline),
      baselineMelodyBalance.applyAutomaticMelodyBalance(weirdBase, weirdTimeline),
    );
    assert.deepEqual(weirdCurr, weirdBase);
  }
});
