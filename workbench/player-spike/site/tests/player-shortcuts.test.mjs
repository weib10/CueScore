import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

/** A module of site/app in a vm context; `react` is an inert stub (the pure functions never call it). */
async function loadModule(file, globals = {}) {
  const url = new URL(`../app/${file}`, import.meta.url);
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
  const context = vm.createContext({ ...globals });
  const react = new vm.SyntheticModule(
    ["useCallback", "useEffect", "useRef", "useState", "useSyncExternalStore"],
    function initialize() {
      for (const name of ["useCallback", "useEffect", "useRef", "useState", "useSyncExternalStore"]) this.setExport(name, () => undefined);
    },
    { context },
  );
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link((specifier) => {
    if (specifier === "react") return react;
    throw new Error(`Unexpected import in ${file}: ${specifier}`);
  });
  await mod.evaluate();
  return mod.namespace;
}

const shortcuts = await loadModule("playerShortcuts.ts");
const free = { blocked: false, helpOpen: false, metronomeVisible: false };
const press = (key, extra = {}) => ({ key, code: "", target: {}, ...extra });
const decide = (event, context = free) => shortcuts.decideKey(event, context);
const action = (event, context = free) => {
  const decision = decide(event, context);
  return decision?.type === "action" ? decision.action : decision?.type ?? null;
};

test("every key of the desktop key map has its action", () => {
  const expected = new Map([
    [{ key: " ", code: "Space" }, "togglePlay"],
    [{ key: "ArrowLeft", code: "ArrowLeft" }, "prevMeasure"],
    [{ key: "ArrowRight", code: "ArrowRight" }, "nextMeasure"],
    [{ key: "PageUp", code: "PageUp" }, "prevPage"],
    [{ key: "PageDown", code: "PageDown" }, "nextPage"],
    [{ key: "Home" }, "restart"],
    [{ key: "a" }, "setA"],
    [{ key: "b" }, "setB"],
    [{ key: "c" }, "clearLoop"],
    [{ key: "-" }, "bpmDown"],
    [{ key: "=" }, "bpmUp"],
    [{ key: "0" }, "bpmReset"],
    [{ key: "m" }, "toggleBeat"],
    [{ key: "\\" }, "toggleColumn"],
    [{ key: "?", shiftKey: true }, "showHelp"],
  ]);
  for (const [event, name] of expected) assert.equal(action(press(event.key, event)), name, JSON.stringify(event));
  // ArrowUp/ArrowDown only turn pages in whole-page mode.
  assert.equal(action(press("ArrowUp", { code: "ArrowUp" }), { ...free, displayMode: "page" }), "prevPage");
  assert.equal(action(press("ArrowDown", { code: "ArrowDown" }), { ...free, displayMode: "page" }), "nextPage");
  assert.equal(action(press("ArrowUp", { code: "ArrowUp" }), { ...free, displayMode: "continuous" }), null);
  assert.equal(action(press("ArrowDown", { code: "ArrowDown" }), { ...free, displayMode: "continuous" }), null);
  assert.equal(action(press("PageUp", { code: "PageUp" }), { ...free, displayMode: "continuous" }), "prevPage");
  assert.equal(action(press("PageDown", { code: "PageDown" }), { ...free, displayMode: "continuous" }), "nextPage");
});

test("letters work in either case, and + and the numpad keys stand for BPM", () => {
  for (const [lower, name] of [["a", "setA"], ["b", "setB"], ["c", "clearLoop"], ["m", "toggleBeat"]]) {
    assert.equal(action(press(lower)), name);
    assert.equal(action(press(lower.toUpperCase(), { shiftKey: true })), name, `${lower.toUpperCase()} with Shift or Caps Lock`);
  }
  assert.equal(action(press("+", { shiftKey: true })), "bpmUp", "Shift+= types +");
  assert.equal(action({ key: "+", code: "NumpadAdd", target: {} }), "bpmUp");
  assert.equal(action({ key: "-", code: "NumpadSubtract", target: {} }), "bpmDown");
  assert.equal(action({ key: "", code: "NumpadSubtract", target: {} }), "bpmDown");
});

test("other keys do nothing", () => {
  for (const key of ["d", "z", "1", "9", "Enter", "Tab", "Shift", "ArrowUp", "ArrowDown", "End", "/", "ä"]) {
    assert.equal(action(press(key)), null, key);
  }
});

test("Meta, Ctrl and Alt combinations are left to the browser", () => {
  for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
    for (const key of [" ", "a", "-", "=", "0", "ArrowLeft", "Escape", "?"]) {
      assert.equal(decide(press(key, { [modifier]: true })), null, `${modifier} + ${key}`);
    }
  }
});

test("typing targets keep their keys: inputs, text areas, selects and editable content", () => {
  for (const tagName of ["INPUT", "input", "TEXTAREA", "SELECT"]) {
    for (const key of [" ", "a", "c", "-", "\\", "?", "ArrowLeft", "ArrowRight", "Home"]) {
      assert.equal(action(press(key, { target: { tagName } })), null, `${tagName} ${key}`);
    }
  }
  // A range input is an INPUT: the arrows and Space stay with it, whatever its type.
  for (const key of [" ", "ArrowLeft", "ArrowRight", "a"]) {
    assert.equal(action(press(key, { target: { tagName: "INPUT", type: "range" } })), null, `range ${key}`);
  }
  assert.equal(action(press("a", { target: { tagName: "DIV", isContentEditable: true } })), null);
  assert.equal(action(press("a", { target: { tagName: "DIV" } })), "setA", "a plain element does not block");
  assert.equal(action(press("a", { target: { tagName: "A" } })), "setA");
  assert.equal(action(press("a", { target: null })), "setA", "a key with no target (the document) still works");
});

test("a focused button (it keeps the focus after a mouse click) keeps only Space and Enter; every other shortcut works", () => {
  const button = { tagName: "BUTTON" };
  for (const tagName of ["BUTTON", "button"]) {
    assert.equal(action({ key: " ", code: "Space", target: { tagName } }), null, "Space is the button's own");
    assert.equal(action({ key: "Enter", code: "Enter", target: { tagName } }), null, "Enter is the button's own");
  }
  const expected = new Map([
    ["a", "setA"], ["A", "setA"], ["b", "setB"], ["c", "clearLoop"], ["m", "toggleBeat"], ["Home", "restart"],
    ["-", "bpmDown"], ["=", "bpmUp"], ["+", "bpmUp"], ["0", "bpmReset"], ["\\", "toggleColumn"], ["?", "showHelp"],
    ["ArrowLeft", "prevMeasure"], ["ArrowRight", "nextMeasure"],
  ]);
  for (const [key, name] of expected) assert.equal(action(press(key, { target: button })), name, `button + ${key}`);
  assert.equal(action({ key: "", code: "NumpadAdd", target: button }), "bpmUp");
  assert.equal(action(press("a", { target: button, repeat: true })), null, "single-press keys still fire once");
});

test("the arrows on a drawer tab move between tabs, so the measure does not step as well", () => {
  const tab = { tagName: "BUTTON", closest: (selector) => (selector === '[role="tablist"]' ? {} : null) };
  assert.equal(action(press("ArrowLeft", { target: tab })), null);
  assert.equal(action(press("ArrowRight", { code: "ArrowRight", target: tab })), null);
  assert.equal(action(press("a", { target: tab })), "setA", "letters still work on a tab");
  const plain = { tagName: "BUTTON", closest: () => null };
  assert.equal(action(press("ArrowRight", { target: plain })), "nextMeasure");
});

test("the total-score dialog owns the keyboard, Escape included", () => {
  const blocked = { ...free, blocked: true };
  for (const key of [" ", "a", "ArrowRight", "Escape", "?"]) assert.equal(decide(press(key), blocked), null, key);
});

test("Escape is reported whatever has the focus, so the open panel can close", () => {
  // The decision comes from another vm realm, so compare the field rather than deep-equal the object.
  assert.equal(decide(press("Escape"))?.type, "escape");
  assert.equal(decide(press("Escape", { target: { tagName: "INPUT" } }))?.type, "escape");
  assert.equal(decide(press("Escape", { target: { tagName: "BUTTON" } }), { ...free, helpOpen: true })?.type, "escape");
});

test("with the help open only ? (to close it) and Escape act", () => {
  const help = { ...free, helpOpen: true };
  for (const key of [" ", "a", "b", "c", "-", "=", "0", "m", "\\", "Home", "ArrowLeft", "ArrowRight"]) {
    assert.equal(decide(press(key), help), null, key);
  }
  assert.equal(action(press("?"), help), "showHelp");
  // The focused close button must not swallow the ? that closes the help.
  assert.equal(action(press("?", { target: { tagName: "BUTTON" } }), help), "showHelp");
  assert.equal(decide(press("?", { repeat: true }), help), null, "a held ? does not flicker the help");
});

test("keys typed inside the independent metronome stay with it", () => {
  const inside = { closest: (selector) => (selector === ".independent-metronome" ? {} : null) };
  const outside = { closest: () => null };
  const metronome = { ...free, metronomeVisible: true };
  assert.equal(action(press(" ", { target: inside }), metronome), null);
  assert.equal(action(press(" ", { target: outside }), metronome), "togglePlay");
  assert.equal(action(press(" ", { target: inside }), free), "togglePlay", "only while the metronome is open");
});

test("held keys: steps repeat, toggles fire once", () => {
  for (const key of [" ", "ArrowLeft", "ArrowRight", "-", "="]) {
    assert.notEqual(action(press(key, { repeat: true })), null, `${key} repeats`);
  }
  for (const key of ["a", "b", "c", "m", "\\", "?", "0", "Home", "PageUp", "PageDown"]) {
    assert.equal(action(press(key, { repeat: true })), null, `${key} fires once`);
  }
  for (const key of ["ArrowUp", "ArrowDown"]) {
    assert.equal(action(press(key, { repeat: true }), { ...free, displayMode: "page" }), null, `${key} fires once in page mode`);
  }
});

test("the saved column state defaults to expanded and survives broken storage", async () => {
  const { readColumnCollapsed, writeColumnCollapsed, COLUMN_COLLAPSED_KEY, WIDE_DESKTOP_QUERY } = await loadModule("useColumnCollapse.ts");
  const stored = new Map();
  const storage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) };
  assert.equal(readColumnCollapsed(storage), false, "nothing saved");
  writeColumnCollapsed(true, storage);
  assert.equal(stored.get(COLUMN_COLLAPSED_KEY), "1");
  assert.equal(readColumnCollapsed(storage), true);
  writeColumnCollapsed(false, storage);
  assert.equal(readColumnCollapsed(storage), false);
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); } };
  assert.equal(readColumnCollapsed(broken), false);
  assert.doesNotThrow(() => writeColumnCollapsed(true, broken));
  assert.equal(readColumnCollapsed(null), false);
  assert.equal(WIDE_DESKTOP_QUERY, "not all and (max-width: 900px)", "the complement of the stylesheet's stacking breakpoint");
});

test("the help table lists every action of the key map, in the wireframe's words", async () => {
  const source = await readFile(new URL("../app/ShortcutHelp.tsx", import.meta.url), "utf8");
  for (const text of [
    "空白鍵", "播放／暫停", "上一小節／下一小節", "PageUp", "PageDown", "上一頁／下一頁", "回開頭", "設起點", "設終點", "清除循環", "BPM 減一／加一",
    "回原速", "跟譜打拍", "收合右側欄", "快捷鍵說明", "在輸入框打字時不作用",
  ]) assert.ok(source.includes(text), text);
});
