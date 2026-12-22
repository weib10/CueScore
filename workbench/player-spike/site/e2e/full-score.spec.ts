import type { Page } from "@playwright/test";
import {
  chooseInstrument, expect, expectPageImageLoaded, openLibrary, openSongMenu, scratchSong, test, visiblePlayButton,
} from "./fixtures";

// A cello song's full score with two cello parts: until the player says which one is theirs the whole score plays
// behind their part; after that only their own part is left out. Checked by what the page hands to Web Audio.

/** The full score's parts: each repeats one pitch of its own, so a sounding pitch names its part. */
const PARTS = [
  { name: "Violin I", program: 41, step: "A", octave: 5, hertz: 880 },
  { name: "Cello 1", program: 43, step: "G", octave: 2, hertz: 98 },
  { name: "Cello 2", program: 43, step: "D", octave: 3, hertz: 146.83 },
  { name: "Contrabass", program: 44, step: "E", octave: 2, hertz: 82.41 },
];

/** As long as a one-page scratch song: 8 bars of 4/4 at its tempo (fixtures/make_e2e_library.py). */
function fullScore(): string {
  const bar = (part: typeof PARTS[number], number: number) => `<measure number="${number}">${number === 1
    ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes><direction><sound tempo="90"/></direction>'
    : ""}${`<note><pitch><step>${part.step}</step><octave>${part.octave}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>`.repeat(4)}</measure>`;
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list>${PARTS.map((part, index) => (
    `<score-part id="P${index + 1}"><part-name>${part.name}</part-name><midi-instrument id="P${index + 1}-I1"><midi-program>${part.program}</midi-program></midi-instrument></score-part>`
  )).join("")}</part-list>${PARTS.map((part, index) => (
    `<part id="P${index + 1}">${Array.from({ length: 8 }, (_, number) => bar(part, number + 1)).join("")}</part>`
  )).join("")}</score-partwise>`;
}

type Sounds = { samples: number[]; synths: Array<{ when: number; hertz: number }> };

/** Write down every note the page schedules (not the metronome), from before its own code runs. */
async function recordSounds(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const sounds: Sounds = { samples: [], synths: [] };
    (window as unknown as { __sounds: Sounds }).__sounds = sounds;
    const sampleStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function start(...args: Parameters<typeof sampleStart>) {
      sounds.samples.push(args[0] ?? 0);
      return sampleStart.apply(this, args);
    };
    // OscillatorNode inherits start() from AudioScheduledSourceNode.
    const synthStart = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function start(when = 0) {
      if (this.type === "square") return synthStart.call(this, when); // the metronome's click
      sounds.synths.push({ when, hertz: Math.round(this.frequency.value * 100) / 100 });
      return synthStart.call(this, when);
    };
  });
}

/** Open the song afresh, play, and tell what sounds on each of the first four beats: own notes (samples) and the full score's parts. */
async function firstBeats(page: Page, songId: string): Promise<Array<{ own: number; parts: string[] }>> {
  await page.goto("about:blank"); // so that the next line loads the page, and its records start empty
  await page.goto(`/#song=${songId}`);
  await expectPageImageLoaded(page, 1);
  const play = visiblePlayButton(page);
  await play.click();
  await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
  const { samples, synths } = await page.evaluate(() => (window as unknown as { __sounds: Sounds }).__sounds);
  await play.click();
  const beats = [...new Set([...samples, ...synths.map((synth) => synth.when)].map((when) => when.toFixed(3)))]
    .sort((a, b) => Number(a) - Number(b)).slice(0, 4);
  return beats.map((beat) => ({
    own: samples.filter((when) => when.toFixed(3) === beat).length,
    parts: synths.filter((synth) => synth.when.toFixed(3) === beat)
      .map((synth) => PARTS.find((part) => Math.abs(part.hertz - synth.hertz) < .5)?.name ?? `${synth.hertz} Hz`).sort(),
  }));
}

test("a full score with two cello parts plays whole until one is chosen, then without that one", async ({ page }, testInfo) => {
  const song = scratchSong(testInfo, "full-score");
  const hasAudio = await page.evaluate(() => typeof window.AudioContext === "function");
  // Playwright's WebKit build for Windows ships without Web Audio; real iPad Safari has it.
  test.skip(!hasAudio, "this browser build has no Web Audio (AudioContext is undefined), so nothing can play");
  await recordSounds(page);
  await openLibrary(page);
  await chooseInstrument(page, "大提琴");

  let sheet = await openSongMenu(page, song);
  await sheet.getByLabel(`為${song.title}匯入總譜 MusicXML`, { exact: true })
    .setInputFiles({ name: "full-score.musicxml", mimeType: "application/xml", buffer: Buffer.from(fullScore()) });
  await expect(page.getByText("總譜已匯入；請再選擇總譜裡的大提琴聲部")).toBeVisible();
  const everyPart = PARTS.map((part) => part.name).sort();
  expect(await firstBeats(page, song.id), "no part chosen yet").toEqual(Array(4).fill({ own: 1, parts: everyPart }));

  await openLibrary(page);
  sheet = await openSongMenu(page, song);
  await sheet.getByRole("combobox").filter({ hasText: "Cello 2" }).selectOption({ label: "Cello 2" });
  await expect(page.getByText(`已設定「${song.title}」的大提琴聲部，播放時不會重複`)).toBeVisible();
  expect(await firstBeats(page, song.id), "Cello 2 is the player's own")
    .toEqual(Array(4).fill({ own: 1, parts: everyPart.filter((name) => name !== "Cello 2") }));
});
