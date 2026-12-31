import type { MeasureOccurrence, TempoPoint } from "./testSong";

export const metronomeMeters = ["2", "3", "4", "custom", "6/8", "9/8", "12/8"] as const;
export const minimumMetronomeBpm = 30;
export const maximumMetronomeBpm = 250;

export type MetronomePattern = {
  bpm: number;
  meter: typeof metronomeMeters[number];
  customCount: number;
  /** In 6/8, 9/8 and 12/8: click every eighth, not only the big beats. */
  everyEighth: boolean;
};

export type MetronomeSound = { volume: number; accent: boolean };
export type MetronomeSettings = MetronomePattern & MetronomeSound;

export function boundMetronomeBpm(bpm: number, fallback: number): number {
  return Math.min(maximumMetronomeBpm, Math.max(minimumMetronomeBpm, Math.round(Number.isFinite(bpm) ? bpm : fallback)));
}

/** Quarter notes from one beat of the time signature to the next: 6/8, 9/8 and 12/8 are counted in dotted quarters. */
export function beatInQuarters({ beats, beatType }: { beats: number; beatType: number }): number {
  return (beatType >= 8 && beats > 3 && beats % 3 === 0 ? 3 : 1) * 4 / beatType;
}

/** The number of eighths in a meter that is counted in dotted quarters; 0 for the others. */
export function compoundEighths(meter: MetronomePattern["meter"]): number {
  return meter === "6/8" || meter === "9/8" || meter === "12/8" ? Number.parseInt(meter, 10) : 0;
}

function scoreQuarterBpm(beat: number, tempoMap: TempoPoint[] | undefined, scoreBpm: number): number {
  let quarterBpm = scoreBpm;
  let lastTempoBeat = -Infinity;
  for (const point of tempoMap ?? []) {
    if (!point.passing && point.beat <= beat && point.beat >= lastTempoBeat && Number.isFinite(point.bpm) && point.bpm > 0) {
      quarterBpm = point.bpm;
      lastTempoBeat = point.beat;
    }
  }

  return quarterBpm;
}

export function scoreCountIn(
  beat: number,
  signature: MeasureOccurrence["timeSignature"],
  tempoMap: TempoPoint[] | undefined,
  scoreBpm: number,
  speed: number,
): { pulses: number; interval: number } {
  const meter = signature && Number.isInteger(signature.beats) && signature.beats > 0 && signature.beats <= 32
    && Number.isInteger(signature.beatType) && signature.beatType > 0
    ? signature : { beats: 4, beatType: 4 };
  const pulse = beatInQuarters(meter);
  const quarterBpm = scoreQuarterBpm(beat, tempoMap, scoreBpm);
  const pulses = Math.round((meter.beats * 4 / meter.beatType) / pulse);
  return { pulses, interval: pulse * 60 / (quarterBpm * speed) };
}

export function scoreMetronomePattern(
  beat: number,
  signature: MeasureOccurrence["timeSignature"],
  tempoMap: TempoPoint[] | undefined,
  scoreBpm: number,
  speed: number,
): MetronomePattern {
  const quarterBpm = scoreQuarterBpm(beat, tempoMap, scoreBpm);
  const valid = signature && Number.isInteger(signature.beats) && signature.beats >= 1 && signature.beats <= 12
    && Number.isInteger(signature.beatType) && signature.beatType > 0;
  const beats = valid ? signature.beats : 4;
  const compound = valid && signature.beatType === 8 && (beats === 6 || beats === 9 || beats === 12)
    ? `${beats}/8` as const : null;
  const pulseInQuarters = compound ? 1.5 : valid ? 4 / signature.beatType : 1;
  const bpm = quarterBpm > 0 && speed > 0 ? quarterBpm * speed / pulseInQuarters : NaN;
  return {
    bpm: boundMetronomeBpm(bpm, 84),
    meter: compound ?? (beats === 2 ? "2" : beats === 3 ? "3" : beats === 4 ? "4" : "custom"),
    customCount: beats === 2 || beats === 3 || beats === 4 || compound ? 5 : beats,
    everyEighth: false,
  };
}

export function metronomeBeatCount({ meter, everyEighth, customCount }: MetronomePattern): number {
  const eighths = compoundEighths(meter);
  if (eighths) return everyEighth ? eighths : eighths / 3;
  return meter === "custom" ? customCount : Number(meter);
}

export function metronomeAccent(settings: MetronomeSettings, beat: number): 0 | 1 | 2 {
  if (!settings.accent) return 0;
  if (beat === 0) return 2;
  return compoundEighths(settings.meter) && settings.everyEighth && beat % 3 === 0 ? 1 : 0;
}

function interval(settings: MetronomePattern): number {
  return 60 / settings.bpm / (compoundEighths(settings.meter) && settings.everyEighth ? 3 : 1);
}

export function scheduleMetronomeClick(
  context: AudioContext, output: AudioNode, time: number, accent: 0 | 1 | 2, volume = 1,
): OscillatorNode {
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  oscillator.frequency.value = [960, 1170, 1430][accent];
  envelope.gain.setValueAtTime(.001, time);
  envelope.gain.exponentialRampToValueAtTime([.16, .21, .27][accent] * volume, time + .003);
  envelope.gain.exponentialRampToValueAtTime(.001, time + .046);
  oscillator.connect(envelope);
  envelope.connect(output);
  oscillator.addEventListener("ended", () => {
    oscillator.disconnect();
    envelope.disconnect();
  }, { once: true });
  oscillator.start(time);
  oscillator.stop(time + .05);
  return oscillator;
}

export class IndependentMetronomeAudio {
  private context: AudioContext | null = null;
  private output: GainNode | null = null;
  private settings: MetronomeSettings | null = null;
  private timer: number | null = null;
  private nextBeat = 0;
  private nextTime = 0;
  private lastTime: number | null = null;
  private readonly oscillators = new Set<OscillatorNode>();
  private readonly highlights = new Set<number>();

  constructor(private readonly onBeat: (beat: number) => void) {}

  async prepare(): Promise<void> {
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: "interactive" });
      this.output = this.context.createGain();
      this.output.connect(this.context.destination);
    }
    if (this.context.state !== "running") await this.context.resume();
  }

  start(settings: MetronomeSettings): void {
    this.stop();
    if (!this.context || !this.output) return;
    this.settings = settings;
    this.output.gain.setValueAtTime(settings.volume, this.context.currentTime);
    this.resetBar();
    this.schedule();
    this.timer = window.setInterval(this.schedule, 25);
  }

  configure(settings: MetronomeSettings): void {
    const previous = this.settings;
    this.settings = settings;
    const context = this.context;
    if (!context || this.timer === null || !previous) return;
    this.output?.gain.setTargetAtTime(settings.volume, context.currentTime, .018);
    if (settings.meter !== previous.meter || metronomeBeatCount(settings) !== metronomeBeatCount(previous)) {
      this.clearQueued();
      this.resetBar();
      this.onBeat(-1);
    } else if (settings.bpm !== previous.bpm && this.lastTime !== null) {
      this.nextTime = Math.max(context.currentTime + .012, this.lastTime + interval(settings));
    }
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.clearQueued();
  }

  dispose(): void {
    this.stop();
    void this.context?.close().catch(() => {});
    this.context = null;
    this.output = null;
  }

  private clearQueued(): void {
    this.highlights.forEach((id) => window.clearTimeout(id));
    this.highlights.clear();
    this.oscillators.forEach((oscillator) => oscillator.stop());
    this.oscillators.clear();
  }

  private resetBar(): void {
    this.nextBeat = 0;
    this.lastTime = null;
    this.nextTime = (this.context?.currentTime ?? 0) + .035;
  }

  private schedule = (): void => {
    const { context, output, settings } = this;
    if (!context || !output || !settings) return;
    const now = context.currentTime;
    if (this.nextTime < now) this.nextTime = now + .015;
    while (this.nextTime < now + .075) {
      const beat = this.nextBeat;
      const time = this.nextTime;
      const accent = metronomeAccent(settings, beat);
      const oscillator = scheduleMetronomeClick(context, output, time, accent);
      this.oscillators.add(oscillator);
      oscillator.onended = () => this.oscillators.delete(oscillator);

      const id = window.setTimeout(() => {
        this.highlights.delete(id);
        this.onBeat(beat);
      }, Math.max(0, (time - context.currentTime + (context.outputLatency || 0)) * 1000));
      this.highlights.add(id);
      this.lastTime = time;
      this.nextTime += interval(settings);
      this.nextBeat = (beat + 1) % metronomeBeatCount(settings);
    }
  };
}
