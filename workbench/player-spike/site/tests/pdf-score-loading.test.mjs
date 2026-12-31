import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { createHookRuntime, findByText, findElement, findElements, jsxRuntime } from "./hookRuntime.mjs";
import { compileMeasureBoxes, compilePageTurn, compileScoreZoom } from "./playerParts.mjs";

const pdfScoreSourceUrl = new URL("../app/PdfScore.tsx", import.meta.url);

function syntheticModule(context, exports) {
  return new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
}

async function mountPdfScore({ querySelector, whiteOnPage = (_image, part) => [part], edgeOnPage = () => null } = {}) {
  const querySelectors = [];
  const fakeWindow = {
    document: {
      querySelector: (selector) => {
        querySelectors.push(selector);
        return querySelector ? querySelector(selector) : null;
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  const context = vm.createContext({ console, window: fakeWindow });
  const { hooks, render } = createHookRuntime();
  const fakeReact = {
    ...hooks,
    useId: () => "pdf-score-test",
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
    ["./pageInk", syntheticModule(context, { whiteOnPage, edgeOnPage })],
    ["./scoreZoom", await compileScoreZoom(context)],
    ["./measureBoxes", await compileMeasureBoxes(context)],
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
  });
  await pdfMod.link((specifier) => {
    const dep = modules.get(specifier);
    if (!dep) throw new Error(`Unexpected import: ${specifier}`);
    return dep;
  });
  await pdfMod.evaluate();

  const expand = (node) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") return expand(node.type(node.props));
    if (node.props?.children !== undefined) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  };
  const rerender = (props) => expand(render((componentProps) => {
    const el = pdfMod.namespace.PdfScore(componentProps);
    return typeof el?.type === "function" ? el.type(el.props) : el;
  }, props));

  return { querySelectors, rerender };
}

const hasClass = (node, name) => typeof node?.props?.className === "string"
  && node.props.className.split(/\s+/).includes(name);

const pageSlots = (tree) => findElements(tree, (node) => hasClass(node, "pdf-page-slot"));
const visiblePageSlots = (tree) => pageSlots(tree).filter((slot) => !slot.props.hidden && !hasClass(slot, "is-hidden-page"));
const hiddenPageSlots = (tree) => pageSlots(tree).filter((slot) => slot.props.hidden === true || hasClass(slot, "is-hidden-page"));

const threePageProps = (overrides = {}) => ({
  pdfUrl: "/library/synth-3p/part.pdf",
  pageUrls: [
    "/library/synth-3p/pages/page-1.png",
    "/library/synth-3p/pages/page-2.png",
    "/library/synth-3p/pages/page-3.png",
  ],
  measures: [
    { printedMeasureId: "m1", printedNumber: 1, pageIndex: 0, rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 } },
    { printedMeasureId: "m2", printedNumber: 2, pageIndex: 0, rect: { x: 0.5, y: 0.1, width: 0.3, height: 0.1 } },
    { printedMeasureId: "m3", printedNumber: 3, pageIndex: 1, rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 } },
    { printedMeasureId: "m4", printedNumber: 4, pageIndex: 2, rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 } },
  ],
  currentMeasureId: "m1",
  displayMode: "page",
  onMeasureClick: () => {},
  ...overrides,
});

test("1. Safari MemoryCache hit (img.complete=true, naturalWidth>0) clears loading without onLoad", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  const initialTree = rerender(props);
  assert.ok(findElement(initialTree, (node) => hasClass(node, "score-loading")), "initially shows loading indicator");
  assert.equal(findElement(initialTree, (node) => hasClass(node, "score-preloader")), null, "must not render hidden score-preloader");

  const img = findElement(initialTree, (node) => node.type === "img" && node.props.src === props.pageUrls[0]);
  assert.ok(img, "mounts the real page 1 <img> directly");
  assert.equal(typeof img.props.ref, "function", "binds ref callback on <img>");

  // Simulate Safari synchronous cache completion WITHOUT ever calling onLoad().
  img.props.ref({ complete: true, naturalWidth: 1800, naturalHeight: 2400 });

  const resolvedTree = rerender(props);
  assert.equal(findElement(resolvedTree, (node) => hasClass(node, "score-loading")), null, "loading clears immediately without onLoad");
  assert.equal(findElement(resolvedTree, (node) => hasClass(node, "score-error")), null);
  const pageEl = findElement(resolvedTree, (node) => hasClass(node, "image-score-page"));
  assert.ok(pageEl && !hasClass(pageEl, "is-loading"), "real score page is visible");
  assert.equal(pageEl.props["data-page"], 1);
  assert.ok(findElement(pageEl, (node) => hasClass(node, "measure-hotspot")), "measure hotspots appear once loaded");
});

test("1b. the playhead line goes into the box of the current measure and nowhere else", async () => {
  const { rerender } = await mountPdfScore();
  const line = { type: "span", props: { className: "playhead-line" } };
  const props = threePageProps({ currentMeasureId: "m2", playheadLine: line });
  findElement(rerender(props), (node) => node.type === "img").props.ref({ complete: true, naturalWidth: 1800, naturalHeight: 2400 });
  const tree = rerender(props);
  assert.equal(findElements(tree, (node) => hasClass(node, "playhead-line")).length, 1);
  const box = findElement(tree, (node) => hasClass(node, "measure-hotspot") && node.props["data-measure-id"] === "m2");
  assert.ok(findElement(box, (node) => hasClass(node, "playhead-line")));
});

test("loop markers and range stay on their measures across systems and pages, then clear", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps({ displayMode: "continuous" });
  props.measures[1].rect.y = 0.35;
  for (const img of findElements(rerender(props), (node) => node.type === "img")) img.props.onLoad();

  const marked = (tree, key) => findElements(tree, (node) => node.props?.[key])
    .map((node) => node.props["data-measure-id"]);
  const renderLoop = (startId, endId, rangeIds = []) => rerender({
    ...props, loopMarks: { startId, endId, rangeIds: new Set(rangeIds) },
  });

  const startOnly = renderLoop("m1");
  assert.deepEqual(marked(startOnly, "data-loop-start"), ["m1"]);
  assert.deepEqual(marked(startOnly, "data-loop-end"), []);
  assert.deepEqual(marked(startOnly, "data-loop-range"), []);

  const complete = renderLoop("m1", "m3", ["m1", "m2", "m3"]);
  assert.deepEqual(marked(complete, "data-loop-start"), ["m1"]);
  assert.deepEqual(marked(complete, "data-loop-end"), ["m3"]);
  assert.deepEqual(marked(complete, "data-loop-range"), ["m1", "m2", "m3"]);

  const cleared = rerender(props);
  for (const attr of ["data-loop-start", "data-loop-end", "data-loop-range"]) {
    assert.deepEqual(marked(cleared, attr), []);
  }
});

test("2. broken cached image (img.complete=true, naturalWidth=0) enters .score-error without onError and recovers on retry", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  const initialTree = rerender(props);
  const initialImg = findElement(initialTree, (node) => node.type === "img");
  assert.ok(initialImg);
  const firstImgKey = initialImg.key;

  // Simulate broken cached image WITHOUT calling onError().
  initialImg.props.ref({ complete: true, naturalWidth: 0, naturalHeight: 0 });

  const errorTree = rerender(props);
  const errorBox = findElement(errorTree, (node) => hasClass(node, "score-error"));
  assert.ok(errorBox, "broken cached image must render .score-error");
  assert.equal(findElement(errorTree, (node) => node.type === "img"), null, "broken <img> must not remain visible in DOM");
  const retryBtn = findElement(errorBox, (node) => node.type === "button" && node.props.children === "重新載入樂譜");
  assert.ok(retryBtn, "must render retry button");

  // Click retry -> remounts <img> with incremented retry key and recovers on load.
  retryBtn.props.onClick();
  const retryingTree = rerender(props);
  assert.ok(findElement(retryingTree, (node) => hasClass(node, "score-loading")), "retry enters loading state");
  const retriedImg = findElement(retryingTree, (node) => node.type === "img");
  assert.ok(retriedImg);
  assert.notEqual(retriedImg.key, firstImgKey, "retry must bump <img> key to force reload");

  retriedImg.props.onLoad();
  const recoveredTree = rerender(props);
  assert.equal(findElement(recoveredTree, (node) => hasClass(node, "score-error")), null);
  assert.equal(findElement(recoveredTree, (node) => hasClass(node, "score-loading")), null);
  assert.ok(findElement(recoveredTree, (node) => hasClass(node, "measure-hotspot")), "hotspots restore after retry");
});

test("3. page mode lazily mounts page 1 only, hides visited pages without unmounting, and preserves img key on return", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  // Initial mount: ONLY page 1 is mounted (pages 2 and 3 must not be pre-fetched).
  const initialTree = rerender(props);
  const initialImgs = findElements(initialTree, (node) => node.type === "img");
  assert.equal(initialImgs.length, 1, "initial page mode must mount only page 1");
  assert.equal(initialImgs[0].props.src, props.pageUrls[0]);
  const page1Key = initialImgs[0].key;
  const page1RefCb = initialImgs[0].props.ref;

  initialImgs[0].props.onLoad();
  const p1LoadedTree = rerender(props);
  assert.equal(visiblePageSlots(p1LoadedTree).length, 1);
  assert.equal(hiddenPageSlots(p1LoadedTree).length, 1, "page 2 preloads in a hidden slot after page 1 loads");
  assert.equal(findElement(p1LoadedTree, (node) => node.type === "img" && node.props.src === props.pageUrls[2]), null, "page 3 must not mount while viewing page 1");
  assert.ok(findByText(p1LoadedTree, "1 / 3"));

  // Flip to page 2 -> page 1 stays mounted & hidden, page 2 is visible, page 3 still unmounted.
  findElement(p1LoadedTree, (node) => node.type === "button" && node.props["aria-label"] === "下一頁").props.onClick();
  const p2LoadingTree = rerender(props);
  assert.ok(findByText(p2LoadingTree, "2 / 3"));
  assert.equal(pageSlots(p2LoadingTree).length, 2, "only visited/preloaded pages 1 and 2 are mounted (not page 3)");
  assert.equal(findElement(p2LoadingTree, (node) => node.type === "img" && node.props.src === props.pageUrls[2]), null, "page 3 must not mount before page 2 finishes loading");
  assert.equal(visiblePageSlots(p2LoadingTree).length, 1);
  assert.equal(hiddenPageSlots(p2LoadingTree).length, 1);

  const hiddenP1Slot = hiddenPageSlots(p2LoadingTree)[0];
  assert.equal(hiddenP1Slot.props.hidden, true);
  assert.equal(hiddenP1Slot.props["aria-hidden"], true);
  assert.ok(hasClass(hiddenP1Slot, "is-hidden-page"));
  assert.equal(findElement(hiddenP1Slot, (node) => hasClass(node, "image-score-page")).props["data-page"], 1);
  assert.equal(findElement(hiddenP1Slot, (node) => node.type === "img").key, page1Key);

  const visibleP2Slot = visiblePageSlots(p2LoadingTree)[0];
  assert.equal(findElement(visibleP2Slot, (node) => hasClass(node, "image-score-page")).props["data-page"], 2);
  assert.ok(findElement(visibleP2Slot, (node) => hasClass(node, "score-loading")), "unloaded page 2 shows loading indicator");
  findElement(visibleP2Slot, (node) => node.type === "img").props.onLoad();
  const p2LoadedTree = rerender(props);
  assert.equal(findElement(p2LoadedTree, (node) => hasClass(node, "score-loading")), null);

  // Flip back to page 1 -> zero loading state, exact same img key & stable ref callback.
  findElement(p2LoadedTree, (node) => node.type === "button" && node.props["aria-label"] === "上一頁").props.onClick();
  const backToP1Tree = rerender(props);
  assert.equal(findElement(backToP1Tree, (node) => hasClass(node, "score-loading")), null, "returning to visited page 1 must not re-enter loading");
  const visibleBackP1 = visiblePageSlots(backToP1Tree);
  assert.equal(visibleBackP1.length, 1);
  const backP1Img = findElement(visibleBackP1[0], (node) => node.type === "img");
  assert.equal(backP1Img.props.src, props.pageUrls[0]);
  assert.equal(backP1Img.key, page1Key, "page 1 <img> key must remain unchanged on return");
  assert.equal(backP1Img.props.ref, page1RefCb, "page 1 ref callback must stay referentially stable");
  assert.equal(hiddenPageSlots(backToP1Tree).length, 2, "page 2 and preloaded page 3 remain mounted in hidden slots");
});

test("4. page 2 load failure renders .score-error with retry and recovers without losing page 1", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  const p1Tree = rerender(props);
  findElement(p1Tree, (node) => node.type === "img" && node.props.src === props.pageUrls[0]).props.onLoad();
  const p1Loaded = rerender(props);

  // Navigate to page 2 and fail its image load.
  findElement(p1Loaded, (node) => node.type === "button" && node.props["aria-label"] === "下一頁").props.onClick();
  const p2Tree = rerender(props);
  const p2Img = findElement(p2Tree, (node) => node.type === "img" && node.props.src === props.pageUrls[1]);
  assert.ok(p2Img);
  const p2FirstKey = p2Img.key;
  p2Img.props.onError();

  const p2ErrTree = rerender(props);
  const visibleP2 = visiblePageSlots(p2ErrTree)[0];
  const errBox = findElement(visibleP2, (node) => hasClass(node, "score-error"));
  assert.ok(errBox, "page 2 failure must display .score-error instead of a blank page");
  assert.equal(findElement(visibleP2, (node) => node.type === "img"), null, "page 2 error must not display a broken <img>");
  const retryBtn = findElement(errBox, (node) => node.type === "button" && node.props.children === "重新載入樂譜");
  assert.ok(retryBtn);
  // Page 1 stays safely mounted & loaded in its hidden slot.
  assert.equal(hiddenPageSlots(p2ErrTree).length, 1);
  assert.ok(findElement(hiddenPageSlots(p2ErrTree)[0], (node) => node.type === "img" && node.props.src === props.pageUrls[0]));

  // Retry page 2 and succeed.
  retryBtn.props.onClick();
  const p2Retrying = rerender(props);
  const p2RetryImg = findElement(visiblePageSlots(p2Retrying)[0], (node) => node.type === "img");
  assert.ok(p2RetryImg);
  assert.notEqual(p2RetryImg.key, p2FirstKey, "page 2 retry increments key");
  p2RetryImg.props.onLoad();

  const p2Recovered = rerender(props);
  assert.equal(findElement(p2Recovered, (node) => hasClass(node, "score-error")), null);
  assert.equal(findElement(p2Recovered, (node) => hasClass(node, "score-loading")), null);
  assert.ok(findElement(visiblePageSlots(p2Recovered)[0], (node) => hasClass(node, "measure-hotspot")));
});

test("5. auto scrollIntoView targets only the visible active page and never queries hidden pages", async () => {
  const scrolledTargets = [];
  const queriedSlots = [];
  const { querySelectors, rerender } = await mountPdfScore({
    querySelector: (selector) => ({
      scrollIntoView: (opts) => scrolledTargets.push({ source: "document", selector, opts }),
    }),
  });
  const props = threePageProps();

  // Mount page 1 and bind fake slot DOM node.
  const t0 = rerender(props);
  const slot1Ref = visiblePageSlots(t0)[0].props.ref;
  const fakeSlot1 = {
    hidden: false,
    querySelector: (selector) => {
      queriedSlots.push({ page: 1, selector });
      if (selector.includes("m1") || selector.includes("m2")) {
        return { scrollIntoView: (opts) => scrolledTargets.push({ source: "slot-1", selector, opts }) };
      }
      return null;
    },
  };
  slot1Ref(fakeSlot1);
  findElement(t0, (node) => node.type === "img").props.onLoad();
  const t1Loaded = rerender(props);
  assert.equal(scrolledTargets.length, 1);
  assert.equal(scrolledTargets[0].source, "slot-1");

  // Flip manually to page 2 while currentMeasureId is still "m1" (which lives on hidden page 1).
  findElement(t1Loaded, (node) => node.type === "button" && node.props["aria-label"] === "下一頁").props.onClick();
  const t2Loading = rerender(props);
  fakeSlot1.hidden = true;
  const slot2Ref = visiblePageSlots(t2Loading)[0].props.ref;
  const fakeSlot2 = {
    hidden: false,
    querySelector: (selector) => {
      queriedSlots.push({ page: 2, selector });
      if (selector.includes("m3")) {
        return { scrollIntoView: (opts) => scrolledTargets.push({ source: "slot-2", selector, opts }) };
      }
      return null;
    },
  };
  slot2Ref(fakeSlot2);
  findElement(visiblePageSlots(t2Loading)[0], (node) => node.type === "img").props.onLoad();
  scrolledTargets.length = 0;
  queriedSlots.length = 0;

  rerender(props);
  assert.deepEqual(
    queriedSlots.map((entry) => entry.page),
    [2],
    "must query only visible page 2 slot and never hidden page 1 slot",
  );
  assert.equal(scrolledTargets.length, 0, "must not scroll hidden page 1 measure when viewing page 2");

  // Advance playback to m3 (on page 2) -> scrolls inside visible page 2 slot.
  rerender(threePageProps({ currentMeasureId: "m3" }));
  assert.equal(scrolledTargets.length, 1);
  assert.equal(scrolledTargets[0].source, "slot-2");

  // Also verify document fallback selector explicitly excludes hidden & loading slots when no slot ref exists.
  const fallback = await mountPdfScore({
    querySelector: (selector) => ({
      scrollIntoView: () => {},
      selector,
    }),
  });
  const fbInit = fallback.rerender(props);
  findElement(fbInit, (node) => node.type === "img").props.onLoad();
  fallback.rerender(props);
  assert.equal(fallback.querySelectors.length, 1);
  assert.match(fallback.querySelectors[0], /:not\(\.is-hidden-page\):not\(\[hidden\]\)/);
  assert.match(fallback.querySelectors[0], /\.pdf-page:not\(\.is-loading\)/);
  assert.equal(querySelectors.length, 0, "when slot refs are bound, document fallback must not run in page mode");
});

test("6. continuous mode displays all pages visible, resets pageOverride, and pageUrls change resets visitedPages", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  const p1Init = rerender(props);
  findElement(p1Init, (node) => node.type === "img").props.onLoad();
  const p1Loaded = rerender(props);
  findElement(p1Loaded, (node) => node.type === "button" && node.props["aria-label"] === "下一頁").props.onClick();
  rerender(props);

  // Switch to continuous mode: all 3 pages visible, none hidden, pageOverride cleared.
  const contTree = rerender(threePageProps({ displayMode: "continuous" }));
  assert.equal(visiblePageSlots(contTree).length, 3, "continuous mode shows all 3 pages");
  assert.equal(hiddenPageSlots(contTree).length, 0, "continuous mode hides no pages");
  assert.equal(findElement(contTree, (node) => hasClass(node, "page-turn-bar")), null);

  // Switch back to page mode -> pageOverride was cleared, so active page is page 1 (measure m1).
  const backPageTree = rerender(threePageProps({ displayMode: "page" }));
  assert.equal(visiblePageSlots(backPageTree).length, 1);
  assert.equal(
    findElement(visiblePageSlots(backPageTree)[0], (node) => hasClass(node, "image-score-page")).props["data-page"],
    1,
  );

  // Switching to a new song's pageUrls resets visitedPages back to 1 page and fresh loading state.
  const songBTree = rerender(threePageProps({
    pageUrls: ["/library/song-b/page-1.png", "/library/song-b/page-2.png"],
    displayMode: "page",
  }));
  assert.equal(pageSlots(songBTree).length, 1, "new song resets visitedPages to only active page");
  assert.ok(findElement(songBTree, (node) => hasClass(node, "score-loading")), "new song enters loading state");
  assert.equal(findElement(songBTree, (node) => node.type === "img").props.src, "/library/song-b/page-1.png");
});

test("7. page mode preloads the next page in a hidden slot after current page loads, so first crossing has no loading stall", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps();

  // While page 1 is still loading, only page 1 is mounted (don't compete for bandwidth).
  const p1Loading = rerender(props);
  assert.equal(pageSlots(p1Loading).length, 1, "only page 1 mounts while page 1 is loading");

  // Once page 1 finishes loading, page 2 is preloaded in a hidden slot (page 3 is NOT mounted yet).
  findElement(p1Loading, (node) => node.type === "img" && node.props.src === props.pageUrls[0]).props.onLoad();
  const p1Loaded = rerender(props);
  assert.equal(visiblePageSlots(p1Loaded).length, 1, "only page 1 is visible");
  assert.equal(hiddenPageSlots(p1Loaded).length, 1, "page 2 is preloaded in a hidden slot");
  const preloadedP2Slot = hiddenPageSlots(p1Loaded)[0];
  assert.equal(preloadedP2Slot.props.hidden, true);
  assert.equal(preloadedP2Slot.props["aria-hidden"], true);
  assert.equal(findElement(preloadedP2Slot, (node) => hasClass(node, "score-loading")), null, "hidden preload shows no spinner");
  assert.equal(findElement(preloadedP2Slot, (node) => hasClass(node, "score-error")), null, "hidden preload shows no error");
  const preloadedP2Img = findElement(preloadedP2Slot, (node) => node.type === "img");
  assert.equal(preloadedP2Img.props.src, props.pageUrls[1]);
  assert.equal(findElement(p1Loaded, (node) => node.type === "img" && node.props.src === props.pageUrls[2]), null, "page 3 is not preloaded while on page 1");

  // Preloaded page 2 finishes loading in the background while still viewing page 1.
  preloadedP2Img.props.onLoad();
  const p2ReadyInBg = rerender(props);
  assert.equal(visiblePageSlots(p2ReadyInBg).length, 1);
  assert.equal(findElement(visiblePageSlots(p2ReadyInBg)[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 1);

  // First playback transition onto page 2 (m3): immediately visible with zero loading state,
  // measure hotspot active, and page 3 now begins preloading hidden.
  const firstVisitP2 = rerender(threePageProps({ currentMeasureId: "m3" }));
  const visibleP2 = visiblePageSlots(firstVisitP2);
  assert.equal(visibleP2.length, 1);
  assert.equal(findElement(visibleP2[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 2);
  assert.equal(findElement(firstVisitP2, (node) => hasClass(node, "score-loading")), null, "first transition to preloaded page 2 has no loading flash");
  assert.ok(findElement(visibleP2[0], (node) => hasClass(node, "measure-hotspot") && node.props["data-measure-id"] === "m3" && hasClass(node, "is-current")), "page 2 current measure highlight is shown immediately");
  const hiddenAfterP2 = hiddenPageSlots(firstVisitP2);
  assert.equal(hiddenAfterP2.length, 2, "page 1 stays cached and page 3 preloads hidden");
  assert.ok(findElement(firstVisitP2, (node) => node.type === "img" && node.props.src === props.pageUrls[2]), "page 3 starts preloading once page 2 is active and loaded");

  // Repeat back to page 1 (m1) and cross to page 2 (m3) a second time: still instant with zero loading.
  const repeatP1 = rerender(threePageProps({ currentMeasureId: "m1" }));
  assert.equal(findElement(repeatP1, (node) => hasClass(node, "score-loading")), null);
  const secondVisitP2 = rerender(threePageProps({ currentMeasureId: "m3" }));
  assert.equal(findElement(secondVisitP2, (node) => hasClass(node, "score-loading")), null);
  assert.equal(findElement(visiblePageSlots(secondVisitP2)[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 2);
});

test("8. compact page pill opens quick-jump menu, return button snaps back, and followRevision clears override on same page", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps({ followRevision: 0, isPlaying: true });

  const initial = rerender(props);
  findElement(initial, (node) => node.type === "img").props.onLoad();
  const p1 = rerender(props);

  // On the playing page, no return button is shown.
  assert.equal(findElement(p1, (node) => hasClass(node, "page-return-button")), null);
  const pill = findElement(p1, (node) => hasClass(node, "page-turn-pill"));
  assert.equal(pill.props.children, "1 / 3");
  assert.equal(pill.props["aria-label"], "第 1 / 3 頁，切換頁面");

  // Open quick-jump menu and jump to page 3.
  pill.props.onClick({ detail: 1 });
  const menuOpen = rerender(props);
  const options = findElements(menuOpen, (node) => node.props?.role === "option");
  assert.equal(options.length, 3);
  assert.equal(options[0].props["aria-selected"], true);
  assert.ok(findByText(options[0], "正在看"), "current viewed page badge reads 正在看");
  options[2].props.onClick({ detail: 1 });
  const p3 = rerender(props);
  assert.equal(findElement(p3, (node) => node.props?.role === "listbox"), null, "menu closes after selection");
  assert.equal(findElement(visiblePageSlots(p3)[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 3);

  // Reopen menu while playing on page 1 and viewing page 3: badges distinguish 正在看 vs 播放中.
  findElement(p3, (node) => hasClass(node, "page-turn-pill")).props.onClick({ detail: 1 });
  const menuPlaying = rerender(props);
  const playingOptions = findElements(menuPlaying, (node) => node.props?.role === "option");
  assert.ok(findByText(playingOptions[0], "播放中"), "playing page badge reads 播放中");
  assert.ok(findByText(playingOptions[2], "正在看"), "viewed page badge reads 正在看");
  // When paused, active measure page badge reads 播放位置.
  const menuPaused = rerender({ ...props, isPlaying: false });
  const pausedOptions = findElements(menuPaused, (node) => node.props?.role === "option");
  assert.ok(findByText(pausedOptions[0], "播放位置"), "paused measure page badge reads 播放位置");
  assert.ok(findByText(pausedOptions[2], "正在看"), "viewed page badge reads 正在看");
  findElement(menuPaused, (node) => hasClass(node, "popover-scrim")).props.onClick();

  // Return button appears while viewing page 3 during playback on page 1.
  const returnBtn = findElement(p3, (node) => hasClass(node, "page-return-button"));
  assert.ok(returnBtn);
  assert.equal(returnBtn.props["aria-label"], "回第 1 頁（播放中）");
  returnBtn.props.onClick({ detail: 1 });
  const backByBtn = rerender(props);
  assert.equal(findElement(visiblePageSlots(backByBtn)[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 1);
  assert.equal(findElement(backByBtn, (node) => hasClass(node, "page-return-button")), null);

  // Turn manually to page 2, then bump followRevision while staying on page 1 (same measurePageIndex).
  findElement(backByBtn, (node) => node.type === "button" && node.props["aria-label"] === "下一頁").props.onClick();
  const previewP2 = rerender(props);
  assert.equal(findElement(visiblePageSlots(previewP2)[0], (node) => hasClass(node, "image-score-page")).props["data-page"], 2);
  const snapped = rerender({ ...props, currentMeasureId: "m2", followRevision: 1 });
  assert.equal(findElement(snapped, (node) => hasClass(node, "image-score-page")).props["data-page"], 1, "followRevision clears override even within same page");
  assert.equal(findElement(snapped, (node) => hasClass(node, "page-return-button")), null);
});

test("9. continuous mode pauses follow on manual scroll/PageDown and resumes on return button or followRevision", async () => {
  const { rerender } = await mountPdfScore();
  const scrollCalls = [];
  const listeners = new Map();
  const fakeViewport = {
    scrollTop: 0,
    scrollLeft: 0,
    clientTop: 0,
    clientLeft: 0,
    clientHeight: 500,
    clientWidth: 400,
    scrollHeight: 2000,
    scrollWidth: 400,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 500, width: 400, height: 500 }),
    scrollTo: (opts) => scrollCalls.push(opts),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const props = threePageProps({
    displayMode: "continuous",
    currentMeasureNumber: 2,
    followRevision: 0,
    pageTurnCommand: null,
  });

  const t0 = rerender({ ...props, displayMode: "page" });
  const docNode = findElement(t0, (node) => hasClass(node, "pdf-document"));
  docNode.props.ref.current = { closest: (selector) => (selector === ".score-viewport" ? fakeViewport : null) };
  // Switching to continuous attaches listeners now that documentRef is populated (like React's commit phase).
  rerender(props);
  assert.ok(listeners.has("wheel"), "attaches wheel listener in continuous mode");

  // User wheel scroll pauses auto-follow and shows return button.
  listeners.get("wheel")();
  const pausedTree = rerender(props);
  const returnBtn = findElement(pausedTree, (node) => hasClass(node, "follow-return-button"));
  assert.ok(returnBtn);
  assert.equal(returnBtn.props.children, "回到播放中（第 2 小節）");

  // Clicking return clears paused state.
  returnBtn.props.onClick({ detail: 1 });
  const resumedTree = rerender(props);
  assert.equal(findElement(resumedTree, (node) => hasClass(node, "follow-return-button")), null);

  // PageDown command scrolls ~85% of viewport and pauses auto-follow.
  scrollCalls.length = 0;
  const afterPageDown = rerender({ ...props, pageTurnCommand: { seq: 1, direction: "next" } });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].top, 425);
  assert.ok(findElement(afterPageDown, (node) => hasClass(node, "follow-return-button")));

  // Bumping followRevision resumes auto-follow.
  const resumedBySignal = rerender({ ...props, followRevision: 1, pageTurnCommand: { seq: 1, direction: "next" } });
  assert.equal(findElement(resumedBySignal, (node) => hasClass(node, "follow-return-button")), null);
});

test("10. mobile footer mode omits side buttons and renders inline prev/next inside .page-turn-bar.is-footer", async () => {
  const { rerender } = await mountPdfScore();
  const props = threePageProps({ showSideButtons: false, inlinePageButtons: true });
  const initial = rerender(props);
  findElement(initial, (node) => node.type === "img").props.onLoad();
  const tree = rerender(props);
  assert.equal(findElement(tree, (node) => hasClass(node, "page-side-buttons")), null, "omits side buttons on mobile");
  const bar = findElement(tree, (node) => hasClass(node, "page-turn-bar"));
  assert.ok(bar && hasClass(bar, "is-footer"), "renders footer pager bar");
  const prevBtn = findElement(bar, (node) => node.type === "button" && node.props["aria-label"] === "上一頁");
  const nextBtn = findElement(bar, (node) => node.type === "button" && node.props["aria-label"] === "下一頁");
  assert.ok(prevBtn && prevBtn.props.disabled === true);
  assert.ok(nextBtn && prevBtn.props.disabled !== nextBtn.props.disabled);
  nextBtn.props.onClick({ detail: 1 });
  const p2 = rerender(props);
  assert.ok(findByText(p2, "2 / 3"));
  assert.ok(findElement(p2, (node) => hasClass(node, "page-return-button")));
});

/** Marks the shown pictures loaded, then gives the look-ahead its turn to read them. */
async function loadPictures(tree) {
  for (const image of findElements(tree, (node) => node.type === "img")) {
    image.props.ref?.({ complete: false, naturalWidth: 0 });
    image.props.onLoad();
  }
}
const pixelsRead = () => new Promise((resolve) => { setTimeout(resolve, 60); });

test("11. half-page look-ahead lays the upcoming page over the top of this one, and turning keeps its picture", async () => {
  const { rerender } = await mountPdfScore();
  const measures = [
    ...[0.1, 0.3, 0.5, 0.7].map((y, index) => ({ printedMeasureId: `m${index + 1}`, printedNumber: index + 1, pageIndex: 0, rect: { x: 0.1, y, width: 0.8, height: 0.1 } })),
    ...[0.1, 0.3, 0.5, 0.7].map((y, index) => ({ printedMeasureId: `m${index + 5}`, printedNumber: index + 5, pageIndex: 2, rect: { x: 0.1, y, width: 0.8, height: 0.1 } })),
  ];
  const clicked = [];
  const base = threePageProps({ measures, currentMeasureId: "m3", isPlaying: true, onMeasureClick: (id, upcoming) => clicked.push([id, upcoming]) });
  const halfPageTurn = {
    key: "1>3", fromPage: 0, pageIndex: 2,
    currentGaps: [{ from: 0.42, to: 0.48 }], upcomingGaps: [{ from: 0.38, to: 0.42 }, { from: 0.9, to: 1 }],
  };
  const imageOf = (tree, number) => findElement(tree, (node) => node.type === "img" && node.props.alt === `樂譜第 ${number} 頁`);
  const barsOf = (slot) => findElements(slot, (node) => hasClass(node, "measure-hotspot")).map((node) => node.props["data-measure-id"]);
  const upcomingOf = (tree) => pageSlots(tree).find((slot) => hasClass(slot, "is-upcoming-page"));

  await loadPictures(rerender(base));
  const waiting = rerender({ ...base, halfPageTurn });
  assert.equal(upcomingOf(waiting), undefined, "not before its picture is ready");
  assert.equal(visiblePageSlots(waiting).length, 1);
  await loadPictures(waiting);
  assert.equal(upcomingOf(rerender({ ...base, halfPageTurn })), undefined, "not before the pictures are read");
  await pixelsRead();

  const half = rerender({ ...base, halfPageTurn });
  const upcoming = upcomingOf(half);
  assert.equal(visiblePageSlots(half).length, 2);
  assert.equal(findElement(upcoming, (node) => hasClass(node, "pdf-page")).props.style.clipPath, "polygon(0% 0%, calc(100% + 64px) 0%, calc(100% + 64px) 100%, 100% 100%, 100% 44.99999999999999%, 0% 44.99999999999999%)");
  assert.equal(imageOf(upcoming, 3).props.style.clipPath, "inset(0 0 60% 0)");
  assert.ok(findElement(upcoming, (node) => hasClass(node, "is-raised")), "clear of the page button halfway down");
  assert.deepEqual(barsOf(upcoming), ["m5", "m6"]);
  assert.ok(findElement(upcoming, (node) => node.type === "b" && [node.props.children].flat().join("") === "3"));
  const playing = visiblePageSlots(half).find((slot) => slot !== upcoming);
  assert.deepEqual(barsOf(playing), ["m3", "m4"], "what is covered cannot be reached");
  findElement(upcoming, (node) => node.props?.["data-measure-id"] === "m5").props.onClick({ detail: 0 });
  findElement(playing, (node) => node.props?.["data-measure-id"] === "m4").props.onClick({ detail: 0 });
  assert.deepEqual(clicked, [["m5", true], ["m4", false]], "a tap says which page it was on");

  const turned = rerender({ ...base, currentMeasureId: "m5", halfPageTurn: null });
  assert.equal(upcomingOf(turned), undefined);
  const [shown] = visiblePageSlots(turned);
  assert.equal(visiblePageSlots(turned).length, 1);
  assert.equal(shown.key, upcoming.key, "the same element stays");
  assert.equal(findElement(shown, (node) => hasClass(node, "pdf-page")).props.style, undefined);
  assert.deepEqual(barsOf(shown), ["m5", "m6", "m7", "m8"]);
});

test("12. looking at another page, or fit width, puts the half-page look-ahead away; turning back brings it back", async () => {
  const { rerender } = await mountPdfScore();
  const gap = { from: 0.45, to: 0.55 };
  const props = threePageProps({ isPlaying: true, halfPageTurn: { key: "1>2", fromPage: 0, pageIndex: 1, currentGaps: [gap], upcomingGaps: [gap] } });
  const upcoming = () => pageSlots(rerender(props)).filter((slot) => hasClass(slot, "is-upcoming-page")).length;
  const press = (label) => findElement(rerender(props), (node) => node.type === "button" && node.props["aria-label"] === label).props.onClick({ detail: 0 });
  await loadPictures(rerender(props));
  await loadPictures(rerender(props));
  rerender(props);
  await pixelsRead();
  assert.equal(upcoming(), 1);
  press("下一頁");
  assert.equal(upcoming(), 0);
  findElement(rerender(props), (node) => hasClass(node, "page-return-button")).props.onClick({ detail: 0 });
  assert.equal(upcoming(), 1);
  press("下一頁");
  assert.equal(upcoming(), 0);
  press("上一頁");
  assert.equal(upcoming(), 1, "the page buttons lead back to following too");
  press("下一頁");
  press("下一頁");
  await loadPictures(rerender(props));
  assert.equal(upcoming(), 0, "nor over a third page");
  assert.equal(visiblePageSlots(rerender(props)).length, 1);
  press("上一頁");
  press("上一頁");
  assert.equal(pageSlots(rerender({ ...props, displayMode: "continuous" })).filter((slot) => hasClass(slot, "is-upcoming-page")).length, 0);
});

test("13. a page with no white space to split at, or a picture that cannot be read or loaded, turns whole", async () => {
  const gap = { from: 0.45, to: 0.55 };
  const props = threePageProps({ isPlaying: true, halfPageTurn: { key: "1>2", fromPage: 0, pageIndex: 1, currentGaps: [gap], upcomingGaps: [gap] } });
  const upcoming = (tree) => pageSlots(tree).filter((slot) => hasClass(slot, "is-upcoming-page")).length;
  const inked = await mountPdfScore({ whiteOnPage: () => [] });
  await loadPictures(inked.rerender(props));
  await loadPictures(inked.rerender(props));
  inked.rerender(props);
  await pixelsRead();
  assert.equal(upcoming(inked.rerender(props)), 0);

  const broken = await mountPdfScore();
  await loadPictures(broken.rerender(props));
  findElement(broken.rerender(props), (node) => node.type === "img" && node.props.alt === "樂譜第 2 頁").props.onError();
  broken.rerender(props);
  await pixelsRead();
  assert.equal(upcoming(broken.rerender(props)), 0);
});

test("a page whose marks leave no straight way is shown down to a stepped edge between them", async () => {
  const edge = [{ x: 0, y: 0.3 }, { x: 0.5, y: 0.3 }, { x: 0.5, y: 0.35 }, { x: 1, y: 0.35 }];
  const here = { from: 0.45, to: 0.55 };
  const uneven = { from: 0.28, to: 0.38 };
  const { rerender } = await mountPdfScore({ whiteOnPage: (_image, part) => (part.from === here.from ? [part] : []), edgeOnPage: () => edge });
  const props = threePageProps({ isPlaying: true, halfPageTurn: { key: "1>2", fromPage: 0, pageIndex: 1, currentGaps: [here], upcomingGaps: [uneven] } });
  await loadPictures(rerender(props));
  await loadPictures(rerender(props));
  rerender(props);
  await pixelsRead();
  const upcoming = pageSlots(rerender(props)).find((slot) => hasClass(slot, "is-upcoming-page"));
  const image = findElement(upcoming, (node) => node.type === "img");
  assert.equal(image.props.style.clipPath, "polygon(0% 0%, 100% 0%, 100% 35%, 50% 35%, 50% 30%, 0% 30%)");
});

test("14. the pictures are read before the look-ahead is due, so it shows at once", async () => {
  const read = [];
  const { rerender } = await mountPdfScore({ whiteOnPage: (_image, part) => { read.push(part); return [part]; } });
  const gap = { from: 0.45, to: 0.55 };
  const plan = { key: "1>2", fromPage: 0, pageIndex: 1, currentGaps: [gap], upcomingGaps: [gap] };
  const upcoming = (tree) => pageSlots(tree).filter((slot) => hasClass(slot, "is-upcoming-page")).length;
  const props = threePageProps({ nextHalfPageTurn: plan });
  await loadPictures(rerender(props));
  await loadPictures(rerender(props));
  assert.equal(upcoming(rerender(props)), 0);
  await pixelsRead();
  assert.equal(read.length, 2);
  assert.equal(upcoming(rerender(props)), 0, "read, but not due yet");
  assert.equal(upcoming(rerender({ ...props, isPlaying: true, halfPageTurn: plan })), 1);
  assert.equal(read.length, 2, "not read again");
});

test("15. a page the music jumps to is loaded once this one is, before the look-ahead is due", async () => {
  const { rerender } = await mountPdfScore();
  const gap = { from: 0.45, to: 0.55 };
  const props = threePageProps({ nextHalfPageTurn: { key: "1>3", fromPage: 0, pageIndex: 2, currentGaps: [gap], upcomingGaps: [gap] } });
  const loading = () => findElements(rerender(props), (node) => node.type === "img").map((node) => node.props.alt);
  assert.deepEqual(loading(), ["樂譜第 1 頁"]);
  await loadPictures(rerender(props));
  assert.ok(loading().includes("樂譜第 3 頁"));
});


test("16. switching displayMode uses instant scroll through settledPages, then smooth on measure steps", async () => {
  const { rerender } = await mountPdfScore();
  const scrollCalls = [];
  const fakeViewport = {
    scrollTop: 0,
    scrollLeft: 0,
    clientTop: 0,
    clientLeft: 0,
    clientHeight: 500,
    clientWidth: 400,
    scrollHeight: 2400,
    scrollWidth: 400,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 500 }),
    scrollTo: (opts) => scrollCalls.push({ ...opts }),
    closest: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const makeHotspot = (top = 1500) => ({
    closest: (sel) => {
      if (sel === ".score-viewport") return fakeViewport;
      if (sel === ".pdf-page") return { getBoundingClientRect: () => ({ top: 1200, left: 0, width: 400, height: 800 }) };
      return null;
    },
    getBoundingClientRect: () => ({ top, left: 40, width: 120, height: 80, bottom: top + 80, right: 160 }),
  });
  const props = threePageProps({ currentMeasureId: "m4", displayMode: "page" });

  // Initial mount on page 3 (m4) and mark page 3 loaded (pages 1 & 2 not loaded yet).
  const t0 = rerender(props);
  const slot3 = visiblePageSlots(t0)[0];
  slot3.props.ref({ hidden: false, querySelector: () => makeHotspot(1500) });
  findElement(slot3, (node) => node.type === "img").props.onLoad();
  rerender(props);

  // Switch page -> continuous while pages 1 & 2 are still loading: must scroll instantly.
  scrollCalls.length = 0;
  const contLoading = rerender({ ...props, displayMode: "continuous" });
  pageSlots(contLoading)[1].props.ref({ hidden: false, querySelector: () => makeHotspot(1600) });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "instant", "mode switch scrolls instantly");

  // Page 1 finishes loading (settledPages increases, still not all settled): stays instant.
  scrollCalls.length = 0;
  findElement(contLoading, (node) => node.type === "img" && node.props.src === props.pageUrls[0]).props.onLoad();
  const contOneSettled = rerender({ ...props, displayMode: "continuous" });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "instant", "settledPages update during initial switch stays instant");

  // Page 2 finishes loading (all pages settled): final stabilization is still instant.
  scrollCalls.length = 0;
  findElement(contOneSettled, (node) => node.type === "img" && node.props.src === props.pageUrls[1]).props.onLoad();
  rerender({ ...props, displayMode: "continuous" });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "instant", "final settledPages stabilization stays instant");

  // Once settled, stepping to another measure uses smooth scrolling.
  scrollCalls.length = 0;
  rerender({ ...props, displayMode: "continuous", currentMeasureId: "m3" });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "smooth", "measure stepping scrolls smoothly");

  // Switching back continuous -> page uses instant scrolling.
  scrollCalls.length = 0;
  rerender({ ...props, displayMode: "page", currentMeasureId: "m4" });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, "instant", "switching back to page mode scrolls instantly");
});
