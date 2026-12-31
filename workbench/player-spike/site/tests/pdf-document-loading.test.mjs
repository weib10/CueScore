import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findElement, jsxRuntime } from "./hookRuntime.mjs";
import { compilePageTurn, compileScoreZoom } from "./playerParts.mjs";

const pdfScoreSourceUrl = new URL("../app/PdfScore.tsx", import.meta.url);

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

const hasClass = (node, name) => typeof node?.props?.className === "string"
  && node.props.className.split(/\s+/).includes(name);

test("PdfDocumentScore passes pdfjs asset URLs and PdfPage handles loading, error retry, and unzoomed dedupe", async () => {
  const docCalls = [];
  const renderCalls = [];
  let failNextRender = true;
  let observerCallback = null;
  const fakeWindow = {
    devicePixelRatio: 1,
    document: { querySelector: () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  class FakeResizeObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() {}
  }
  const fakePdfDoc = {
    numPages: 2,
    getPage: async () => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
      render: () => {
        renderCalls.push(1);
        return {
          cancel: () => {},
          promise: failNextRender
            ? Promise.reject(new Error("decode failed"))
            : Promise.resolve(),
        };
      },
    }),
  };
  const context = vm.createContext({ console, window: fakeWindow, ResizeObserver: FakeResizeObserver });
  const docRuntime = createHookRuntime();
  const pageRuntime = createHookRuntime();
  let activeRuntime = docRuntime;
  const deferredEffects = [];
  let deferEffects = false;
  const fakeReact = {
    useCallback: (...args) => activeRuntime.hooks.useCallback(...args),
    useEffect: (cb, deps) => activeRuntime.hooks.useEffect(() => {
      if (deferEffects) {
        deferredEffects.push(cb);
        return undefined;
      }
      return cb();
    }, deps),
    useMemo: (...args) => activeRuntime.hooks.useMemo(...args),
    useLayoutEffect: (...args) => activeRuntime.hooks.useEffect(...args),
    useRef: (...args) => activeRuntime.hooks.useRef(...args),
    useState: (...args) => activeRuntime.hooks.useState(...args),
    useSyncExternalStore: (...args) => activeRuntime.hooks.useSyncExternalStore(...args),
    useId: () => "pdf-doc-test",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["react-dom", syntheticModule(context, { createPortal: (bar) => bar })],
    ["./pageTurn", await compilePageTurn(context)],
    ["./pageInk", syntheticModule(context, { whiteOnPage: (_i, p) => [p], edgeOnPage: () => null })],
    ["./measureBoxes", syntheticModule(context, { measureBoxes: () => [], printedNumbers: () => ({}), measureLabel: (n) => (n === 0 ? "弱起小節" : `第 ${n} 小節`), rangeLabel: (a, b) => (a === b ? String(a) : `${a}–${b}`) })],
    ["./scoreZoom", await compileScoreZoom(context)],
    ["pdfjs-dist", syntheticModule(context, {
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: (options) => {
        docCalls.push(options);
        return { promise: Promise.resolve(fakePdfDoc), destroy: async () => {} };
      },
    })],
  ]);
  const source = await readFile(pdfScoreSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "PdfScore.tsx",
  }).outputText;
  const pdfMod = new vm.SourceTextModule(javascript, {
    context,
    identifier: pdfScoreSourceUrl.href,
    importModuleDynamically: async (specifier) => {
      const mod = modules.get(specifier);
      if (!mod) throw new Error(`Unexpected dynamic import: ${specifier}`);
      if (mod.status === "unlinked") {
        await mod.link(() => { throw new Error("Unexpected nested import"); });
      }
      if (mod.status === "linked") await mod.evaluate();
      return mod;
    },
  });
  await pdfMod.link((specifier) => {
    const dep = modules.get(specifier);
    if (!dep) throw new Error(`Unexpected import: ${specifier}`);
    return dep;
  });
  await pdfMod.evaluate();

  const props = {
    pdfUrl: "/library/synth/total-score.pdf",
    measures: [],
    currentMeasureId: "",
    displayMode: "page",
    pageNumber: 1,
    onMeasureClick: () => {},
  };
  activeRuntime = docRuntime;
  const initialTree = docRuntime.render((p) => {
    const el = pdfMod.namespace.PdfScore(p);
    return typeof el?.type === "function" ? el.type(el.props) : el;
  }, props);
  assert.ok(findElement(initialTree, (n) => hasClass(n, "score-loading")));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(docCalls)), [{
    url: "/library/synth/total-score.pdf",
    wasmUrl: "/pdfjs/wasm/",
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
  }]);

  const loadedTree = docRuntime.render((p) => {
    const el = pdfMod.namespace.PdfScore(p);
    return typeof el?.type === "function" ? el.type(el.props) : el;
  }, props);
  const pageNode = findElement(loadedTree, (n) => typeof n?.type === "function" && n.type.name === "PdfPage");
  assert.ok(pageNode, "renders PdfPage after document loads");

  activeRuntime = pageRuntime;
  const shellEl = { clientWidth: 600, parentElement: { clientWidth: 600 }, style: { setProperty: () => {} } };
  const canvasEl = { width: 0, height: 0 };
  const bindRefs = (tree) => {
    const shellDiv = findElement(tree, (n) => n.type === "div" && typeof n.props?.className === "string" && n.props.className.startsWith("pdf-page"));
    const canvas = findElement(tree, (n) => n.type === "canvas");
    if (shellDiv?.props?.ref) shellDiv.props.ref.current = shellEl;
    if (canvas?.props?.ref) canvas.props.ref.current = canvasEl;
    return tree;
  };
  // Flush PdfPage's mount effect after refs are attached (matching React's commit phase).
  deferEffects = true;
  const loadingPage = bindRefs(pageRuntime.render(pageNode.type, pageNode.props));
  deferEffects = false;
  for (const cb of deferredEffects.splice(0)) cb();
  assert.ok(findElement(loadingPage, (n) => hasClass(n, "score-loading")), "shows per-page loading while rendering");
  await new Promise((r) => setTimeout(r, 20));
  const errPage = bindRefs(pageRuntime.render(pageNode.type, pageNode.props));
  const errBox = findElement(errPage, (n) => hasClass(n, "score-error"));
  assert.ok(errBox, "shows .score-error on render failure");
  const retryBtn = findElement(errBox, (n) => n.type === "button" && n.props.children === "重新載入樂譜");
  assert.ok(retryBtn, "shows retry button");

  // Retry and succeed.
  failNextRender = false;
  retryBtn.props.onClick();
  const retryingPage = bindRefs(pageRuntime.render(pageNode.type, pageNode.props));
  assert.ok(findElement(retryingPage, (n) => hasClass(n, "score-loading")), "re-enters loading state on retry");
  await new Promise((r) => setTimeout(r, 20));
  const readyPage = bindRefs(pageRuntime.render(pageNode.type, pageNode.props));
  assert.equal(findElement(readyPage, (n) => hasClass(n, "score-loading")), null);
  assert.equal(findElement(readyPage, (n) => hasClass(n, "score-error")), null);

  // Triggering ResizeObserver at the same unzoomed width/dpr must not start a duplicate render.
  const callsBeforeResize = renderCalls.length;
  assert.equal(typeof observerCallback, "function");
  observerCallback();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(renderCalls.length, callsBeforeResize, "unzoomed same-size ResizeObserver must be deduped");
});

test("PdfDocumentScore shows Traditional Chinese error and retry button when getDocument fails", async () => {
  let attempts = 0;
  const fakePdfDoc = { numPages: 1, getPage: async () => ({ getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }), render: () => ({ cancel: () => {}, promise: Promise.resolve() }) }) };
  const fakeWindow = {
    devicePixelRatio: 1,
    document: { querySelector: () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  const context = vm.createContext({ console, window: fakeWindow, ResizeObserver: class { observe() {} disconnect() {} } });
  const runtime = createHookRuntime();
  const fakeReact = {
    useCallback: (...args) => runtime.hooks.useCallback(...args),
    useEffect: (...args) => runtime.hooks.useEffect(...args),
    useMemo: (...args) => runtime.hooks.useMemo(...args),
    useLayoutEffect: (...args) => runtime.hooks.useEffect(...args),
    useRef: (...args) => runtime.hooks.useRef(...args),
    useState: (...args) => runtime.hooks.useState(...args),
    useSyncExternalStore: (...args) => runtime.hooks.useSyncExternalStore(...args),
    useId: () => "pdf-err-test",
    Fragment: Symbol("Fragment"),
    createElement: (type, elementProps, ...children) => {
      const { key, ...rest } = elementProps ?? {};
      const nextProps = children.length === 0 ? rest : { ...rest, children: children.length === 1 ? children[0] : children };
      return { type, key, props: nextProps };
    },
  };
  const modules = new Map([
    ["react", syntheticModule(context, fakeReact)],
    ["react/jsx-runtime", syntheticModule(context, jsxRuntime())],
    ["react-dom", syntheticModule(context, { createPortal: (bar) => bar })],
    ["./pageTurn", await compilePageTurn(context)],
    ["./pageInk", syntheticModule(context, { whiteOnPage: (_i, p) => [p], edgeOnPage: () => null })],
    ["./measureBoxes", syntheticModule(context, { measureBoxes: () => [], printedNumbers: () => ({}), measureLabel: (n) => `第 ${n} 小節`, rangeLabel: (a) => String(a) })],
    ["./scoreZoom", await compileScoreZoom(context)],
    ["pdfjs-dist", syntheticModule(context, {
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: () => {
        attempts += 1;
        if (attempts === 1) {
          return { promise: Promise.reject(new TypeError("Failed to fetch")), destroy: async () => {} };
        }
        return { promise: Promise.resolve(fakePdfDoc), destroy: async () => {} };
      },
    })],
  ]);
  const source = await readFile(pdfScoreSourceUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "PdfScore.tsx",
  }).outputText;
  const pdfMod = new vm.SourceTextModule(javascript, {
    context,
    identifier: pdfScoreSourceUrl.href,
    importModuleDynamically: async (specifier) => {
      const mod = modules.get(specifier);
      if (mod.status === "unlinked") await mod.link(() => { throw new Error("Unexpected nested import"); });
      if (mod.status === "linked") await mod.evaluate();
      return mod;
    },
  });
  await pdfMod.link((specifier) => modules.get(specifier));
  await pdfMod.evaluate();

  const props = {
    pdfUrl: "/library/synth/total-score.pdf",
    measures: [],
    currentMeasureId: "",
    displayMode: "page",
    pageNumber: 1,
    onMeasureClick: () => {},
  };
  const renderDoc = () => runtime.render((p) => {
    const el = pdfMod.namespace.PdfScore(p);
    return typeof el?.type === "function" ? el.type(el.props) : el;
  }, props);

  renderDoc();
  await new Promise((r) => setTimeout(r, 20));
  const errTree = renderDoc();
  const errBox = findElement(errTree, (n) => hasClass(n, "score-error"));
  assert.ok(errBox, "renders .score-error when getDocument fails");
  const errText = JSON.stringify(errBox);
  assert.match(errText, /總譜 PDF 載入失敗，請確認網路連線後重試。/, "shows Traditional Chinese network error");
  assert.doesNotMatch(errText, /Failed to fetch/, "must not leak raw English fetch error");

  const retryBtn = findElement(errBox, (n) => n.type === "button" && n.props.children === "重新載入樂譜");
  assert.ok(retryBtn, "shows retry button");
  retryBtn.props.onClick();
  renderDoc();
  await new Promise((r) => setTimeout(r, 20));
  const recoveredTree = renderDoc();
  assert.equal(attempts, 2, "clicking retry re-invokes getDocument()");
  assert.equal(findElement(recoveredTree, (n) => hasClass(n, "score-error")), null);
  assert.ok(findElement(recoveredTree, (n) => typeof n?.type === "function" && n.type.name === "PdfPage"));
});
