import type { Page } from "@playwright/test";
import {
  chooseWholePage, expect, expectPageImageLoaded, openLibrary, openSong, rewriteSongsResponse, songWithPages, test, visiblePlayButton,
  type FixtureSong,
} from "./fixtures";

// What anyone practising does all day: pause and go on, change the tempo, turn the band down, repeat, turn pages.
// Times are read from the page's own audio clock, never from the wall: a busy computer changes when a test looks,
// not what the player has planned to sound.

// None of this depends on the size of the window, and Playwright's WebKit for Windows has no Web Audio.
// Two calls, because the one that asks only for the browser skips without opening a window.
test.skip(({ browserName }) => browserName !== "chromium", "one Chromium window is enough");
test.skip(({ isMobile }) => isMobile, "one Chromium window is enough");

/** A note or click and the audio time it starts at. One that is stopped before that is never heard. */
type Sound = { at: number; stopped: number; frequency?: number; sample?: number };
type Heard = { context: BaseAudioContext; sounds: Sound[]; meter: AnalyserNode };
type HeardWindow = { __heard: Heard };

/** Write down what the page plays, from before its own code runs. */
async function listen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const heard = { sounds: [] } as unknown as Heard;
    (window as unknown as HeardWindow).__heard = heard;
    const planned = new WeakMap<AudioScheduledSourceNode, Sound>();
    const plan = (node: AudioScheduledSourceNode, at: number) => {
      // The metronome that follows the score is planned with the notes even while it is switched off.
      if (node instanceof OscillatorNode && node.type === "square") return;
      const sound = { at, stopped: Infinity, frequency: node instanceof OscillatorNode ? node.frequency.value : undefined,
        // How long the file of samples is tells which one it is.
        sample: node instanceof AudioBufferSourceNode ? node.buffer?.duration : undefined };
      heard.context = node.context;
      heard.sounds.push(sound);
      planned.set(node, sound);
    };
    const startSample = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function start(...args: Parameters<typeof startSample>) {
      plan(this, args[0] ?? 0);
      return startSample.apply(this, args);
    };
    const startOther = AudioScheduledSourceNode.prototype.start;
    AudioScheduledSourceNode.prototype.start = function start(when = 0) {
      plan(this, when);
      return startOther.call(this, when);
    };
    const stop = AudioScheduledSourceNode.prototype.stop;
    AudioScheduledSourceNode.prototype.stop = function stopAt(when = 0) {
      const sound = planned.get(this);
      if (sound) sound.stopped = Math.max(when, this.context.currentTime);
      return stop.call(this, when);
    };
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => AudioNode;
    AudioNode.prototype.connect = function connectAndMeter(this: AudioNode, ...args: unknown[]) {
      if (args[0] instanceof AudioDestinationNode) {
        heard.meter = this.context.createAnalyser();
        heard.meter.fftSize = 32768;
        connect.call(this, heard.meter);
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  });
}

const audioClock = (page: Page) => page.evaluate(() => (window as unknown as HeardWindow).__heard.context.currentTime);

/** When the notes or clicks after `since` sound. */
const soundsAfter = (page: Page, since: number) => page.evaluate((from) => (
  (window as unknown as HeardWindow).__heard.sounds
    .filter(({ at, stopped }) => at > from && stopped > at).map(({ at }) => at).sort((a, b) => a - b)
), since);

/** Seconds from each sound after `since` to the next; empty until there are enough of them to tell a tempo. */
async function gapsAfter(page: Page, since: number): Promise<number[]> {
  const sounds = await soundsAfter(page, since);
  return sounds.length < 5 ? [] : sounds.slice(1).map((at, index) => at - sounds[index]);
}

/** Loudness (RMS) of the last two thirds of a second at the speakers. */
const loudness = (page: Page) => page.evaluate(() => {
  const { meter } = (window as unknown as HeardWindow).__heard;
  const samples = new Float32Array(meter.fftSize);
  meter.getFloatTimeDomainData(samples);
  return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
});

const timeline = (page: Page) => page.getByRole("slider", { name: "樂譜播放位置" });
const bpmSlider = (page: Page) => page.getByRole("slider", { name: "樂譜 BPM" });
const bandVolume = (page: Page) => page.getByRole("slider", { name: "樂團伴奏音量" });
const nowPlaying = (page: Page) => page.locator(".now-copy").filter({ hasText: "樂譜播放" });
const barOnScore = (page: Page, number: number) => page.getByRole("button", { name: `跳到第 ${number} 小節`, exact: true });

/** The beat the player stands at, and the audio time at that moment. */
const place = (page: Page) => page.evaluate(() => ({
  beat: Number(document.querySelector<HTMLInputElement>(".timeline-slider")!.value),
  time: (window as unknown as HeardWindow).__heard.context.currentTime,
}));

async function startPlaying(page: Page): Promise<void> {
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 30_000 });
}

const quarters = (step: string, octave: number) => (
  `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>`.repeat(4)
);

/** A one-part score of eight bars, as many as the one-page song has on its page. `ends` is written at the end of a bar. */
function eightBars(part: { name: string; program: number; step: string; octave: number }, ends: Record<number, string> = {}): string {
  const bars = Array.from({ length: 8 }, (_, index) => `<measure number="${index + 1}">${index ? ""
    : '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction><sound tempo="90"/></direction>'
  }${quarters(part.step, part.octave)}${ends[index + 1] ?? ""}</measure>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>${part.name}</part-name>`
    + `<midi-instrument id="P1-I1"><midi-program>${part.program}</midi-program></midi-instrument></score-part></part-list><part id="P1">${bars}</part></score-partwise>`;
}

/** Peak amplitude at the speakers over the last `seconds` (capped by the analyser buffer). */
const peakLoudnessSince = (page: Page, seconds: number) => page.evaluate((windowSeconds) => {
  const { context, meter } = (window as unknown as HeardWindow).__heard;
  const samples = new Float32Array(meter.fftSize);
  meter.getFloatTimeDomainData(samples);
  const count = Math.max(1, Math.min(samples.length, Math.floor(windowSeconds * context.sampleRate)));
  let peak = 0;
  for (let index = samples.length - count; index < samples.length; index += 1) {
    const magnitude = Math.abs(samples[index]);
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}, seconds);

/** This test's browser gets the song with a band of violins behind it. The library on the server stays as it is. */
async function giveBand(page: Page, song: FixtureSong, ready?: Promise<void>): Promise<void> {
  await rewriteSongsResponse(page, (body) => {
    body.songs.find(({ id }) => id === song.id)!.totalMusicXml = "band.musicxml";
  });
  await page.route(`**/library/${song.id}/band.musicxml`, async (route) => {
    await ready;
    await route.fulfill({
      contentType: "application/xml", body: eightBars({ name: "Violin I", program: 41, step: "A", octave: 4 }),
    });
  });
}

test("tempo presets use the original speed and a cancelled count-in never starts the band", async ({ page }) => {
  const song = songWithPages(1);
  await listen(page);
  await giveBand(page, song);
  await openSong(page, song);
  await barOnScore(page, 3).click();
  const presets = page.getByRole("group", { name: "練習速度預設" });
  for (const [percent, bpm] of [[50, 45], [75, 68], [90, 81], [100, 90]]) {
    await presets.getByRole("button", { name: new RegExp("^" + percent + "%") }).click();
    await expect(bpmSlider(page)).toHaveValue(String(bpm));
    await expect(timeline(page)).toHaveValue("8");
  }
  const count = page.getByRole("button", { name: "播放前預備拍" });
  await expect(count).toHaveAttribute("aria-pressed", "false");
  await count.click();
  const play = visiblePlayButton(page);
  await play.click();
  await expect(play).toHaveAttribute("aria-label", "取消預備拍");
  await expect(play).toHaveText(/[1-4]/);
  await play.click();
  const cancelled = await audioClock(page);
  await expect.poll(() => audioClock(page)).toBeGreaterThan(cancelled + 3);
  await expect(timeline(page)).toHaveValue("8");
  expect(await soundsAfter(page, cancelled)).toEqual([]);
  await startPlaying(page);
  await expect.poll(async () => (await place(page)).beat).toBeGreaterThan(8);
});

test("a band loaded during the count-in plays the first downbeat with the part", async ({ page }) => {
  const song = songWithPages(1);
  let releaseBand!: () => void;
  const bandReady = new Promise<void>((resolve) => { releaseBand = resolve; });
  await listen(page);
  await giveBand(page, song, bandReady);

  const play = visiblePlayButton(page);
  try {
    await openSong(page, song);
    await barOnScore(page, 3).click();
    await bpmSlider(page).fill("60");
    await page.getByRole("button", { name: "播放前預備拍" }).click();
    await play.click();
    await expect(play).toHaveText("4");
    await expect(bandVolume(page)).toBeHidden();
  } finally {
    releaseBand();
  }
  await expect(bandVolume(page)).toBeVisible();
  await expect(play).toHaveAttribute("aria-label", "取消預備拍");

  const downbeat = await page.evaluate(() => {
    const clicks = (window as unknown as HeardWindow).__heard.sounds
      .filter(({ frequency }) => frequency === 1430 || frequency === 960);
    return clicks[0].at + 4; // four quarter notes at 60 BPM
  });
  await expect.poll(() => audioClock(page), { timeout: 10_000 }).toBeGreaterThan(downbeat + .2);
  const attacks = await page.evaluate((firstBeat) => (
    (window as unknown as HeardWindow).__heard.sounds
      .filter(({ at, stopped }) => Math.abs(at - firstBeat) < .2 && stopped > at)
  ), downbeat);

  expect(attacks, "one attack from each track at the first downbeat").toHaveLength(2);
  expect(attacks.map(({ frequency }) => frequency)).toContain(undefined); // sampled clarinet
  expect(attacks.map(({ frequency }) => frequency)).toContain(440); // Violin I's A
  for (const { at } of attacks) expect(at).toBeCloseTo(downbeat, 3);
});

test("turning the recorded clarinet off during the count-in changes every note from the first, and no beat", async ({ page }) => {
  await listen(page);
  await openSong(page, songWithPages(3)); // 60 BPM
  const play = visiblePlayButton(page);
  const voice = page.getByRole("button", { name: "真人錄音音色" });
  await page.getByRole("button", { name: "播放前預備拍" }).click();
  await play.click();
  await expect(play).toHaveText("4");
  const notes = () => page.evaluate(() => (window as unknown as HeardWindow).__heard.sounds
    .filter(({ sample, at, stopped }) => sample !== undefined && stopped > at).map(({ at, sample }) => ({ at, sample })));
  const before = await notes();
  expect(before.length).toBeGreaterThan(3);
  await expect(voice).toHaveAttribute("aria-pressed", "true");
  await voice.click();
  await expect(voice).toHaveAttribute("aria-pressed", "false");

  await expect.poll(async () => (await notes()).every(({ sample }) => sample !== before[0].sample), { message: "no note with the old sound is left" }).toBe(true);
  await expect(play, "still counting").toHaveAttribute("aria-label", "取消預備拍");
  const after = await notes();
  expect(after[0].at, "the first beat stays when it was").toBeCloseTo(before[0].at, 3);
  await expect(play).toHaveAttribute("aria-label", "暫停樂譜", { timeout: 10_000 });
  expect((await notes()).slice(0, after.length), "starting does not schedule it again").toEqual(after);
});

test("pausing keeps the place, and play goes on from there", async ({ page }) => {
  await listen(page);
  await openSong(page, songWithPages(3)); // one beat a second
  await barOnScore(page, 3).click();
  await expect(timeline(page)).toHaveValue("8");
  await startPlaying(page);
  await expect.poll(async () => (await place(page)).beat, { message: "well into bar 3" }).toBeGreaterThan(10);

  const playing = await place(page);
  await visiblePlayButton(page).click();
  await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "播放樂譜");
  const paused = await place(page);
  expect(paused.beat, "the beat it is paused at").toBeGreaterThanOrEqual(playing.beat);
  expect(paused.beat, "the beat it is paused at").toBeLessThan(playing.beat + paused.time - playing.time + 1);
  expect(await soundsAfter(page, paused.time), "notes heard while it is paused").toEqual([]);

  await startPlaying(page);
  const [resumed] = await soundsAfter(page, paused.time);
  await expect.poll(async () => {
    const now = await place(page);
    return Math.abs(now.beat - (paused.beat + now.time - resumed));
  }, { message: "beats away from where the music is, had it gone on from where it was paused" }).toBeLessThan(1);
});

test("a new BPM is heard at once while the music plays", async ({ page }) => {
  await listen(page);
  await openSong(page, songWithPages(3));
  await startPlaying(page);
  await expect.poll(async () => Math.max(...await gapsAfter(page, 0)), { message: "seconds from note to note at 60 BPM" }).toBeCloseTo(1, 2);

  await bpmSlider(page).fill("150");
  await expect(page.getByText("150 BPM", { exact: true })).toBeVisible();
  const changed = await audioClock(page);
  // The first gap is the rest of the note that was sounding, so it is shorter.
  await expect.poll(async () => Math.max(...await gapsAfter(page, changed)), { message: "seconds from note to note once it says 150 BPM" }).toBeCloseTo(.4, 2);
});

test("a third of the printed tempo plays as slow as it says", async ({ page }) => {
  await listen(page);
  await openSong(page, songWithPages(1)); // printed at 90
  await bpmSlider(page).fill("30");
  await expect(page.getByText("30 BPM", { exact: true }).first()).toBeVisible();
  await startPlaying(page);
  await expect.poll(async () => Math.max(...await gapsAfter(page, 0)), { message: "seconds from note to note at 30 BPM" }).toBeCloseTo(2, 2);
});

test("the band is heard, and at 0 it is not", async ({ page }) => {
  const song = songWithPages(1);
  await listen(page);
  await giveBand(page, song);
  await openSong(page, song);
  await page.getByRole("slider", { name: "Clarinet 3 音量" }).fill("0");
  await bandVolume(page).fill("0.5");
  await startPlaying(page);
  await expect.poll(() => loudness(page), { message: "the band alone, at 50%" }).toBeGreaterThan(.005);
  await bandVolume(page).fill("0");
  await expect.poll(() => loudness(page), { message: "the band alone, at 0" }).toBeLessThan(.0001);
  await expect(visiblePlayButton(page), "it is quiet although the music still plays").toHaveAttribute("aria-label", "暫停樂譜");
});

test("a delayed full score joins playback in place without interrupting the solo part", async ({ page }) => {
  const song = songWithPages(1);
  let releaseBand!: () => void;
  const bandReady = new Promise<void>((resolve) => { releaseBand = resolve; });
  await listen(page);
  await giveBand(page, song, bandReady);

  try {
    await openSong(page, song);
    await expect(bandVolume(page)).toBeHidden();
    await startPlaying(page);
    await expect.poll(async () => (await place(page)).beat).toBeGreaterThan(.5);

    const soloBeforeJoin = await page.evaluate(() => (
      (window as unknown as HeardWindow).__heard.sounds
        .filter(({ frequency }) => frequency === undefined)
        .map(({ at, stopped }) => ({ at, stopped }))
    ));
    expect(soloBeforeJoin.length, "solo notes are already scheduled").toBeGreaterThan(2);

    releaseBand();
    await expect(bandVolume(page)).toBeVisible();
    await expect.poll(async () => page.evaluate(() => (
      (window as unknown as HeardWindow).__heard.sounds
        .filter(({ frequency, at, stopped }) => frequency === 440 && stopped > at).length
    )), { message: "Violin I notes join without pausing" }).toBeGreaterThan(0);

    // None of the solo notes scheduled before the band arrived were cut short early.
    const interruptedSolo = await page.evaluate((beforeCount) => {
      const solo = (window as unknown as HeardWindow).__heard.sounds
        .filter(({ frequency }) => frequency === undefined)
        .slice(0, beforeCount);
      return solo.filter(({ at, stopped }) => stopped <= at + .1).length;
    }, soloBeforeJoin.length);
    expect(interruptedSolo, "solo notes must not be interrupted when the band arrives").toBe(0);

    // Mute solo without pausing: the band itself is audibly playing.
    await page.getByRole("slider", { name: "Clarinet 3 音量" }).fill("0");
    await expect.poll(() => loudness(page), { message: "late-joined band is heard after muting solo" }).toBeGreaterThan(.005);
    await expect(visiblePlayButton(page)).toHaveAttribute("aria-label", "暫停樂譜");
  } finally {
    releaseBand();
  }
});

test("first beat leaks no sound when solo is saved at 0 and metronome is off, fresh or after a loud song", async ({ page }) => {
  const mutedSong = songWithPages(1);
  const loudSong = songWithPages(3);
  await listen(page);
  await page.addInitScript(({ mutedId, loudId }) => {
    localStorage.setItem(
      `practice-settings:${mutedId}`,
      JSON.stringify({ version: 6, partVolume: 0, backgroundVolume: 0, metronomeOn: false }),
    );
    localStorage.setItem(
      `practice-settings:${loudId}`,
      JSON.stringify({ version: 6, partVolume: 1, backgroundVolume: .7, metronomeOn: true }),
    );
  }, { mutedId: mutedSong.id, loudId: loudSong.id });

  // 1. Fresh page load: press play without touching any volume control.
  await openSong(page, mutedSong);
  await startPlaying(page);
  await expect.poll(() => audioClock(page)).toBeGreaterThan(.25);
  expect(await peakLoudnessSince(page, .3), "no beat-1 leak on fresh load with part=0 and metronome off").toBeLessThan(1e-5);
  await visiblePlayButton(page).click();

  // 2. Play a loud song (part=1, metronome=on), then return and immediately play the muted song.
  await openLibrary(page);
  await openSong(page, loudSong);
  await startPlaying(page);
  await expect.poll(() => loudness(page), { message: "loud song is audible" }).toBeGreaterThan(.01);
  await visiblePlayButton(page).click();

  await page.getByRole("button", { name: "返回曲庫" }).click();
  await page.getByRole("button", { name: mutedSong.title }).first().click();
  await expectPageImageLoaded(page, 1);
  const beforePlayClock = await audioClock(page);
  await startPlaying(page);
  await expect.poll(async () => (await audioClock(page)) - beforePlayClock).toBeGreaterThan(.25);
  const elapsed = (await audioClock(page)) - beforePlayClock;
  expect(
    await peakLoudnessSince(page, Math.min(.3, elapsed)),
    "no beat-1 leak after switching from a loud song to a muted song",
  ).toBeLessThan(1e-5);
});

test("the band's volume is still there when the song is opened again", async ({ page }) => {
  const song = songWithPages(1);
  await giveBand(page, song);
  await openSong(page, song);
  await bandVolume(page).fill("0.2");
  await expect(bandVolume(page)).toHaveValue("0.2");
  await page.goto("about:blank"); // closed, not only left for the library
  await openSong(page, song);
  await expect(bandVolume(page), "the band's volume once the song is open again").toHaveValue("0.2");
});

test("in the second time through a repeat, a tap on a bar stays in the second time", async ({ page }) => {
  const song = songWithPages(1);
  await page.route(`**/library/${song.id}/clarinet3.musicxml`, (route) => route.fulfill({
    contentType: "application/xml",
    body: eightBars({ name: "Clarinet 3", program: 72, step: "G", octave: 4 }, { 4: '<barline location="right"><repeat direction="backward"/></barline>' }),
  }));
  await openSong(page, song);
  await barOnScore(page, 3).click();
  await expect(nowPlaying(page)).toContainText("第 3 小節");
  await expect(nowPlaying(page), "the first time").not.toContainText("第 2 次");
  // Bars 1 to 4 are 16 beats, so beat 20 is bar 2 again.
  await timeline(page).fill("20");
  await expect(nowPlaying(page)).toContainText("第 2 小節");
  await expect(nowPlaying(page)).toContainText("第 2 次");
  await barOnScore(page, 3).click();
  await expect(nowPlaying(page)).toContainText("第 3 小節");
  await expect(nowPlaying(page), "the bar that was tapped").toContainText("第 2 次");
  await barOnScore(page, 2).click();
  await expect(nowPlaying(page)).toContainText("第 2 小節");
  await expect(nowPlaying(page), "an earlier bar in the second time").toContainText("第 2 次");
  await expect(timeline(page)).toHaveValue("20");
  await timeline(page).fill("20.5");
  await expect(timeline(page)).toHaveValue("20.5");
  await barOnScore(page, 2).click();
  await expect(nowPlaying(page)).toContainText("第 2 小節");
  await expect(nowPlaying(page), "the current bar tapped mid-measure in the second time").toContainText("第 2 次");
  await expect(timeline(page)).toHaveValue("20");
});

test("after a page was turned by hand, the score follows the music again at the next page", async ({ page }) => {
  const song = songWithPages(3);
  await chooseWholePage(page, song);
  await openSong(page, song);
  // The last beat of page 1: eight bars of four.
  await timeline(page).fill("31");
  const pager = page.getByRole("navigation", { name: "分頁切換" });
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(pager).toContainText("3 / 3");
  await expectPageImageLoaded(page, 3);
  await startPlaying(page);
  await expect(pager, "the music has reached page 2").toContainText("2 / 3");
  await expectPageImageLoaded(page, 2);
});

test("in whole-page mode, crossing to page 2 shows page 2 immediately without a loading stall on the first and second pass", async ({ page }) => {
  const song = songWithPages(3);
  await chooseWholePage(page, song);
  let releasePage2!: () => void;
  let markPage2Requested!: () => void;
  const page2Requested = new Promise<void>((resolve) => { markPage2Requested = resolve; });
  const page2Gate = new Promise<void>((resolve) => { releasePage2 = resolve; });
  let page2Requests = 0;
  await page.route(`**/library/${song.id}/pages/page-2.png`, async (route) => {
    page2Requests += 1;
    if (page2Requests === 1) {
      markPage2Requested();
      await page2Gate;
    }
    await route.continue();
  });

  await openSong(page, song);
  const pager = page.getByRole("navigation", { name: "分頁切換" });
  await expect(pager).toContainText("1 / 3");

  // Page 2 must start preloading in the background while still on page 1.
  await page2Requested;
  const page2Response = page.waitForResponse((response) => response.url().includes(`/library/${song.id}/pages/page-2.png`) && response.status() === 200);
  releasePage2();
  await page2Response;
  await expect.poll(() => page.locator('.pdf-page[data-page="2"] img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

  // Record whether .score-loading ever appears during either crossing.
  await page.evaluate(() => {
    (window as unknown as { __sawScoreLoading: boolean }).__sawScoreLoading = Boolean(document.querySelector(".score-loading"));
    const observer = new MutationObserver(() => {
      if (document.querySelector(".score-loading")) {
        (window as unknown as { __sawScoreLoading: boolean }).__sawScoreLoading = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    (window as unknown as { __scoreLoadingObserver: MutationObserver }).__scoreLoadingObserver = observer;
  });

  // First crossing to page 2 (bar 9 starts at beat 32).
  await timeline(page).fill("32");
  await expect(pager).toContainText("2 / 3");
  await expectPageImageLoaded(page, 2);
  await expect(barOnScore(page, 9)).toHaveClass(/is-current/);

  // Repeat back to page 1 and cross to page 2 a second time.
  await timeline(page).fill("0");
  await expect(pager).toContainText("1 / 3");
  await timeline(page).fill("32");
  await expect(pager).toContainText("2 / 3");
  await expectPageImageLoaded(page, 2);
  await expect(barOnScore(page, 9)).toHaveClass(/is-current/);

  const sawLoading = await page.evaluate(() => {
    (window as unknown as { __scoreLoadingObserver: MutationObserver }).__scoreLoadingObserver.disconnect();
    return (window as unknown as { __sawScoreLoading: boolean }).__sawScoreLoading;
  });
  expect(sawLoading, "loading placeholder should never appear when crossing to preloaded page 2").toBe(false);
  expect(page2Requests, "page 2 should be fetched once by preload and reused").toBe(1);
});

test("the metronome that runs by itself changes speed while it runs", async ({ page }) => {
  await listen(page);
  await openSong(page, songWithPages(3));
  await page.getByRole("button", { name: "獨立節拍器", exact: true }).click();
  const bpm = page.getByRole("spinbutton", { name: "節拍器速度 BPM" });
  await bpm.fill("120");
  await page.getByRole("button", { name: "開始打拍", exact: true }).click();
  // It plans one click at a time. A computer that is held up can make one late but never early: the shortest gap tells the tempo.
  await expect.poll(async () => Math.min(...await gapsAfter(page, 0)), { message: "seconds from click to click at 120 BPM" }).toBeCloseTo(.5, 2);

  await bpm.fill("200");
  const changed = await audioClock(page);
  await expect(page.getByRole("button", { name: "停止打拍", exact: true })).toBeVisible();
  await expect.poll(async () => Math.min(...await gapsAfter(page, changed)), { message: "seconds from click to click once it says 200 BPM" }).toBeCloseTo(.3, 2);
});

test("an import sends the pages that were chosen", async ({ page }) => {
  // Not a real upload: it would add a song in the middle of the run. The answer is the one for a PDF the library already has.
  const song = songWithPages(3);
  const sent: string[] = [];
  await page.route("**/api/import", async (route) => {
    sent.push(route.request().postDataBuffer()?.toString("latin1") ?? "");
    await route.fulfill({ status: 200, json: { ok: true, existing: true, id: song.id } });
  });
  const pdf = await page.request.get(`/library/${song.id}/clarinet3-original.pdf`);
  await openLibrary(page);
  await page.getByRole("button", { name: "＋ 新增樂譜" }).first().click();
  const dialog = page.getByRole("dialog", { name: "匯入 Clarinet 3 樂譜" });
  await expect(dialog.getByLabel("起始頁")).toBeHidden();
  await expect(dialog.getByRole("button", { name: "加入並辨識" })).toBeDisabled();
  const url = dialog.locator('input[name="youtubeUrl"]');
  await expect(url).toBeHidden();
  await dialog.locator("summary").click();
  await expect(url).toBeVisible();
  await dialog.getByLabel(/Clarinet 3 分部譜 PDF/).setInputFiles({ name: "three-pages.pdf", mimeType: "application/pdf", buffer: await pdf.body() });
  await expect(dialog.locator(".file-field")).toContainText("three-pages.pdf");
  await expect(dialog.getByLabel("結束頁")).toBeVisible();
  await expect(dialog.getByLabel("結束頁")).toHaveValue("3");
  await dialog.getByLabel("起始頁").fill("2");
  await dialog.getByLabel("結束頁").fill("2");
  await dialog.getByRole("button", { name: "加入並辨識" }).click();
  await expect(dialog).toBeHidden();
  const field = (name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n(.*)\\r\\n`).exec(sent[0])?.[1];
  expect(sent).toHaveLength(1);
  expect({ from: field("pageStart"), to: field("pageEnd") }, "the pages of the PDF that were sent").toEqual({ from: "2", to: "2" });
});
