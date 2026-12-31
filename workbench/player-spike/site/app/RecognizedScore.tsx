"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GraphicalMeasure, OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { PlayheadLine } from "./PlayheadLine";
import { loopMeasureAttributes, measureLabel, type ScoreLoopMarks } from "./measureBoxes";
import type { PlayheadBeat } from "./playheadBeat";
import { measureOccurrenceSpan, scrollMeasureIntoView } from "./scoreZoom";
import type { MeasureOccurrence } from "./testSong";

type RecognizedScoreProps = {
  musicXml: string;
  timeline: MeasureOccurrence[];
  currentOccurrence: MeasureOccurrence;
  loopMarks?: ScoreLoopMarks | null;
  playhead: PlayheadBeat;
  onMeasureClick: (measureId: string) => void;
};

type RecognizedHotspot = {
  printedMeasureId: string;
  printedMeasureIds: string[];
  printedNumber: number;
  rect: { x: number; y: number; width: number; height: number };
};

function extractHotspots(osmd: OpenSheetMusicDisplay, stage: HTMLElement): RecognizedHotspot[] {
  const graphicSheet = osmd.GraphicSheet;
  const sourceMeasures = osmd.Sheet?.SourceMeasures ?? [];
  if (!graphicSheet || !sourceMeasures.length) return [];

  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width <= 0 || stageRect.height <= 0) return [];

  const grouped = new Map<GraphicalMeasure, {
    printedMeasureId: string;
    printedMeasureIds: string[];
    printedNumber: number;
  }>();

  for (let sourceIndex = 0; sourceIndex < sourceMeasures.length; sourceIndex += 1) {
    const graphicalMeasure = graphicSheet.findGraphicalMeasure(sourceIndex, 0);
    if (!graphicalMeasure) continue;
    const measureId = `measure-${sourceIndex}`;
    const existing = grouped.get(graphicalMeasure);
    if (existing) {
      existing.printedMeasureIds.push(measureId);
    } else {
      const printedNumber = Number.isFinite(graphicalMeasure.MeasureNumber) && graphicalMeasure.MeasureNumber > 0
        ? graphicalMeasure.MeasureNumber
        : sourceIndex + 1;
      grouped.set(graphicalMeasure, {
        printedMeasureId: measureId,
        printedMeasureIds: [measureId],
        printedNumber,
      });
    }
  }

  const hotspots: RecognizedHotspot[] = [];
  for (const [graphicalMeasure, info] of grouped.entries()) {
    const svgGroup = graphicalMeasure.getSVGGElement?.();
    if (!svgGroup) continue;
    const staveElement = svgGroup.querySelector(".vf-stave") ?? svgGroup;
    const box = staveElement.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;

    // Pad slightly above and below the 5 staff lines so iPad taps land easily
    // without overlapping neighbouring systems.
    const padY = Math.min(14, Math.max(6, box.height * 0.22));
    const top = Math.max(0, box.top - stageRect.top - padY);
    const bottom = Math.min(stageRect.height, box.bottom - stageRect.top + padY);
    const left = Math.max(0, box.left - stageRect.left);
    const right = Math.min(stageRect.width, box.right - stageRect.left);
    if (right <= left || bottom <= top) continue;

    hotspots.push({
      printedMeasureId: info.printedMeasureId,
      printedMeasureIds: info.printedMeasureIds,
      printedNumber: info.printedNumber,
      rect: {
        x: left / stageRect.width,
        y: top / stageRect.height,
        width: (right - left) / stageRect.width,
        height: (bottom - top) / stageRect.height,
      },
    });
  }

  return hotspots;
}

export function RecognizedScore({
  musicXml,
  timeline,
  currentOccurrence,
  loopMarks,
  playhead,
  onMeasureClick,
}: RecognizedScoreProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [hotspots, setHotspots] = useState<RecognizedHotspot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    let cancelled = false;
    let osmd: OpenSheetMusicDisplay | null = null;

    setLoading(true);
    setError("");
    setHotspots([]);

    (async () => {
      try {
        const mod = await import("opensheetmusicdisplay");
        const OSMD = mod.OpenSheetMusicDisplay
          ?? (mod as { default?: { OpenSheetMusicDisplay?: typeof OpenSheetMusicDisplay } }).default?.OpenSheetMusicDisplay;
        if (!OSMD) throw new Error("無法載入五線譜渲染器");
        if (cancelled) return;

        const instance = new OSMD(canvas, {
          autoResize: true,
          backend: "svg",
          disableCursor: true,
          drawCredits: false,
          drawTitle: false,
          drawSubtitle: false,
          drawComposer: false,
          drawLyricist: false,
          drawPartNames: false,
          drawPartAbbreviations: false,
          drawMeasureNumbers: true,
          drawMeasureNumbersOnlyAtSystemStart: false,
          measureNumberInterval: 1,
          useXMLMeasureNumbers: true,
        });
        osmd = instance;
        instance.setLogLevel("error");
        instance.OnRender = () => {
          if (cancelled) return;
          const next = extractHotspots(instance, stage);
          setHotspots(next);
          setLoading(false);
        };

        await instance.load(musicXml);
        if (cancelled) return;
        instance.render();
      } catch (reason) {
        if (cancelled) return;
        const message = reason instanceof Error ? reason.message : "無法繪製辨識樂譜";
        if (reason instanceof Error && reason.name === "AbortError") return;
        setError(message);
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      try {
        osmd?.destroy();
      } catch {
        // Ignore teardown errors if OSMD never finished initializing.
      }
      canvas.innerHTML = "";
    };
  }, [musicXml]);

  const activeHotspot = useMemo(() => (
    hotspots.find((item) => item.printedMeasureIds.includes(currentOccurrence.printedMeasureId))
  ), [hotspots, currentOccurrence.printedMeasureId]);

  const activeSpan = useMemo(() => {
    const currentIndex = Math.max(0, timeline.findIndex((item) => item.occurrenceId === currentOccurrence.occurrenceId));
    const orderedIds = activeHotspot?.printedMeasureIds ?? [currentOccurrence.printedMeasureId];
    return measureOccurrenceSpan(timeline, currentIndex, orderedIds);
  }, [activeHotspot, currentOccurrence, timeline]);
  const progressAt = (beat: number) => (beat - activeSpan.startBeat) / Math.max(0.001, activeSpan.endBeat - activeSpan.startBeat);

  const lastHotspotsRef = useRef<RecognizedHotspot[] | null>(null);
  useLayoutEffect(() => {
    if (!hotspots.length) return;
    const stage = stageRef.current;
    const active = stage?.querySelector(`[data-measure-ids~="${currentOccurrence.printedMeasureId}"]`);
    const hotspotsChanged = hotspots !== lastHotspotsRef.current;
    if (active) {
      scrollMeasureIntoView(active, undefined, hotspotsChanged ? "instant" : "smooth");
      lastHotspotsRef.current = hotspots;
    }
  }, [currentOccurrence.printedMeasureId, hotspots]);

  if (error) {
    return <div className="score-error">辨識樂譜繪製失敗：{error}</div>;
  }

  return (
    <div className="recognized-score-document">
      {loading && <div className="score-loading" role="status"><span />正在繪製辨識樂譜…</div>}
      <div className={`recognized-score-page${loading ? " is-loading" : ""}`} ref={stageRef}>
        <div className="recognized-score-canvas" ref={canvasRef} aria-label="辨識出來的五線譜" />
        <div className="measure-layer">
          {hotspots.map((measure) => {
            const active = measure === activeHotspot;
            return (
              <button
                type="button"
                className={`measure-hotspot${active ? " is-current" : ""}`}
                data-measure-id={measure.printedMeasureId}
                data-measure-ids={measure.printedMeasureIds.join(" ")}
                {...loopMeasureAttributes(loopMarks, measure.printedMeasureIds)}
                key={measure.printedMeasureId}
                style={{
                  left: `${measure.rect.x * 100}%`,
                  top: `${measure.rect.y * 100}%`,
                  width: `${measure.rect.width * 100}%`,
                  height: `${measure.rect.height * 100}%`,
                }}
                onClick={(event) => {
                  if (event?.detail > 0) event.currentTarget?.blur?.();
                  onMeasureClick(measure.printedMeasureId);
                }}
                aria-label={`跳到辨識樂譜${measureLabel(measure.printedNumber)}`}
              >
                {active && <PlayheadLine playhead={playhead} progressAt={progressAt} />}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
