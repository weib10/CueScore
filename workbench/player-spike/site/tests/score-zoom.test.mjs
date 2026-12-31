import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { compileScoreZoom } from "./playerParts.mjs";

async function loadZoom(globals = {}) {
  const context = vm.createContext({ ...globals });
  return (await compileScoreZoom(context)).namespace;
}

const fakeStorage = (initial = {}) => {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => (key in values ? values[key] : null),
    setItem: (key, value) => { values[key] = String(value); },
  };
};

test("the levels are 75, 100, 125 and 150, and 100 is the default", async () => {
  const zoom = await loadZoom();
  assert.deepEqual([...zoom.ZOOM_LEVELS], [75, 100, 125, 150]);
  assert.equal(zoom.DEFAULT_ZOOM, 100);
});

test("parseZoom accepts a level as a number or a string and falls back to 100", async () => {
  const { parseZoom } = await loadZoom();
  for (const level of [75, 100, 125, 150]) {
    assert.equal(parseZoom(level), level);
    assert.equal(parseZoom(String(level)), level);
  }
  for (const bad of [null, undefined, "", "abc", "110", 0, -125, 200, NaN, {}, [125], "125%"]) {
    assert.equal(parseZoom(bad), 100, String(bad));
  }
});

test("effectiveZoom is always 100 on the desktop layout and the saved level on the iPad and phone", async () => {
  const { effectiveZoom } = await loadZoom();
  for (const level of [75, 100, 125, 150]) {
    assert.equal(effectiveZoom(level, "desktop"), 100);
    assert.equal(effectiveZoom(level, "tablet"), level);
    assert.equal(effectiveZoom(level, "mobile"), level);
  }
});

test("the level is stored once per device under one key and read back", async () => {
  const { readStoredZoom, writeStoredZoom, zoomStorageKey } = await loadZoom();
  const storage = fakeStorage();
  assert.equal(readStoredZoom(storage), 100, "nothing stored yet");
  writeStoredZoom(150, storage);
  assert.deepEqual(storage.values, { [zoomStorageKey]: "150" });
  assert.equal(readStoredZoom(storage), 150);
  assert.equal(readStoredZoom(fakeStorage({ [zoomStorageKey]: "999" })), 100, "an unknown value is ignored");
});

test("storage that is missing or throws never breaks the player", async () => {
  const { readStoredZoom, writeStoredZoom } = await loadZoom();
  const blocked = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
  };
  assert.equal(readStoredZoom(blocked), 100);
  assert.equal(readStoredZoom(null), 100);
  assert.doesNotThrow(() => writeStoredZoom(125, blocked));
  assert.doesNotThrow(() => writeStoredZoom(125, null));
});

test("the default storage is the page's localStorage, and absent without one", async () => {
  const context = vm.createContext({});
  const none = (await compileScoreZoom(context)).namespace;
  assert.equal(none.readStoredZoom(), 100, "no localStorage in this context");
  const withStorage = vm.createContext({ localStorage: fakeStorage({ "score-zoom": "75" }) });
  assert.equal((await compileScoreZoom(withStorage)).namespace.readStoredZoom(), 75);
});

test("zoomAttribute is absent at 100% so the score keeps its original styles", async () => {
  const { zoomAttribute } = await loadZoom();
  assert.equal(zoomAttribute(100), undefined);
  assert.equal(zoomAttribute(75), "75");
  assert.equal(zoomAttribute(125), "125");
  assert.equal(zoomAttribute(150), "150");
});

test("pdfRenderScale renders at css width times pixel ratio, unchanged until the pixel cap", async () => {
  const { pdfRenderScale, MAX_CANVAS_PIXELS } = await loadZoom();
  // A4-ish page, 870 css px wide on a 2x screen: the size the player renders today.
  assert.equal(pdfRenderScale(870, 2, 595, 842), (870 * 2) / 595);
  assert.equal(pdfRenderScale(300, 1, 600, 800), .5);
  // 150% on an iPad in continuous mode: 1305 css px at 2x would be about 9.6 million pixels, still allowed.
  const iPad150 = pdfRenderScale(1305, 2, 595, 842);
  assert.equal(iPad150, (1305 * 2) / 595);
  assert.ok(595 * 842 * iPad150 * iPad150 < MAX_CANVAS_PIXELS);
});

test("pdfRenderScale holds a canvas to the pixel cap and keeps the page's shape", async () => {
  const { pdfRenderScale, MAX_CANVAS_PIXELS } = await loadZoom();
  const scale = pdfRenderScale(2400, 3, 595, 842);
  const pixels = 595 * 842 * scale * scale;
  assert.ok(Math.abs(pixels - MAX_CANVAS_PIXELS) < 1, `${pixels} should sit at the cap`);
  assert.ok(scale < (2400 * 3) / 595, "scaled below the wanted size");
  assert.equal(pdfRenderScale(2400, 3, 595, 842, 1e12), (2400 * 3) / 595, "no cap in the way");
});


test("a render ledger skips a size that is done or under way, but not one that failed or was cancelled", async () => {
  const { createRenderLedger } = await loadZoom();
  const ledger = createRenderLedger();
  const a = ledger.start("900x2", true);
  assert.equal(a, 1);
  assert.equal(ledger.start("900x2", true), null, "the same size under way is not started twice");
  assert.equal(ledger.start("900x2", false), 2, "without dedupe (the page is not zoomed) it always renders");
  ledger.settle(a); // the superseded attempt ends: the newer one is still under way
  assert.equal(ledger.start("900x2", true), null, "a superseded attempt does not free the newer one's size");

  // A failed render: settled without finishing, so the next report of the size renders again.
  const failed = ledger.start("1200x2", true);
  assert.notEqual(failed, null);
  ledger.settle(failed);
  const retry = ledger.start("1200x2", true);
  assert.notEqual(retry, null, "a failed render is tried again at the same size");
  ledger.finish(retry, "1200x2");
  ledger.settle(retry);
  assert.equal(ledger.start("1200x2", true), null, "a render that succeeded is kept");
});

test("a render ledger forgets a finished size once another size starts, and only the newest attempt counts", async () => {
  const { createRenderLedger } = await loadZoom();
  const ledger = createRenderLedger();
  const first = ledger.start("900x2", true);
  ledger.finish(first, "900x2");
  ledger.settle(first);
  assert.equal(ledger.start("900x2", true), null);

  const wider = ledger.start("1200x2", true); // the canvas is about to change
  assert.equal(ledger.current(first), false);
  assert.equal(ledger.current(wider), true);
  const back = ledger.start("900x2", true);
  assert.notEqual(back, null, "back to the first size while the other is under way renders again: the canvas is not at that size");
  ledger.finish(wider, "1200x2"); // a superseded attempt finishing late must not mark its size done
  ledger.settle(wider);
  assert.notEqual(ledger.start("1200x2", true), null, "its size was not recorded");
});

test("centredScrollOffset puts the middle of the box in the middle of the area and stays inside the scroll range", async () => {
  const { centredScrollOffset } = await loadZoom();
  // A 100px box at 700 (area from 100, 400 wide, scrolled 50): its middle is 650 - 100 = 550 into the area; 200 is the middle.
  assert.equal(centredScrollOffset(50, 700, 100, 100, 400, 2000), 50 + 600 - 150);
  // Already centred: no move.
  assert.equal(centredScrollOffset(80, 250, 100, 100, 400, 2000), 80);
  // Never below 0 or above what the area can scroll.
  assert.equal(centredScrollOffset(0, 100, 50, 100, 400, 2000), 0);
  assert.equal(centredScrollOffset(1900, 900, 100, 100, 400, 2000), 2000);
  assert.equal(centredScrollOffset(0, 900, 100, 100, 400, 0), 0);
});

test("pageScrollToShow moves the page the least that shows the whole box", async () => {
  const { pageScrollToShow } = await loadZoom();
  assert.equal(pageScrollToShow(100, 500, 700), 0, "already inside");
  assert.equal(pageScrollToShow(0, 700, 700), 0, "exactly the window");
  assert.equal(pageScrollToShow(-300, 100, 700), -300, "above: scroll up until its top is at the window's top");
  assert.equal(pageScrollToShow(450, 850, 700), 150, "below: scroll down until its bottom is at the window's bottom");
  assert.equal(pageScrollToShow(900, 1300, 700), 600);
  assert.equal(pageScrollToShow(200, 1000, 700), 200, "taller than the window: its top goes to the top");
});

test("on the desktop layout the page is scrolled as well until the score area is in the window; never on the iPad or phone", async () => {
  const scrolled = [];
  const window = { innerHeight: 700, scrollBy: (options) => scrolled.push({ ...options }) };
  const { scrollMeasureIntoView } = await loadZoom({ window });
  const calls = [];
  const build = (layout, rect) => {
    const viewport = {
      scrollTop: 0, scrollLeft: 0, clientTop: 0, clientLeft: 0, clientHeight: 400, clientWidth: 300,
      scrollHeight: 2000, scrollWidth: 300,
      getBoundingClientRect: () => rect,
      scrollTo: (options) => calls.push(options),
      closest: (selector) => (selector === "[data-layout]" && layout ? { getAttribute: (name) => (name === "data-layout" ? layout : null) } : null),
    };
    return {
      closest: (selector) => (selector === ".score-viewport" ? viewport : null),
      getBoundingClientRect: () => ({ top: 450, left: 0, height: 100, width: 100 }),
      scrollIntoView: () => assert.fail("scrollIntoView would scroll every ancestor"),
    };
  };

  scrollMeasureIntoView(build("desktop", { top: 900, bottom: 1300 }));
  assert.equal(calls.length, 1, "the score area still scrolls");
  assert.deepEqual(scrolled, [{ top: 600, behavior: "smooth" }], "and the page brings it into the window");

  scrolled.length = 0;
  scrollMeasureIntoView(build("desktop", { top: -250, bottom: 150 }));
  assert.deepEqual(scrolled, [{ top: -250, behavior: "smooth" }], "back up too");

  scrolled.length = 0;
  scrollMeasureIntoView(build("desktop", { top: 80, bottom: 480 }));
  assert.deepEqual(scrolled, [], "already in the window: the page stays where it is");

  for (const layout of ["tablet", "mobile", null]) {
    scrollMeasureIntoView(build(layout, { top: 900, bottom: 1300 }));
    assert.deepEqual(scrolled, [], `the ${layout ?? "unmarked"} layout never scrolls the page`);
  }
});

test("scrollMeasureIntoView scrolls the .score-viewport itself, sideways only when zoomed, and never the measure's other ancestors", async () => {
  const { scrollMeasureIntoView } = await loadZoom();
  const calls = [];
  const viewport = {
    scrollTop: 100, scrollLeft: 40, clientTop: 0, clientLeft: 0, clientHeight: 400, clientWidth: 300,
    scrollHeight: 2000, scrollWidth: 900,
    getBoundingClientRect: () => ({ top: 50, left: 0 }),
    scrollTo: (options) => calls.push(options),
  };
  const target = {
    closest: (selector) => (selector === ".score-viewport" ? viewport : null),
    getBoundingClientRect: () => ({ top: 450, left: 600, height: 100, width: 100 }),
    scrollIntoView: () => assert.fail("scrollIntoView would scroll the workspace too"),
  };
  scrollMeasureIntoView(target, 150);
  // Vertical: 100 + (450 - 50) - (400 - 100) / 2 = 350; horizontal: 40 + 600 - 100 = 540, within 0..600.
  assert.deepEqual({ ...calls.pop() }, { top: 350, left: 540, behavior: "smooth" });
  // At 100% (or no zoom given) the sideways position is left alone.
  scrollMeasureIntoView(target, 100);
  assert.deepEqual({ ...calls.pop() }, { top: 350, left: 40, behavior: "smooth" });
  scrollMeasureIntoView(target);
  assert.deepEqual({ ...calls.pop() }, { top: 350, left: 40, behavior: "smooth" });
  // Without a score area (any other host) it falls back to the element's own scrollIntoView.
  const scrolled = [];
  scrollMeasureIntoView({ scrollIntoView: (options) => scrolled.push(options) }, 125);
  assert.deepEqual(scrolled.map((options) => ({ ...options })), [{ block: "center", behavior: "smooth", inline: "center" }]);
});


test("scrollMeasureIntoView forwards behavior instant to viewport, desktop window, and fallback scrollIntoView", async () => {
  const winScrolled = [];
  const window = { innerHeight: 700, scrollBy: (options) => winScrolled.push({ ...options }) };
  const { scrollMeasureIntoView } = await loadZoom({ window });
  const calls = [];
  const viewport = {
    scrollTop: 100, scrollLeft: 40, clientTop: 0, clientLeft: 0, clientHeight: 400, clientWidth: 300,
    scrollHeight: 2000, scrollWidth: 900,
    getBoundingClientRect: () => ({ top: 900, bottom: 1300, left: 0 }),
    scrollTo: (options) => calls.push({ ...options }),
    closest: (selector) => (selector === "[data-layout]" ? { getAttribute: () => "desktop" } : null),
  };
  const target = {
    closest: (selector) => (selector === ".score-viewport" ? viewport : null),
    getBoundingClientRect: () => ({ top: 1300, left: 600, height: 100, width: 100 }),
  };
  scrollMeasureIntoView(target, 150, "instant");
  assert.equal(calls.pop().behavior, "instant");
  assert.deepEqual(winScrolled, [{ top: 600, behavior: "instant" }]);

  const fallback = [];
  scrollMeasureIntoView({ scrollIntoView: (options) => fallback.push({ ...options }) }, 125, "instant");
  assert.deepEqual(fallback, [{ block: "center", behavior: "instant", inline: "center" }]);
});
