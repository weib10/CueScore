import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findElement, jsxRuntime } from "./hookRuntime.mjs";
import { compileScoreZoom } from "./playerParts.mjs";

const recognizedSourceUrl = new URL("../app/RecognizedScore.tsx", import.meta.url);

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

async function mountRecognizedScore() {
  let latestOsmd = null;
  const recordOsmd = (instance) => { latestOsmd = instance; };
  const scrollCalls = [];
  const fakeViewport = {
    scrollTop: 0,
    scrollLeft: 0,
    clientTop: 0,
    clientLeft: 0,
    clientHeight: 500,
    clientWidth: 400,
    scrollHeight: 9600,
    scrollWidth: 400,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 500 }),
    scrollTo: (opts) => scrollCalls.push({ ...opts }),
    closest: () => null,
  };
  const fakeStage = {
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 9600 }),
    querySelector: (selector) => {
      const match = /data-measure-ids~="([^"]+)"/.exec(selector);
      if (!match) return null;
      return {
        measureId: match[1],
        closest: (sel) => (sel === ".score-viewport" ? fakeViewport : null),
        getBoundingClientRect: () => ({ top: 6800, left: 10, width: 100, height: 80 }),
      };
    },
  };
  const fakeCanvas = { innerHTML: "" };

  class FakeOSMD {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.options = options;
      this.OnRender = null;
      this.Sheet = {
        SourceMeasures: [{}, {}],
      };
      this.GraphicSheet = {
        findGraphicalMeasure: (idx) => ({
          MeasureNumber: idx + 1,
          getSVGGElement: () => ({
            querySelector: () => ({
              getBoundingClientRect: () => ({
                top: idx === 0 ? 100 : 6800,
                bottom: idx === 0 ? 180 : 6880,
                left: 10,
                right: 110,
                width: 100,
                height: 80,
              }),
            }),
          }),
        }),
      };
      recordOsmd(this);
    }
    setLogLevel() {}
    async load() {}
    render() {
      this.OnRender?.();
    }
    destroy() {}
  }

  const context = vm.createContext({ console });
  const { hooks, render } = createHookRuntime();
  const fakeReact = {
    ...hooks,
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const osmdModule = syntheticModule(context, { OpenSheetMusicDisplay: FakeOSMD });
  await osmdModule.link(() => { throw new Error("unexpected"); });
  await osmdModule.evaluate();

  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["./PlayheadLine", syntheticModule(context, { PlayheadLine: () => null })],
    ["./measureBoxes", syntheticModule(context, { measureBoxes: () => [], printedNumbers: () => ({}), measureLabel: (n) => (n === 0 ? "弱起小節" : `第 ${n} 小節`), rangeLabel: (a, b) => (a === b ? String(a) : `${a}–${b}`) })],
    ["./scoreZoom", await compileScoreZoom(context)],
    ["opensheetmusicdisplay", osmdModule],
  ]);

  const source = await readFile(recognizedSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "RecognizedScore.tsx",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, {
    context,
    identifier: recognizedSourceUrl.href,
    importModuleDynamically: (specifier) => {
      const dep = modules.get(specifier);
      if (!dep) throw new Error(`Unexpected dynamic import: ${specifier}`);
      return dep;
    },
  });
  await mod.link((specifier) => {
    const dep = modules.get(specifier);
    if (!dep) throw new Error(`Unexpected import: ${specifier}`);
    return dep;
  });
  await mod.evaluate();

  let boundRefs = false;
  const rerender = (props) => {
    const tree = render(mod.namespace.RecognizedScore, props);
    if (!boundRefs) {
      boundRefs = true;
      const stageNode = findElement(tree, (node) => node?.props?.className?.includes("recognized-score-page"));
      const canvasNode = findElement(tree, (node) => node?.props?.className === "recognized-score-canvas");
      stageNode.props.ref.current = fakeStage;
      canvasNode.props.ref.current = fakeCanvas;
    }
    return tree;
  };

  return { rerender, scrollCalls, getOsmd: () => latestOsmd };
}

test("RecognizedScore scrolls instant on initial render and autoResize, smooth on measure step", async () => {
  const { rerender, scrollCalls, getOsmd } = await mountRecognizedScore();
  const base = {
    musicXml: "<score-partwise/>",
    timeline: [
      { occurrenceId: "o1", printedMeasureId: "measure-0", startBeat: 0, endBeat: 4 },
      { occurrenceId: "o2", printedMeasureId: "measure-1", startBeat: 4, endBeat: 8 },
    ],
    currentOccurrence: { occurrenceId: "o2", printedMeasureId: "measure-1", startBeat: 4, endBeat: 8 },
    playhead: { active: false, beat: 0 },
    onMeasureClick: () => {},
  };

  // First render binds refs; second triggers OSMD effect with refs populated.
  rerender(base);
  const loadedBase = { ...base, musicXml: "<score-partwise version='4.0'/>" };
  rerender(loadedBase);
  await new Promise((resolve) => setTimeout(resolve, 20));
  rerender(loadedBase);

  assert.ok(getOsmd(), "OSMD instance was created");
  assert.equal(scrollCalls.length, 1, "initial hotspots scroll runs once");
  assert.equal(scrollCalls[0].behavior, "instant", "initial render scrolls instantly");

  // Stepping to another measure with unchanged hotspots uses smooth scrolling.
  scrollCalls.length = 0;
  rerender({
    ...loadedBase,
    currentOccurrence: { occurrenceId: "o1", printedMeasureId: "measure-0", startBeat: 0, endBeat: 4 },
  });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "smooth", "manual/playback measure step scrolls smoothly");

  // Simulating autoResize re-render produces a new hotspots array of the same length -> instant scroll.
  scrollCalls.length = 0;
  getOsmd().OnRender();
  rerender({
    ...loadedBase,
    currentOccurrence: { occurrenceId: "o1", printedMeasureId: "measure-0", startBeat: 0, endBeat: 4 },
  });
  assert.equal(scrollCalls.length, 1, "autoResize re-render with same hotspot count still re-centres");
  assert.equal(scrollCalls[0].behavior, "instant", "autoResize re-centres instantly");
});
