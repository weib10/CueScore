import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const sourceUrl = new URL("../app/useLayoutMode.ts", import.meta.url);

/** useLayoutMode.ts in a vm context; `react` is a stub that records the useSyncExternalStore call. */
async function loadLayoutModule(globals = {}) {
  const javascript = ts.transpileModule(await readFile(sourceUrl, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "useLayoutMode.ts",
  }).outputText;
  const context = vm.createContext({ ...globals });
  const storeCalls = [];
  const react = new vm.SyntheticModule(["useSyncExternalStore"], function initialize() {
    this.setExport("useSyncExternalStore", (subscribe, getSnapshot, getServerSnapshot) => {
      storeCalls.push({ subscribe, getSnapshot, getServerSnapshot });
      return getSnapshot();
    });
  }, { context });
  const mod = new vm.SourceTextModule(javascript, { context, identifier: sourceUrl.href });
  await mod.link((specifier) => {
    if (specifier === "react") return react;
    throw new Error(`Unexpected import in useLayoutMode.ts: ${specifier}`);
  });
  await mod.evaluate();
  return { layout: mod.namespace, storeCalls };
}

/**
 * A window whose matchMedia answers the two queries from a width and a pointer
 * type, and whose lists fire "change" only when their own answer flips, as real
 * MediaQueryLists do.
 */
function fakeMediaWindow(width, coarse) {
  const state = { width, coarse };
  const lists = [];
  const evaluate = (query) => {
    if (query === "(pointer: coarse)") return state.coarse;
    if (query === "(max-width: 700px)") return state.width <= 700;
    throw new Error(`unexpected media query ${query}`);
  };
  const win = {
    lists,
    matchMedia(query) {
      const listeners = new Set();
      const list = {
        media: query,
        get matches() { return evaluate(query); },
        addEventListener(type, listener) { assert.equal(type, "change"); listeners.add(listener); },
        removeEventListener(type, listener) { assert.equal(type, "change"); listeners.delete(listener); },
        listeners,
      };
      lists.push(list);
      return list;
    },
    set(next) {
      const before = lists.map((list) => list.matches);
      Object.assign(state, next);
      lists.forEach((list, index) => {
        if (list.matches !== before[index]) for (const listener of [...list.listeners]) listener({ matches: list.matches });
      });
    },
  };
  return win;
}

test("layout rule: width <= 700 is mobile, a wider coarse pointer is tablet, anything else is desktop", async () => {
  const { layout } = await loadLayoutModule();
  assert.equal(layout.layoutModeFor(false, false), "desktop");
  assert.equal(layout.layoutModeFor(true, false), "tablet");
  assert.equal(layout.layoutModeFor(true, true), "mobile");
  assert.equal(layout.layoutModeFor(false, true), "mobile");
  assert.equal(layout.NARROW_QUERY, "(max-width: 700px)");
  assert.equal(layout.COARSE_POINTER_QUERY, "(pointer: coarse)");
});

test("readLayoutMode answers for the Playwright viewports and the 700px boundary", async () => {
  const { layout } = await loadLayoutModule();
  const cases = [
    [1440, false, "desktop"], // desktop
    [1180, true, "tablet"], // iPad landscape
    [820, true, "tablet"], // iPad portrait
    [390, true, "mobile"], // phone
    [701, true, "tablet"],
    [700, true, "mobile"],
    [701, false, "desktop"],
    [700, false, "mobile"],
  ];
  for (const [width, coarse, expected] of cases) {
    assert.equal(layout.readLayoutMode(fakeMediaWindow(width, coarse)), expected, `${width}px, coarse=${coarse}`);
  }
  assert.equal(layout.readLayoutMode(null), "desktop", "no matchMedia");
});

test("without a window (server render) the layout is desktop and subscribing does nothing", async () => {
  const { layout, storeCalls } = await loadLayoutModule();
  assert.equal(layout.readLayoutMode(), "desktop");
  const unsubscribe = layout.subscribeLayoutMode(() => assert.fail("no change can fire"));
  unsubscribe();
  assert.equal(layout.useLayoutMode(), "desktop");
  assert.equal(storeCalls[0].getServerSnapshot(), "desktop");
});

test("subscribeLayoutMode listens to both media queries and unsubscribes from both", async () => {
  const { layout } = await loadLayoutModule();
  const win = fakeMediaWindow(1180, true);
  let changes = 0;
  const unsubscribe = layout.subscribeLayoutMode(() => { changes += 1; }, win);
  assert.deepEqual(win.lists.map((list) => list.media).sort(), ["(max-width: 700px)", "(pointer: coarse)"]);
  assert.ok(win.lists.every((list) => list.listeners.size === 1));

  win.set({ width: 820 }); // iPad rotation: neither answer flips
  assert.equal(changes, 0);
  win.set({ width: 390 });
  assert.equal(changes, 1);
  assert.equal(layout.readLayoutMode(win), "mobile");
  win.set({ coarse: false });
  assert.equal(changes, 2);

  unsubscribe();
  assert.ok(win.lists.every((list) => list.listeners.size === 0));
  win.set({ width: 1440 });
  assert.equal(changes, 2);
});

test("useLayoutMode reads the window through useSyncExternalStore and follows its changes", async () => {
  const win = fakeMediaWindow(1440, false);
  const { layout, storeCalls } = await loadLayoutModule({ window: win });
  assert.equal(layout.useLayoutMode(), "desktop");
  assert.equal(storeCalls.length, 1);
  const { subscribe, getSnapshot, getServerSnapshot } = storeCalls[0];
  assert.equal(getServerSnapshot(), "desktop");

  let notified = 0;
  const unsubscribe = subscribe(() => { notified += 1; });
  win.set({ coarse: true });
  assert.equal(notified, 1);
  assert.equal(getSnapshot(), "tablet");
  win.set({ width: 600 });
  assert.equal(notified, 2);
  assert.equal(getSnapshot(), "mobile");
  unsubscribe();
  assert.ok(win.lists.every((list) => list.listeners.size === 0));
});
