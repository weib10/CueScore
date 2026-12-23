import { useEffect, useRef, useState } from "react";
import {
  boundMetronomeBpm,
  compoundEighths,
  maximumMetronomeBpm,
  metronomeAccent,
  metronomeBeatCount,
  metronomeMeters,
  minimumMetronomeBpm,
  type MetronomeSettings,
} from "./metronome";

const chineseCount: Record<number, string> = { 2: "兩", 3: "三", 4: "四", 6: "六", 9: "九", 12: "十二" };

export function IndependentMetronome({
  id, settings, beat, status, error, onChange, onClose, onToggle,
}: {
  id: string;
  settings: MetronomeSettings;
  beat: number;
  status: "stopped" | "starting" | "playing";
  error: string;
  onChange: (patch: Partial<MetronomeSettings>) => void;
  onClose: () => void;
  onToggle: () => void;
}) {
  const playRef = useRef<HTMLButtonElement>(null);
  const [tempoDraft, setTempoDraft] = useState<string | null>(null);
  useEffect(() => { playRef.current?.focus({ preventScroll: true }); }, []);

  const setBpm = (value: number) => onChange({ bpm: boundMetronomeBpm(value, settings.bpm) });
  const count = metronomeBeatCount(settings);
  const label = status === "starting" ? "取消開始" : status === "playing" ? "停止打拍" : "開始打拍";
  const eighths = compoundEighths(settings.meter);

  return (
    <section id={id} aria-labelledby={`${id}-title`} className="independent-metronome">
      <div className="metronome-deck">
        <header className="metronome-heading">
          <h2 id={`${id}-title`}>獨立節拍器</h2>
          <button type="button" aria-label="關閉獨立節拍器" onClick={onClose}>關閉</button>
        </header>
        <div className="metronome-readout">
          <button type="button" aria-label="節拍器速度減 1 BPM" onClick={() => setBpm(settings.bpm - 1)}>−</button>
          <label>
            <input
              id={`${id}-bpm`} name="independentMetronomeBpm"
              type="number" min={minimumMetronomeBpm} max={maximumMetronomeBpm}
              inputMode="numeric" value={tempoDraft ?? settings.bpm} aria-label="節拍器速度 BPM"
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setTempoDraft(event.currentTarget.value);
                if (event.currentTarget.validity.valid && Number.isFinite(event.currentTarget.valueAsNumber)) {
                  setBpm(event.currentTarget.valueAsNumber);
                }
              }}
              onBlur={(event) => { setBpm(event.currentTarget.valueAsNumber); setTempoDraft(null); }}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
            />
            <span>{eighths ? "BPM（大拍）" : "BPM"}</span>
          </label>
          <button type="button" aria-label="節拍器速度加 1 BPM" onClick={() => setBpm(settings.bpm + 1)}>+</button>
        </div>
        <input
          id={`${id}-bpm-slider`} name="independentMetronomeBpmSlider"
          type="range" min={minimumMetronomeBpm} max={maximumMetronomeBpm}
          value={settings.bpm} aria-label="快速調整節拍器速度"
          onChange={(event) => setBpm(event.currentTarget.valueAsNumber)}
        />
        <ol className="metronome-beats" aria-label="小節拍點">
          {Array.from({ length: count }, (_, index) => {
            const accent = metronomeAccent(settings, index);
            return (
              <li key={index} aria-current={index === beat ? "step" : undefined} data-accent={accent || undefined}>
                {index + 1}
              </li>
            );
          })}
        </ol>
        <button className="metronome-play" type="button" ref={playRef}
          data-playing={status === "playing" || undefined} onClick={onToggle}>{label}</button>
        {status === "starting" && <p role="status">正在準備打拍…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="metronome-settings">
        <fieldset>
          <legend>每小節拍數</legend>
          <div className="metronome-presets">
            {metronomeMeters.map((meter) => (
              <button key={meter} type="button" aria-pressed={settings.meter === meter}
                onClick={() => onChange({ meter })}>
                {compoundEighths(meter) ? meter : meter === "custom" ? "自訂" : `${meter} 拍`}
              </button>
            ))}
          </div>
          {eighths > 0 && (
            <label className="metronome-extra">{settings.meter} 打法
              <select id={`${id}-compound`} name="independentMetronomeCompound" value={String(settings.everyEighth)} onChange={(event) => onChange({ everyEighth: event.currentTarget.value === "true" })}>
                <option value="false">只打{chineseCount[eighths / 3]}大拍</option>
                <option value="true">打{chineseCount[eighths]}下（{Array(eighths / 3).fill("3").join("＋")}）</option>
              </select>
            </label>
          )}
          {settings.meter === "custom" && (
            <label className="metronome-extra">每小節幾拍
              <select id={`${id}-custom`} name="independentMetronomeCustomCount" value={settings.customCount} onChange={(event) => onChange({ customCount: Number(event.currentTarget.value) })}>
                {Array.from({ length: 12 }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
              </select>
            </label>
          )}
        </fieldset>
        <details>
          <summary>聲音設定</summary>
          <label className="metronome-volume">音量
            <input id={`${id}-volume`} name="independentMetronomeVolume" type="range" min="0" max="100" value={Math.round(settings.volume * 100)}
              onChange={(event) => onChange({ volume: event.currentTarget.valueAsNumber / 100 })} />
            <span>{Math.round(settings.volume * 100)}%</span>
          </label>
          <label className="metronome-accent">
            <input id={`${id}-accent`} name="independentMetronomeAccent" type="checkbox" checked={settings.accent} onChange={(event) => onChange({ accent: event.currentTarget.checked })} />
            {eighths > 0 && settings.everyEighth
              ? `第 ${Array.from({ length: eighths / 3 }, (_, beat) => beat * 3 + 1).join("、")} 下重音` : "首拍重音"}
          </label>
        </details>
      </div>
    </section>
  );
}
