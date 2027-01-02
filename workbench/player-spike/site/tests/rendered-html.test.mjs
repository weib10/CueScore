import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { build } from "esbuild";
import { readPlayerSources } from "./playerParts.mjs";
import { readLibrarySources } from "./libraryParts.mjs";

const execFileAsync = promisify(execFile);

/**
 * Server-side render of the practice player.  The player and react-dom/server
 * go into one bundle (a second copy of React would break the hooks).  The
 * bundle is CommonJS because react-dom/server needs Node's built-in modules.
 */
async function render() {
  const output = join(tmpdir(), `practice-player-ssr-${process.pid}-${Date.now()}.cjs`);
  try {
    await build({
      stdin: {
        contents: [
          'import { createElement } from "react";',
          'import { renderToString } from "react-dom/server";',
          'import { PracticePlayer } from "./app/PracticePlayer";',
          "export const render = () => renderToString(createElement(PracticePlayer));",
        ].join("\n"),
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        sourcefile: "practice-player-ssr-entry.tsx",
        loader: "tsx",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      jsx: "automatic",
      loader: { ".musicxml": "text" },
      // pdfjs-dist is only imported while a PDF page loads, never during the server render.
      external: ["pdfjs-dist"],
      outfile: output,
      logLevel: "error",
    });
    const { render: renderPlayer } = await import(pathToFileURL(output).href);
    return renderPlayer();
  } finally {
    await rm(output, { force: true });
  }
}

test("server-renders the Clarinet 3 practice player", async () => {
  const html = await render();
  // The render finished and produced the player markup (the old check was the worker's HTTP 200).
  assert.match(html, /^<main class="practice-app"/);
  // Rendered on its own (no LibraryApp above it) the player falls back to the desktop layout.
  assert.match(html, /^<main class="practice-app" data-layout="desktop">/);
  assert.match(html, /播放核心測試曲/);
  assert.match(html, /Clarinet 3/);
  assert.match(html, /A–B 循環/);
  assert.match(html, /速度改變時音高保持不變/);
  assert.doesNotMatch(html, /class="(?:score-hint|app-footer)"/);
  assert.match(html, /YouTube/);
  assert.doesNotMatch(html, /設定練習片段|配對這份樂譜/);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton|Your site is taking shape/i);

  // The page shell that users actually get is portable-src/index.html, not the component output.
  const shell = await readFile(new URL("../../portable-src/index.html", import.meta.url), "utf8");
  assert.match(shell, /<html lang="zh-Hant">/);
  assert.match(shell, /<title>CueScore<\/title>/);
  assert.doesNotMatch(shell, /codex-preview|react-loading-skeleton|Your site is taking shape/i);
});

test("ships the local score, PDF worker, and timeline implementation", async () => {
  const [source, audio, player, library] = await Promise.all([
    readFile(new URL("../app/testSong.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/audioEngine.ts", import.meta.url), "utf8"),
    readPlayerSources(),
    readLibrarySources(),
  ]);
  await Promise.all([
    access(new URL("../public/pdf.worker.min.mjs", import.meta.url)),
    access(new URL("../public/audio/clarinet-sprite.m4a", import.meta.url)),
    access(new URL("../public/audio/MS-Basic-LICENSE.md", import.meta.url)),
    ...["piccolo", "flute", "oboe", "bassoon", "sax", "trumpet", "horn", "trombone", "tuba", "electric-bass", "electric-guitar", "timpani", "cello-solo", "cello-pizz", "clarinet-recorded"]
      .map((name) => access(new URL(`../public/audio/instruments/${name}.m4a`, import.meta.url))),
  ]);
  assert.match(source, /performanceOrder = \[1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8, 9/);
  assert.match(source, /writtenMidi - 2/);
  assert.match(audio, /createPeriodicWave/);
  assert.match(audio, /scheduleSampledInstrument/);
  assert.match(audio, /url: "\/audio\/clarinet-sprite\.m4a"/);
  assert.match(audio, /createStereoPanner/);
  assert.match(audio, /part \* 1\.06/);
  assert.match(audio, /background \* \.43/);
  assert.match(audio, /normalizedTempoMap\(options\.tempoMap, options\.bpm\)/);
  assert.match(audio, /scoreSecondsAtBeat\(clippedStart/);
  assert.match(player, /只顯示已配對這份樂譜的影片/);
  assert.match(player, /videoSongIds\(youtubeLibrary\.videos\[videoId\]\)\.includes\(song\.songId\)/);
  assert.match(player, /可和樂譜同時播放/);
  assert.match(player, /搜尋 YouTube 影片/);
  assert.match(player, /原始 PDF/);
  assert.match(player, /辨識譜/);
  assert.doesNotMatch(player, /scoreSync|startYouTubeGuideAt|save-segment|設定練習片段/);
  assert.match(library, /加入總譜/);
  assert.match(library, /\.musicxml,\.xml,\.mxl/);
  assert.match(library, /manifest\.totalMusicXml/);
  assert.match(library, /name="pageStart"/);
  assert.match(library, /name="pageEnd"/);
  assert.match(library, /取消辨識/);
  assert.match(library, /刪除曲目/);
  assert.doesNotMatch(library, /open-musescore|在 PC 開啟 MuseScore|媽媽確認正確/);
  assert.doesNotMatch(library, /manifest\.legacyBackgroundEnabled &&/);
  await assert.rejects(access(new URL("../app/_sites-preview/SkeletonPreview.tsx", import.meta.url)));
});

test("automatically follows a melody when it moves between score parts", async () => {
  const output = join(tmpdir(), `melody-balance-${process.pid}-${Date.now()}.mjs`);
  const esbuild = fileURLToPath(new URL("../node_modules/esbuild/bin/esbuild", import.meta.url));
  await execFileAsync(process.execPath, [esbuild,
    fileURLToPath(new URL("../../portable-src/melodyBalance.ts", import.meta.url)),
    "--bundle", "--platform=node", "--format=esm", `--outfile=${output}`,
  ]);
  const { applyAutomaticMelodyBalance } = await import(`${pathToFileURL(output).href}?test=${Date.now()}`);
  const timeline = Array.from({ length: 6 }, (_, index) => ({
    occurrenceId: `o${index}`, printedMeasureId: `m${index}`, printedNumber: index + 1,
    startBeat: index * 4, endBeat: index * 4 + 4, pass: 1,
  }));
  const events = [];
  const add = (partId, partName, instrumentFamily, measure, pitches, duration = .9, velocity = .58) => {
    pitches.forEach((midi, index) => events.push({
      startBeat: measure * 4 + index, durationBeats: duration, midi, velocity,
      track: "background", partId, partName, instrumentFamily,
    }));
  };
  for (let measure = 0; measure < 3; measure += 1) {
    add("flute", "1st Flute", "woodwind", measure, [72, 74, 76, 74]);
    add("horn", "1st and 2nd Horns", "brass", measure, [52, 55], 3.8, .45);
    add("tuba", "Tuba", "brass", measure, [36], 3.8, .5);
  }
  for (let measure = 3; measure < 6; measure += 1) {
    add("trumpet", "1st Trumpet", "brass", measure, [67, 69, 71, 72], .9, .64);
    add("flute", "1st Flute", "woodwind", measure, [72], 3.8, .42);
    add("tuba", "Tuba", "brass", measure, [36, 38], 1.8, .5);
  }
  const leaders = applyAutomaticMelodyBalance(events, timeline);
  assert.deepEqual(leaders, ["flute", "flute", "flute", "trumpet", "trumpet", "trumpet"]);
  assert.ok(events.some((event) => event.partId === "flute" && event.startBeat < 12 && event.ensembleGain === 1.38));
  assert.ok(events.some((event) => event.partId === "trumpet" && event.startBeat >= 12 && event.ensembleGain === 1.38));
  assert.ok(events.filter((event) => event.partId === "tuba").every((event) => event.ensembleGain === 1));
});
