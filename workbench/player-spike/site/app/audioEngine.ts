import { scheduleMetronomeClick, scoreCountIn } from "./metronome";
import { beatAtScoreSeconds, normalizedTempoMap, scoreSecondsAtBeat } from "./scoreSync";
import { velocityAt } from "./swell";
import type { MeasureOccurrence, NoteEvent, TempoPoint } from "./testSong";

/** Which clarinet every clarinet part plays with: a recorded one, or the SoundFont's that the player had before it. */
export type ClarinetVoice = "standard" | "recorded";

type SampleBankId =
  | "clarinet" | "clarinet-recorded" | "piccolo" | "flute" | "oboe" | "bassoon" | "sax"
  | "trumpet" | "horn" | "trombone" | "tuba"
  | "electric-bass" | "electric-guitar" | "timpani" | "cello" | "cello-pizz";

type SampleBank = {
  url: string;
  midiNotes: readonly number[];
  strideSeconds: number;
  soundSeconds: number;
  /** A held note's loop, for samples made to loop: where each sample's starts, and where it jumps back to that. */
  loop?: { startSeconds: readonly number[]; endSeconds: readonly number[] };
  /** A plucked note dies away by itself: it is never held longer than its sample. */
  diesAway?: true;
  gain: number;
  cutoff: number;
  /** Seconds the note takes to reach full level, and to fade at its end (a slurred note uses its own short ones). */
  attack: number;
  release: number;
};

type Envelope = Partial<Pick<SampleBank, "attack" | "release">>;

const notes = (start: number, end: number, step = 4): number[] => {
  const result: number[] = [];
  for (let midi = start; midi <= end; midi += step) result.push(midi);
  return result;
};

const shortBank = (
  slug: Exclude<SampleBankId, "clarinet" | "clarinet-recorded" | "cello" | "cello-pizz">,
  start: number,
  end: number,
  gain: number,
  cutoff: number,
  envelope: Envelope = {},
): SampleBank => ({
  url: `/audio/instruments/${slug}.wav`,
  midiNotes: notes(start, end),
  strideSeconds: 2,
  soundSeconds: 4 / 3,
  gain,
  cutoff,
  attack: envelope.attack ?? .014,
  release: envelope.release ?? .14,
});

const sampleBanks: Record<SampleBankId, SampleBank> = {
  clarinet: {
    url: "/audio/clarinet-sprite.wav",
    midiNotes: notes(48, 96),
    strideSeconds: 10,
    soundSeconds: 8,
    gain: 3.25,
    cutoff: 8800,
    attack: .014,
    release: .14,
  },
  piccolo: shortBank("piccolo", 60, 100, 3, 10500),
  flute: shortBank("flute", 56, 96, 2.8, 9800),
  oboe: shortBank("oboe", 48, 88, 2.4, 8200),
  bassoon: shortBank("bassoon", 28, 72, 2.7, 6200),
  sax: shortBank("sax", 40, 84, 2.9, 7600),
  trumpet: shortBank("trumpet", 44, 88, 1.9, 8800),
  horn: shortBank("horn", 32, 80, 2.2, 7200),
  trombone: shortBank("trombone", 28, 72, 1.55, 6800),
  tuba: shortBank("tuba", 20, 64, 1.45, 5200),
  "electric-bass": shortBank("electric-bass", 24, 64, 2.35, 4800, { attack: .006 }),
  "electric-guitar": shortBank("electric-guitar", 36, 84, 1.3, 7200, { attack: .006 }),
  timpani: shortBank("timpani", 32, 64, 3, 5000, { release: .28 }),
  // A recorded clarinet, every semitone (fixtures/build_tinysol_samples.py).
  "clarinet-recorded": {
    url: "/audio/instruments/clarinet-recorded.wav",
    midiNotes: notes(50, 91, 1),
    strideSeconds: 3.7,
    soundSeconds: 3.5,
    loop: {
      startSeconds: [
        1.64, 1.84, 1.84, 1.84, 1.84, 1.84, 1.80, 1.84, 1.84, 1.84,
        1.24, 1.76, 1.80, 1.84, 1.16, 1.84, 1.84, 1.80, 1.24, 1.00,
        1.84, 1.52, 1.16, 1.32, 1.84, 1.84, 1.72, 1.84, 1.84, 1.36,
        1.48, 1.60, 1.84, 1.72, 1.84, 1.84, 1.80, 1.32, 1.64, 1.80,
        1.76, 1.76,
      ],
      endSeconds: [
        3.40000, 3.39456, 3.41583, 3.40771, 3.39088, 3.41578, 3.35420, 3.41646, 3.40898, 3.41315,
        3.10014, 3.32014, 3.37084, 3.39156, 2.76952, 3.39891, 3.39288, 3.41420, 2.79039, 2.93415,
        3.39837, 3.11683, 2.71388, 3.40649, 3.41918, 3.41796, 3.27066, 3.41741, 3.41814, 2.91252,
        3.03274, 3.38621, 3.39660, 3.35587, 3.41070, 3.41868, 3.41683, 3.13855, 3.35288, 3.39061,
        3.31329, 3.41782,
      ],
    },
    gain: 3.25,
    cutoff: 8800,
    attack: .014,
    release: .14,
  },
  // A recorded solo cello, every semitone (fixtures/build_tinysol_samples.py), because it is someone's own part.
  cello: {
    url: "/audio/instruments/cello-solo.wav",
    midiNotes: notes(36, 84, 1),
    strideSeconds: 3.7,
    soundSeconds: 3.5,
    loop: {
      startSeconds: [
        1.36, 1.80, 1.28, 1.08, 1.48, 1.60, 1.20, 1.08, 1.44, 1.56,
        1.56, 1.60, 1.24, 1.80, 1.32, 1.72, 1.36, 1.36, 1.56, 1.48,
        1.64, 1.84, 1.24, 1.40, 1.68, 1.24, 1.08, 1.80, 1.48, 1.80,
        1.08, 1.32, 1.16, 1.08, 1.00, 1.24, 1.32, 1.28, 1.16, 1.36,
        1.04, 1.32, 1.04, 1.04, 1.40, 1.12, 1.24, 1.00, 1.40,
      ],
      endSeconds: [
        2.93497, 3.40213, 3.37737, 2.73896, 3.40961, 3.35179, 2.86503, 3.22299, 3.14413, 3.26413,
        3.35465, 3.23029, 2.90658, 3.39610, 2.94803, 3.41764, 2.96816, 2.96508, 3.25351, 3.34463,
        3.33528, 3.41129, 3.40612, 3.14857, 3.27823, 2.90485, 3.06358, 3.37719, 3.09651, 3.40925,
        3.06998, 3.36168, 2.89937, 3.20694, 2.91896, 3.17968, 3.08830, 2.83882, 2.90390, 3.01497,
        2.91156, 3.25252, 2.68104, 3.11624, 3.33315, 3.22544, 2.81546, 2.90122, 3.07810,
      ],
    },
    gain: 2.25,
    cutoff: 9000,
    attack: .012,
    release: .16,
  },
  // Another cello, plucked (fixtures/build_cello_pizz_samples.py).
  "cello-pizz": {
    url: "/audio/instruments/cello-pizz.wav",
    midiNotes: notes(36, 72, 3),
    strideSeconds: 3,
    soundSeconds: 2.8,
    diesAway: true,
    gain: 2.25,
    cutoff: 9000,
    attack: .002,
    release: .2,
  },
};

/**
 * The samples a note plays with, from its General MIDI program (counted from 1, as MusicXML
 * writes it).  The song's own part carries its instrument's program (songParser sets it), so
 * Clarinet 3 plays the clarinet and 大提琴 the cello.
 */
function sampleBankFor(event: NoteEvent): SampleBankId | null {
  const program = event.midiProgram ?? 0;
  if (program === 72) return "clarinet";
  // Only as the song's own part: the other strings of a full score have no samples and play as
  // synthesized strings, which are much louder, so a sampled cello would be lost among them.
  if (program === 43 && event.track === "part") return event.plucked ? "cello-pizz" : "cello";
  if (program === 73) return "piccolo";
  if (program === 74) return "flute";
  if (program === 69) return "oboe";
  if (program === 71) return "bassoon";
  if (program >= 65 && program <= 68) return "sax";
  if (program === 57) return "trumpet";
  if (program === 61) return "horn";
  if (program === 58) return "trombone";
  if (program === 59) return "tuba";
  if (program >= 33 && program <= 40) return "electric-bass";
  if (program >= 25 && program <= 32) return "electric-guitar";
  if (program === 48 && event.instrumentFamily === "percussion") return "timpani";
  return null;
}

const isClarinet = (bank: SampleBankId | null): boolean => bank === "clarinet" || bank === "clarinet-recorded";
const otherClarinet = (bank: SampleBankId): SampleBankId => bank === "clarinet" ? "clarinet-recorded" : "clarinet";

/** Air blown through the clarinet: noise around this pitch, as loud to the ear as a tone of the same velocity. */
const air = { frequency: 1700, q: .6, gain: .35, sampleRate: 22050, seconds: 2 };

/** The same noise every time and on every device, so that two versions of the player can be compared. */
function fillWithNoise(samples: Float32Array): void {
  let state = 1;
  for (let index = 0; index < samples.length; index += 1) {
    state = (state * 48271) % 2147483647;
    samples[index] = state / 1073741823.5 - 1;
  }
}

type EngineOptions = {
  bpm: number;
  speed: number;
  startBeat: number;
  stopBeat: number;
  /** Play this range round and round (stopBeat is then its end); the first lap may start inside it. */
  loop?: { startBeat: number; endBeat: number } | null;
  events: NoteEvent[];
  tempoMap?: TempoPoint[];
  countIn?: { timeSignature: MeasureOccurrence["timeSignature"] };
};

export type PracticeAudioEngineOptions = {
  decodeTimeoutMs?: number;
};

const DEFAULT_DECODE_TIMEOUT_MS = 15_000;

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "name" in error
    && (error as { name?: unknown }).name === "AbortError",
  );
}

export class PracticeAudioEngine {
  private context: AudioContext | null = null;
  private partGain: GainNode | null = null;
  /** Clarinet 3's own colour: its notes reach partGain through this filter. */
  private clarinetPresence: BiquadFilterNode | null = null;
  private backgroundGain: GainNode | null = null;
  private metronomeGain: GainNode | null = null;
  private activeNodes = new Set<AudioScheduledSourceNode>();
  private periodicWave: PeriodicWave | null = null;
  private sampleBuffers = new Map<SampleBankId, AudioBuffer>();
  private airNoise: AudioBuffer | null = null;
  private samplePromises = new Map<SampleBankId, Promise<void>>();
  private failedBanks = new Set<SampleBankId>();
  private abortControllers = new Map<SampleBankId, AbortController>();
  private contextGeneration = 0;
  private lastVolumes: { part: number; background: number; metronome: number } | null = null;
  private clarinetVoice: ClarinetVoice = "recorded";
  private readonly decodeTimeoutMs: number;
  private playing = false;
  private schedulerTimer: number | null = null;
  private queuedEvents: NoteEvent[] = [];
  private nextEventIndex = 0;
  private scheduledThroughBeat = 0;
  private playbackStartBeat = 0;
  private playbackStopBeat = 0;
  private anchorTime = 0;
  private anchorBeat = 0;
  private anchorScoreSeconds = 0;
  private countIn: { clicks: Set<AudioScheduledSourceNode>; start: number; pulses: number; interval: number } | null = null;
  private loop: { startBeat: number; endBeat: number; startSeconds: number; endSeconds: number } | null = null;
  /** The lap being scheduled, which can be ahead of the one being heard: when it starts, and where in the score. */
  private lapTime = 0;
  private lapScoreSeconds = 0;
  private bpm = 84;
  private speed = 1;
  private tempoMap: TempoPoint[] = [{ beat: 0, bpm: 84 }];

  constructor(options?: PracticeAudioEngineOptions) {
    const timeout = options?.decodeTimeoutMs;
    this.decodeTimeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_DECODE_TIMEOUT_MS;
  }

  /** From now on clarinets are to play with this voice. Until its samples are there they go on with the other one's. */
  setClarinetVoice(voice: ClarinetVoice): void {
    this.clarinetVoice = voice;
  }

  /** The samples an event is to be played with. */
  private wantedBank(event: NoteEvent): SampleBankId | null {
    const bank = sampleBankFor(event);
    return bank === "clarinet" && this.clarinetVoice === "recorded" ? "clarinet-recorded" : bank;
  }

  /** The samples it can be played with now: a clarinet whose own are missing borrows the other voice's. */
  private playableBank(event: NoteEvent): SampleBankId | null {
    const wanted = this.wantedBank(event);
    if (!wanted || !isClarinet(wanted) || this.sampleBuffers.has(wanted)) return wanted;
    const other = otherClarinet(wanted);
    return this.sampleBuffers.has(other) ? other : wanted;
  }

  /**
   * Download and decode the instrument samples without touching playback.
   * The banks are several megabytes, so warming them while the score is still
   * being read keeps the first tap on play from sitting silent.  This never
   * resumes the context, so it is safe to call outside a user gesture.
   */
  async preload(events: NoteEvent[] = []): Promise<void> {
    this.ensureContext();
    await this.loadRequestedBanks(events, true);
  }

  /** True once every sample this score needs is decoded and ready to schedule. */
  isPrepared(events: NoteEvent[] = []): boolean {
    if (!this.context || (this.context.state as string) === "closed") return false;
    for (const bank of this.requestedBanks(events)) {
      if (!this.sampleBuffers.has(bank)) return false;
    }
    return true;
  }

  async prepare(events: NoteEvent[] = []): Promise<void> {
    this.ensureContext();
    if (this.context && (this.context.state as string) !== "running") await this.context.resume();
    await this.loadRequestedBanks(events, true);
  }

  /** Abort in-flight downloads for banks the active score does not need. */
  cancelUnusedPreloads(activeEvents: NoteEvent[] = []): void {
    const keep = this.requestedBanks(activeEvents);
    for (const [bankId, controller] of Array.from(this.abortControllers.entries())) {
      if (keep.has(bankId)) continue;
      this.abortControllers.delete(bankId);
      this.samplePromises.delete(bankId);
      try { controller.abort(); } catch { /* ignore */ }
    }
  }

  dispose(): void {
    this.stop();
    const context = this.context;
    this.resetContextState();
    this.lastVolumes = null;
    if (context && (context.state as string) !== "closed") {
      try {
        void Promise.resolve(context.close()).catch(() => {});
      } catch { /* ignore */ }
    }
  }

  private resetContextState(): void {
    this.stopSources();
    for (const controller of this.abortControllers.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.abortControllers.clear();
    this.contextGeneration += 1;
    this.context = null;
    this.partGain = null;
    this.clarinetPresence = null;
    this.backgroundGain = null;
    this.metronomeGain = null;
    this.periodicWave = null;
    this.sampleBuffers.clear();
    this.airNoise = null;
    this.samplePromises.clear();
    this.failedBanks.clear();
  }

  private requestedBanks(events: NoteEvent[]): Set<SampleBankId> {
    const requested = new Set<SampleBankId>();
    for (const event of events) {
      const bank = this.wantedBank(event);
      if (bank) requested.add(bank);
    }
    return requested;
  }

  private async loadRequestedBanks(events: NoteEvent[], retryFailed: boolean): Promise<void> {
    await Promise.all(Array.from(this.requestedBanks(events), async (bank) => {
      await this.loadSampleBank(bank, retryFailed);
      if (isClarinet(bank) && this.failedBanks.has(bank)) await this.loadSampleBank(otherClarinet(bank), retryFailed);
    }));
  }

  private ensureContext(): void {
    if (this.context && (this.context.state as string) === "closed") {
      this.resetContextState();
    }
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: "interactive" });
      const compressor = this.context.createDynamicsCompressor();
      compressor.threshold.value = -10;
      compressor.knee.value = 8;
      compressor.ratio.value = 5;
      compressor.attack.value = .006;
      compressor.release.value = .16;

      const masterGain = this.context.createGain();
      masterGain.gain.value = .9;
      compressor.connect(masterGain);
      masterGain.connect(this.context.destination);

      this.partGain = this.context.createGain();
      this.backgroundGain = this.context.createGain();
      this.metronomeGain = this.context.createGain();
      if (this.lastVolumes) {
        this.partGain.gain.value = this.lastVolumes.part * 1.06;
        this.backgroundGain.gain.value = this.lastVolumes.background * .43;
        this.metronomeGain.gain.value = this.lastVolumes.metronome * .34;
      }

      this.partGain.connect(compressor);
      // Keep the clarinet soloist centred and present without making the ensemble harsh.
      this.clarinetPresence = this.context.createBiquadFilter();
      this.clarinetPresence.type = "peaking";
      this.clarinetPresence.frequency.value = 1850;
      this.clarinetPresence.Q.value = .75;
      this.clarinetPresence.gain.value = 2.5;
      this.clarinetPresence.connect(this.partGain);

      const backgroundTone = this.context.createBiquadFilter();
      backgroundTone.type = "lowpass";
      backgroundTone.frequency.value = 5200;
      backgroundTone.Q.value = .45;
      this.backgroundGain.connect(backgroundTone);
      backgroundTone.connect(compressor);
      this.metronomeGain.connect(compressor);

      // A warmer fallback than a plain square wave if the sample cannot load.
      const real = new Float32Array(16);
      const imag = new Float32Array([0, 1, .07, .46, .035, .23, .025, .13, .018, .075, .012, .04, .009, .022, .006, .012]);
      this.periodicWave = this.context.createPeriodicWave(real, imag, { disableNormalization: false });
    }
  }

  private applyGainImmediate(param: AudioParam | undefined, target: number, now: number): void {
    if (!param) return;
    param.cancelScheduledValues?.(0);
    param.value = target;
    param.setValueAtTime(target, now);
  }

  private snapVolumes(): void {
    if (!this.lastVolumes || !this.context || (this.context.state as string) === "closed") return;
    const now = this.context.currentTime;
    this.applyGainImmediate(this.partGain?.gain, this.lastVolumes.part * 1.06, now);
    this.applyGainImmediate(this.backgroundGain?.gain, this.lastVolumes.background * .43, now);
    this.applyGainImmediate(this.metronomeGain?.gain, this.lastVolumes.metronome * .34, now);
  }

  setVolumes(part: number, background: number, metronome: number): void {
    this.lastVolumes = { part, background, metronome };
    if (!this.context || (this.context.state as string) === "closed") return;
    if (!this.playing || (this.context.state as string) !== "running") {
      this.snapVolumes();
      return;
    }
    const now = this.context.currentTime;
    this.partGain?.gain.setTargetAtTime(part * 1.06, now, .025);
    this.backgroundGain?.gain.setTargetAtTime(background * .43, now, .025);
    this.metronomeGain?.gain.setTargetAtTime(metronome * .34, now, .02);
  }

  private decodeWithTimeout(
    context: AudioContext,
    encoded: ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<AudioBuffer> {
    return new Promise<AudioBuffer>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Audio decode timed out after ${this.decodeTimeoutMs}ms`));
      }, this.decodeTimeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => context.decodeAudioData(encoded))
        .then(
          (decoded) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(decoded);
          },
          (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          },
        );
    });
  }

  private async loadSampleBank(bankId: SampleBankId, retryFailed = false): Promise<void> {
    if (!this.context || (this.context.state as string) === "closed") return;
    if (this.sampleBuffers.has(bankId)) {
      this.failedBanks.delete(bankId);
      return;
    }
    if (retryFailed) {
      this.failedBanks.delete(bankId);
    } else if (this.failedBanks.has(bankId)) {
      return;
    }
    let promise = this.samplePromises.get(bankId);
    if (!promise) {
      const context = this.context;
      const generation = this.contextGeneration;
      const definition = sampleBanks[bankId];
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      if (controller) this.abortControllers.set(bankId, controller);
      const createdPromise: Promise<void> = (
        controller
          ? fetch(definition.url, { signal: controller.signal })
          : fetch(definition.url)
      )
        .then((response) => {
          if (!response.ok) throw new Error(`${bankId} sample HTTP ${response.status}`);
          return response.arrayBuffer();
        })
        .then((encoded) => {
          if (controller?.signal.aborted) throw createAbortError();
          if (this.contextGeneration !== generation || this.context !== context || (context.state as string) === "closed") {
            throw createAbortError();
          }
          return this.decodeWithTimeout(context, encoded, controller?.signal);
        })
        .then((decoded) => {
          if (
            this.contextGeneration !== generation
            || this.context !== context
            || this.samplePromises.get(bankId) !== createdPromise
          ) {
            return;
          }
          this.sampleBuffers.set(bankId, decoded);
          this.failedBanks.delete(bankId);
        })
        .catch((error) => {
          if (
            this.contextGeneration !== generation
            || this.context !== context
            || this.samplePromises.get(bankId) !== createdPromise
          ) {
            return;
          }
          this.sampleBuffers.delete(bankId);
          if (!controller?.signal.aborted && !isAbortError(error)) {
            // Playback must remain usable offline even if an old cached build is
            // missing the new asset; scheduleNote will use the synth fallback,
            // while a later preload() or prepare() can retry.
            this.failedBanks.add(bankId);
          }
        })
        .finally(() => {
          if (this.samplePromises.get(bankId) === createdPromise) {
            this.samplePromises.delete(bankId);
          }
          if (controller && this.abortControllers.get(bankId) === controller) {
            this.abortControllers.delete(bankId);
          }
        });
      promise = createdPromise;
      this.samplePromises.set(bankId, promise);
    }
    await promise;
  }

  private playRequest = 0;

  async play(options: EngineOptions): Promise<void> {
    const request = ++this.playRequest;
    this.ensureContext();
    if (this.context && (this.context.state as string) !== "running") await this.context.resume();
    await this.loadRequestedBanks(options.events, false);
    if (request !== this.playRequest) return;
    this.stopSources();
    if (!this.context || (this.context.state as string) === "closed") return;
    this.snapVolumes();
    this.playing = true;
    this.anchorTime = this.context.currentTime + .045;
    this.bpm = options.bpm;
    this.speed = options.speed;
    this.tempoMap = normalizedTempoMap(options.tempoMap, options.bpm);
    this.loop = options.loop && options.loop.endBeat > options.loop.startBeat ? {
      ...options.loop,
      startSeconds: scoreSecondsAtBeat(options.loop.startBeat, this.tempoMap, options.bpm),
      endSeconds: scoreSecondsAtBeat(options.loop.endBeat, this.tempoMap, options.bpm),
    } : null;
    // At the end of the loop, or a rounding error before it, is at its start.
    const startBeat = this.loop && options.startBeat >= this.loop.endBeat - .001 ? this.loop.startBeat : options.startBeat;
    this.anchorBeat = startBeat;
    this.anchorScoreSeconds = scoreSecondsAtBeat(startBeat, this.tempoMap, options.bpm);
    this.playbackStopBeat = this.loop ? this.loop.endBeat : options.stopBeat;
    this.queuedEvents = [...options.events].sort((a, b) => a.startBeat - b.startBeat);
    // The grace notes of the first note come before it, so they need a moment first.
    const leadSeconds = this.graceNotesOf(startBeat).reduce((longest, event) => Math.max(
      longest, this.anchorScoreSeconds - scoreSecondsAtBeat(event.startBeat, this.tempoMap, options.bpm),
    ), 0);
    if (options.countIn) {
      const { pulses, interval } = scoreCountIn(
        startBeat, options.countIn.timeSignature, options.tempoMap, options.bpm, options.speed,
      );
      const start = this.anchorTime + Math.max(0, leadSeconds / this.speed - pulses * interval);
      this.countIn = { start, pulses, interval, clicks: new Set() };
      for (let pulse = 0; pulse < pulses; pulse++) {
        const click = scheduleMetronomeClick(this.context, this.context.destination, start + pulse * interval, pulse === 0 ? 2 : 0, .65);
        this.countIn.clicks.add(click);
        this.trackNode(click);
      }
      this.anchorTime = start + pulses * interval;
    } else {
      this.anchorTime += leadSeconds / this.speed;
    }
    this.startLap(startBeat, this.anchorTime, this.anchorScoreSeconds);
    this.scheduleWindow();
    this.schedulerTimer = window.setInterval(() => this.scheduleWindow(), 750);
  }

  /** Schedule the notes again during the count-in, for a newly loaded band or another clarinet sound. The downbeat stays. */
  updateCountInScore(events: NoteEvent[]): void {
    if (!this.countIn || !this.context) return;
    const { clicks } = this.countIn;
    for (const node of this.activeNodes) {
      if (clicks.has(node)) continue;
      node.stop();
      this.activeNodes.delete(node);
    }
    this.queuedEvents = [...events].sort((a, b) => a.startBeat - b.startBeat);
    this.startLap(this.anchorBeat, this.anchorTime, this.anchorScoreSeconds);
    this.scheduleWindow();
    if (this.schedulerTimer === null) this.schedulerTimer = window.setInterval(() => this.scheduleWindow(), 750);
  }

  /**
   * Merge newly loaded accompaniment events into the running playback without
   * interrupting active solo notes or shifting the timeline / loop.
   */
  addBackgroundEvents(events: NoteEvent[]): void {
    if (!this.playing || !this.context || (this.context.state as string) === "closed" || events.length === 0) {
      return;
    }
    const incoming = [...events].sort((a, b) => a.startBeat - b.startBeat);
    const now = this.context.currentTime;
    const savedLapTime = this.lapTime;
    const savedLapScoreSeconds = this.lapScoreSeconds;
    const savedPlaybackStartBeat = this.playbackStartBeat;
    const frontierThroughBeat = this.scheduledThroughBeat;

    const scheduleIncomingForLap = (
      lapStartBeat: number,
      lapTime: number,
      lapScoreSeconds: number,
      upperBeat: number,
    ): void => {
      this.lapTime = lapTime;
      this.lapScoreSeconds = lapScoreSeconds;
      const alreadyUnderway = now > lapTime;
      const minBeat = alreadyUnderway
        ? Math.max(
          lapStartBeat,
          beatAtScoreSeconds(lapScoreSeconds + (now - lapTime) * this.speed, this.tempoMap, this.bpm),
        )
        : lapStartBeat;
      if (!alreadyUnderway) {
        this.scheduleGraceNotesForLap(incoming, lapStartBeat, lapTime, lapScoreSeconds);
      }
      for (const event of incoming) {
        if (event.startBeat >= upperBeat) break;
        const eventEnd = event.startBeat + event.durationBeats;
        if (event.leadsTo !== undefined && (
          event.leadsTo <= lapStartBeat + .001 || event.leadsTo >= this.playbackStopBeat - .001
        )) continue;
        if (event.startBeat >= this.playbackStopBeat) continue;
        // On a lap already underway, only join on upcoming note onsets so held
        // chords do not cut in mid-note; future laps play from lapStartBeat.
        if (alreadyUnderway) {
          if (event.startBeat < minBeat) continue;
        } else if (eventEnd <= minBeat) {
          continue;
        }
        const clippedStart = Math.max(event.startBeat, minBeat, lapStartBeat);
        const clippedEnd = Math.min(eventEnd, this.playbackStopBeat);
        const when = Math.max(
          now + .012,
          lapTime + (scoreSecondsAtBeat(clippedStart, this.tempoMap, this.bpm) - lapScoreSeconds) / this.speed,
        );
        const duration = Math.max(.025, (
          scoreSecondsAtBeat(clippedEnd, this.tempoMap, this.bpm)
          - scoreSecondsAtBeat(clippedStart, this.tempoMap, this.bpm)
        ) / this.speed);
        this.scheduleNote(event, when, duration);
      }
    };

    try {
      if (!this.loop) {
        scheduleIncomingForLap(this.anchorBeat, this.anchorTime, this.anchorScoreSeconds, frontierThroughBeat);
      } else {
        const firstLapEnd = this.anchorTime + (this.loop.endSeconds - this.anchorScoreSeconds) / this.speed;
        const loopDuration = (this.loop.endSeconds - this.loop.startSeconds) / this.speed;
        let lapStartBeat: number;
        let lapTime: number;
        let lapScoreSeconds: number;
        if (now < firstLapEnd || loopDuration <= 0) {
          lapStartBeat = this.anchorBeat;
          lapTime = this.anchorTime;
          lapScoreSeconds = this.anchorScoreSeconds;
        } else {
          const skipped = Math.floor((now - firstLapEnd) / loopDuration);
          lapStartBeat = this.loop.startBeat;
          lapTime = firstLapEnd + skipped * loopDuration;
          lapScoreSeconds = this.loop.startSeconds;
        }
        while (lapTime <= savedLapTime + 1e-6) {
          const isFrontierLap = Math.abs(lapTime - savedLapTime) <= 1e-6;
          const upperBeat = isFrontierLap ? frontierThroughBeat : this.playbackStopBeat;
          scheduleIncomingForLap(lapStartBeat, lapTime, lapScoreSeconds, upperBeat);
          if (isFrontierLap || loopDuration <= 0) break;
          const lapEnd = lapTime + (this.loop.endSeconds - lapScoreSeconds) / this.speed;
          if (lapEnd <= lapTime) break;
          lapStartBeat = this.loop.startBeat;
          lapTime = lapEnd;
          lapScoreSeconds = this.loop.startSeconds;
        }
      }
    } finally {
      this.lapTime = savedLapTime;
      this.lapScoreSeconds = savedLapScoreSeconds;
      this.playbackStartBeat = savedPlaybackStartBeat;
    }

    this.queuedEvents = [...this.queuedEvents, ...incoming].sort((a, b) => a.startBeat - b.startBeat);
    this.nextEventIndex = this.queuedEvents.findIndex((event) => event.startBeat >= frontierThroughBeat);
    if (this.nextEventIndex < 0) this.nextEventIndex = this.queuedEvents.length;
    this.scheduleWindow();
    if ((this.loop || this.nextEventIndex < this.queuedEvents.length) && this.schedulerTimer === null) {
      this.schedulerTimer = window.setInterval(() => this.scheduleWindow(), 750);
    }
  }

  /** The grace notes that lead to the note on this beat. */
  private graceNotesOf(beat: number, events: NoteEvent[] = this.queuedEvents): NoteEvent[] {
    return events.filter((event) => event.leadsTo !== undefined && Math.abs(event.leadsTo - beat) < .001);
  }

  private scheduleGraceNotesForLap(events: NoteEvent[], beat: number, time: number, scoreSeconds: number): void {
    for (const event of this.graceNotesOf(beat, events)) {
      const startSeconds = scoreSecondsAtBeat(event.startBeat, this.tempoMap, this.bpm);
      const endSeconds = scoreSecondsAtBeat(event.startBeat + event.durationBeats, this.tempoMap, this.bpm);
      const when = time - (scoreSeconds - startSeconds) / this.speed;
      const end = when + (endSeconds - startSeconds) / this.speed;
      // Starting right before the end of a loop, part of it may be past already.
      const from = Math.max(when, (this.context?.currentTime ?? 0) + .012);
      if (end - from >= .025) this.scheduleNote(event, from, end - from);
    }
  }

  private startLap(beat: number, time: number, scoreSeconds: number): void {
    this.playbackStartBeat = beat;
    this.lapTime = time;
    this.lapScoreSeconds = scoreSeconds;
    this.scheduledThroughBeat = beat;
    this.nextEventIndex = this.queuedEvents.findIndex((event) => event.startBeat + event.durationBeats > beat);
    if (this.nextEventIndex < 0) this.nextEventIndex = this.queuedEvents.length;
    this.scheduleGraceNotesForLap(this.queuedEvents, beat, time, scoreSeconds);
  }

  countInRemaining(): number | null {
    if (!this.context || !this.countIn || this.context.currentTime >= this.anchorTime) return null;
    const { start, pulses, interval } = this.countIn;
    const elapsed = Math.max(0, this.context.currentTime - start);
    return Math.max(1, pulses - Math.floor(elapsed / interval));
  }

  currentBeat(): number {
    if (!this.context || (this.context.state as string) === "closed") return this.anchorBeat;
    const scoreSeconds = this.anchorScoreSeconds
      + Math.max(0, this.context.currentTime - this.anchorTime) * this.speed;
    const { loop } = this;
    if (!loop) return beatAtScoreSeconds(scoreSeconds, this.tempoMap, this.bpm);
    const inLoop = scoreSeconds < loop.endSeconds ? scoreSeconds
      : loop.startSeconds + (scoreSeconds - loop.endSeconds) % (loop.endSeconds - loop.startSeconds);
    const beat = beatAtScoreSeconds(inLoop, this.tempoMap, this.bpm);
    return beat < loop.endBeat ? beat : loop.startBeat; // rounding at the seam
  }

  stop(): void {
    this.playRequest++;
    this.stopSources();
  }

  private stopSources(): void {
    this.playing = false;
    if (this.schedulerTimer !== null) window.clearInterval(this.schedulerTimer);
    this.schedulerTimer = null;
    this.countIn = null;
    this.queuedEvents = [];
    this.nextEventIndex = 0;
    this.scheduledThroughBeat = 0;
    this.activeNodes.forEach((node) => {
      try { node.stop(); } catch { /* already stopped */ }
    });
    this.activeNodes.clear();
  }

  private trackNode(node: AudioScheduledSourceNode): void {
    this.activeNodes.add(node);
    node.addEventListener("ended", () => this.activeNodes.delete(node), { once: true });
  }

  private scheduleWindow(): void {
    if (!this.context) return;
    const throughTime = Math.max(this.context.currentTime, this.anchorTime) + Math.max(4, 8 * this.speed) / this.speed;
    this.scheduleLap(throughTime);
    // The next lap starts at the very moment this one ends, whether or not the screen is being drawn.
    while (this.loop) {
      const lapEnd = this.lapTime + (this.loop.endSeconds - this.lapScoreSeconds) / this.speed;
      if (lapEnd >= throughTime || lapEnd <= this.lapTime) break;
      this.startLap(this.loop.startBeat, lapEnd, this.loop.startSeconds);
      this.scheduleLap(throughTime);
    }
  }

  /** Schedule what this lap plays until `throughTime`. */
  private scheduleLap(throughTime: number): void {
    if (!this.context) return;
    const scoreSecondsAt = (time: number) => this.lapScoreSeconds + Math.max(0, time - this.lapTime) * this.speed;
    const nowBeat = Math.max(
      this.playbackStartBeat,
      beatAtScoreSeconds(scoreSecondsAt(this.context.currentTime), this.tempoMap, this.bpm),
    );
    const scheduleThrough = Math.min(
      this.playbackStopBeat,
      beatAtScoreSeconds(scoreSecondsAt(throughTime), this.tempoMap, this.bpm),
    );
    while (this.nextEventIndex < this.queuedEvents.length) {
      const event = this.queuedEvents[this.nextEventIndex];
      if (event.startBeat >= scheduleThrough) break;
      this.nextEventIndex += 1;
      const eventEnd = event.startBeat + event.durationBeats;
      // A grace note is played with its note: not here when that is the first one (startLap) or beyond the end.
      if (event.leadsTo !== undefined && (
        event.leadsTo <= this.playbackStartBeat + .001 || event.leadsTo >= this.playbackStopBeat - .001
      )) continue;
      if (eventEnd <= nowBeat || event.startBeat >= this.playbackStopBeat) continue;
      const clippedStart = Math.max(event.startBeat, nowBeat, this.playbackStartBeat);
      const clippedEnd = Math.min(eventEnd, this.playbackStopBeat);
      const when = Math.max(
        this.context.currentTime + .012,
        this.lapTime + (
          scoreSecondsAtBeat(clippedStart, this.tempoMap, this.bpm) - this.lapScoreSeconds
        ) / this.speed,
      );
      const duration = Math.max(.025, (
        scoreSecondsAtBeat(clippedEnd, this.tempoMap, this.bpm)
        - scoreSecondsAtBeat(clippedStart, this.tempoMap, this.bpm)
      ) / this.speed);
      this.scheduleNote(event, when, duration);
    }
    this.scheduledThroughBeat = Math.max(this.scheduledThroughBeat, scheduleThrough);
    if (!this.loop && this.nextEventIndex >= this.queuedEvents.length && this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private scheduleNote(event: NoteEvent, when: number, duration: number): void {
    if (!this.context) return;
    const sampleBank = this.playableBank(event);
    // The clarinet colour (presence, the fallback's tone and envelope) is for Clarinet 3's own part only.
    const clarinetSolo = event.track === "part" && isClarinet(sampleBank);
    const output = clarinetSolo ? this.clarinetPresence
      : event.track === "part" ? this.partGain
      : event.track === "background" ? this.backgroundGain : this.metronomeGain;
    if (!output) return;

    if (event.air) {
      this.scheduleAir(event, when, duration, output);
      return;
    }
    if (sampleBank && this.scheduleSampledInstrument(sampleBank, event, when, duration, output)) return;

    const frequency = 440 * 2 ** ((event.midi - 69) / 12);

    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    const filter = this.context.createBiquadFilter();
    oscillator.frequency.value = frequency;
    filter.type = "lowpass";
    const backgroundFilter = event.instrumentFamily === "brass" ? 3200
      : event.instrumentFamily === "strings" ? 2800
      : event.instrumentFamily === "woodwind" ? 3800
      : event.instrumentFamily === "keyboard" ? 4600
      : 2600;
    filter.frequency.value = clarinetSolo ? Math.min(6200, 2800 + frequency * 4) : backgroundFilter;
    filter.Q.value = clarinetSolo ? 1.4 : event.instrumentFamily === "brass" ? 1.1 : .7;

    if (clarinetSolo && this.periodicWave) {
      oscillator.setPeriodicWave(this.periodicWave);
    } else if (event.track === "metronome") {
      oscillator.type = "square";
    } else if (event.instrumentFamily === "strings") {
      oscillator.type = "sawtooth";
    } else if (event.instrumentFamily === "brass") {
      oscillator.type = "sawtooth";
    } else if (event.instrumentFamily === "percussion") {
      oscillator.type = "square";
    } else if (event.instrumentFamily === "woodwind" || event.instrumentFamily === "voice") {
      oscillator.type = "sine";
    } else {
      oscillator.type = "triangle";
    }

    const backgroundAttack = event.instrumentFamily === "strings" ? .055
      : event.instrumentFamily === "brass" ? .025
      : .018;
    const attack = event.legato ? .008 : clarinetSolo ? .032 : backgroundAttack;
    const normalRelease = clarinetSolo ? .12 : event.instrumentFamily === "strings" ? .28 : .2;
    const release = Math.min(event.legato ? .045 : normalRelease, duration * .35);
    const peakOf = (velocity: number) => velocity * (event.ensembleGain ?? 1);
    const full = when + Math.min(attack, duration * .25);
    const fades = Math.max(when + attack, when + duration - release);
    envelope.gain.setValueAtTime(.0001, when);
    if (event.swell) {
      this.followSwell(envelope.gain, event, full, fades, (velocity) => Math.max(.001, peakOf(velocity)));
    } else {
      const peak = peakOf(event.velocity);
      envelope.gain.exponentialRampToValueAtTime(Math.max(.001, peak), full);
      envelope.gain.setValueAtTime(Math.max(.001, peak * .82), fades);
    }
    envelope.gain.exponentialRampToValueAtTime(.0001, when + duration);

    oscillator.connect(filter);
    filter.connect(envelope);
    this.connectWithStereoPlacement(envelope, output, event);
    oscillator.start(when);
    oscillator.stop(when + duration + .02);
    this.trackNode(oscillator);
  }

  /** The loudness of a note that swells, from when it has its full tone until it fades. */
  private followSwell(
    gain: AudioParam,
    event: NoteEvent,
    from: number,
    to: number,
    peakOf: (velocity: number) => number,
  ): void {
    // Of the lap being scheduled: playing may start or go round in the middle of the note, and at any speed.
    const velocityWhen = (time: number) => velocityAt(event, beatAtScoreSeconds(
      this.lapScoreSeconds + (time - this.lapTime) * this.speed, this.tempoMap, this.bpm,
    ));
    gain.exponentialRampToValueAtTime(peakOf(velocityWhen(from)), from);
    // A line that is straight in beats has a corner in time wherever the tempo changes.
    const end = event.startBeat + event.durationBeats;
    const corners = [...event.swell ?? [], ...this.tempoMap.filter(({ beat }) => beat > event.startBeat && beat < end)]
      .map(({ beat }) => beat).sort((a, b) => a - b);
    for (const beat of corners) {
      const time = this.lapTime + (scoreSecondsAtBeat(beat, this.tempoMap, this.bpm) - this.lapScoreSeconds) / this.speed;
      if (time > from && time < to) gain.linearRampToValueAtTime(peakOf(velocityAt(event, beat)), time);
    }
    gain.linearRampToValueAtTime(peakOf(velocityWhen(to)), to);
  }

  private scheduleSampledInstrument(
    bankId: SampleBankId,
    event: NoteEvent,
    when: number,
    duration: number,
    output: AudioNode,
  ): boolean {
    const buffer = this.sampleBuffers.get(bankId);
    if (!this.context || !buffer) return false;
    const definition = sampleBanks[bankId];

    let sampleIndex = 0;
    let smallestDistance = Number.POSITIVE_INFINITY;
    definition.midiNotes.forEach((midi, index) => {
      const distance = Math.abs(event.midi - midi);
      if (distance < smallestDistance) {
        sampleIndex = index;
        smallestDistance = distance;
      }
    });

    const source = this.context.createBufferSource();
    const envelope = this.context.createGain();
    const warmth = this.context.createBiquadFilter();
    const sampleMidi = definition.midiNotes[sampleIndex];
    const playbackRate = 2 ** ((event.midi - sampleMidi) / 12);
    const sampleOffset = sampleIndex * definition.strideSeconds;
    const usableDuration = definition.soundSeconds / playbackRate;
    const sounds = definition.diesAway ? Math.min(duration, usableDuration) : duration;

    source.buffer = buffer;
    source.playbackRate.setValueAtTime(playbackRate, when);
    if (!definition.diesAway && duration > usableDuration - .08) {
      source.loop = true;
      if (definition.loop) {
        source.loopStart = sampleOffset + definition.loop.startSeconds[sampleIndex];
        source.loopEnd = sampleOffset + definition.loop.endSeconds[sampleIndex];
      } else {
        // Loop an integer number of fundamental cycles from the stable portion
        // of the sample. Matching phase greatly reduces clicks on long notes.
        const sampleFrequency = 440 * 2 ** ((sampleMidi - 69) / 12);
        const loopStartInSample = definition.soundSeconds >= 6 ? 3 : .38;
        const desiredLoopLength = definition.soundSeconds >= 6 ? 4.3 : .72;
        const loopCycles = Math.max(1, Math.floor(sampleFrequency * desiredLoopLength));
        source.loopStart = sampleOffset + loopStartInSample;
        source.loopEnd = Math.min(
          sampleOffset + definition.soundSeconds - .12,
          source.loopStart + loopCycles / sampleFrequency,
        );
      }
    }

    warmth.type = "lowpass";
    warmth.frequency.value = Math.min(definition.cutoff, definition.cutoff * .65 + event.midi * 28);
    warmth.Q.value = .3;

    // A string that was plucked cannot grow louder: its loudness is the one it starts with.
    this.shapeNote(envelope.gain, definition.diesAway ? { ...event, swell: undefined } : event, when, sounds, definition);

    source.connect(warmth);
    warmth.connect(envelope);
    this.connectWithStereoPlacement(envelope, output, event);
    source.start(when, sampleOffset);
    source.stop(when + sounds + .025);
    this.trackNode(source);
    return true;
  }

  /** How a sampled note comes in, how loud it is, and how it ends. */
  private shapeNote(gain: AudioParam, event: NoteEvent, when: number, duration: number, bank: Pick<SampleBank, "attack" | "release" | "gain">): void {
    const attack = event.legato ? .006 : bank.attack;
    const release = Math.min(event.legato ? .06 : bank.release, duration * .4);
    const peakOf = (velocity: number) => Math.max(.05, velocity * bank.gain * (event.ensembleGain ?? 1));
    const full = when + Math.min(attack, duration * .22);
    const fades = Math.max(when + attack, when + duration - release);
    gain.setValueAtTime(.0001, when);
    if (event.swell) {
      this.followSwell(gain, event, full, fades, peakOf);
    } else {
      const peak = peakOf(event.velocity);
      gain.exponentialRampToValueAtTime(peak, full);
      gain.setValueAtTime(peak * .94, fades);
    }
    gain.exponentialRampToValueAtTime(.0001, when + duration);
  }

  private scheduleAir(event: NoteEvent, when: number, duration: number, output: AudioNode): void {
    if (!this.context) return;
    if (!this.airNoise) {
      this.airNoise = this.context.createBuffer(1, air.sampleRate * air.seconds, air.sampleRate);
      fillWithNoise(this.airNoise.getChannelData(0));
    }
    const source = this.context.createBufferSource();
    const envelope = this.context.createGain();
    const band = this.context.createBiquadFilter();
    source.buffer = this.airNoise;
    source.loop = true;
    band.type = "bandpass";
    band.frequency.value = air.frequency;
    band.Q.value = air.q;
    this.shapeNote(envelope.gain, event, when, duration, { ...sampleBanks.clarinet, gain: air.gain });
    source.connect(band);
    band.connect(envelope);
    this.connectWithStereoPlacement(envelope, output, event);
    source.start(when);
    source.stop(when + duration + .025);
    this.trackNode(source);
  }

  private connectWithStereoPlacement(input: AudioNode, output: AudioNode, event: NoteEvent): void {
    if (!this.context || event.track !== "background" || !event.partId) {
      input.connect(output);
      return;
    }
    const panner = this.context.createStereoPanner();
    let hash = 0;
    for (const character of event.partId) hash = (hash * 31 + character.charCodeAt(0)) | 0;
    const familyCentre = event.instrumentFamily === "woodwind" ? -.18
      : event.instrumentFamily === "brass" ? .18
      : event.instrumentFamily === "keyboard" ? -.08
      : 0;
    const variation = ((Math.abs(hash) % 101) / 100 - .5) * .34;
    panner.pan.value = Math.max(-.62, Math.min(.62, familyCentre + variation));
    input.connect(panner);
    panner.connect(output);
  }
}

let sharedAudioEngine: PracticeAudioEngine | null = null;
let pagehideListenerRegistered = false;

function registerPagehideCleanup(): void {
  if (pagehideListenerRegistered) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  pagehideListenerRegistered = true;
  // Only stop. Closing the AudioContext while the page goes away crashes Safari's page
  // process on iOS 16.7, for example on a reload. The browser frees it with the page.
  window.addEventListener("pagehide", () => sharedAudioEngine?.stop());
}

export function getSharedAudioEngine(): PracticeAudioEngine {
  registerPagehideCleanup();
  if (!sharedAudioEngine) {
    sharedAudioEngine = new PracticeAudioEngine();
  }
  return sharedAudioEngine;
}

export function disposeSharedAudioEngine(): void {
  const engine = sharedAudioEngine;
  sharedAudioEngine = null;
  engine?.dispose();
}
