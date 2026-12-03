import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

// Whole page (整頁) or fit width (符合寬度): the person's choice per song, else the screen's default.

async function compile(file, link = () => { throw new Error(`${file} must not import anything at run time`); }, globals = {}) {
  const url = new URL(`../app/${file}`, import.meta.url);
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
  const context = vm.createContext({ ...globals });
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link((specifier) => link(specifier, context));
  await mod.evaluate();
  return mod.namespace;
}

const loadFit = () => compile("scoreFit.ts");

test("without a choice only the iPad layout held sideways fits the width", async () => {
  const { defaultDisplayMode, effectiveDisplayMode } = await loadFit();
  assert.equal(defaultDisplayMode("tablet", true), "continuous");
  assert.equal(defaultDisplayMode("tablet", false), "page");
  assert.equal(defaultDisplayMode("mobile", false), "page");
  assert.equal(defaultDisplayMode("mobile", true), "page");
  assert.equal(defaultDisplayMode("desktop", true), "page");
  assert.equal(effectiveDisplayMode(null, "tablet", true), "continuous");
  assert.equal(effectiveDisplayMode(null, "tablet", false), "page");
});

test("a choice wins over the default in every layout and orientation", async () => {
  const { effectiveDisplayMode } = await loadFit();
  for (const layout of ["desktop", "tablet", "mobile"]) {
    for (const landscape of [true, false]) {
      assert.equal(effectiveDisplayMode("page", layout, landscape), "page", `${layout} ${landscape}`);
      assert.equal(effectiveDisplayMode("continuous", layout, landscape), "continuous", `${layout} ${landscape}`);
    }
  }
});

test("a version 6 record holds the choice itself, or null for none", async () => {
  const { storedDisplayModeChoice, practiceSettingsVersion } = await loadFit();
  assert.equal(practiceSettingsVersion, 6);
  assert.equal(storedDisplayModeChoice({ version: 6, displayMode: "page" }), "page");
  assert.equal(storedDisplayModeChoice({ version: 6, displayMode: "continuous" }), "continuous");
  assert.equal(storedDisplayModeChoice({ version: 6, displayMode: null }), null);
  assert.equal(storedDisplayModeChoice({ version: 6 }), null);
  assert.equal(storedDisplayModeChoice({ version: 7, displayMode: "page" }), "page");
  assert.equal(storedDisplayModeChoice({ version: 6, displayMode: "sideways" }), null);
});

test("an older record's page is not a choice (every save wrote it), but its continuous is", async () => {
  const { storedDisplayModeChoice } = await loadFit();
  // A BPM change in an older build saved displayMode: "page" for a song nobody switched: the iPad default must still apply.
  assert.equal(storedDisplayModeChoice({ version: 5, speed: .8, playbackBpm: 64, displayMode: "page" }), null);
  assert.equal(storedDisplayModeChoice({ version: 5, displayMode: "continuous" }), "continuous");
  assert.equal(storedDisplayModeChoice({ displayMode: "continuous" }), "continuous");
  assert.equal(storedDisplayModeChoice({ displayMode: "page" }), null);
  for (const junk of [null, undefined, "page", 6, []]) assert.equal(storedDisplayModeChoice(junk), null, String(junk));
});

test("useLandscape reads and follows the stylesheet's own orientation query", async () => {
  const listeners = new Set();
  const state = { landscape: true };
  const queries = [];
  const fakeWindow = {
    matchMedia(query) {
      queries.push(query);
      return {
        get matches() { return state.landscape; },
        addEventListener: (type, listener) => listeners.add(listener),
        removeEventListener: (type, listener) => listeners.delete(listener),
      };
    },
  };
  const calls = [];
  const orientation = await compile("useLandscape.ts", (specifier, context) => {
    if (specifier !== "react") throw new Error(`Unexpected import: ${specifier}`);
    return new vm.SyntheticModule(["useSyncExternalStore"], function initialize() {
      this.setExport("useSyncExternalStore", (subscribe, getSnapshot, getServerSnapshot) => {
        calls.push({ subscribe, getSnapshot, getServerSnapshot });
        return getSnapshot();
      });
    }, { context });
  }, { window: fakeWindow });
  const css = await readFile(new URL("../app/styles/touch.css", import.meta.url), "utf8");
  assert.ok(css.includes(`@media ${orientation.LANDSCAPE_QUERY}`), "touch.css lays the iPad out by the same query");

  assert.equal(orientation.useLandscape(), true);
  assert.equal(calls[0].getServerSnapshot(), false, "a server render counts as upright");
  state.landscape = false;
  assert.equal(orientation.readLandscape(fakeWindow), false);
  let changes = 0;
  const unsubscribe = orientation.subscribeLandscape(() => { changes += 1; }, fakeWindow);
  for (const listener of listeners) listener();
  assert.equal(changes, 1);
  unsubscribe();
  assert.equal(listeners.size, 0);
  assert.ok(queries.every((query) => query === "(orientation: landscape)"));
  assert.equal(orientation.readLandscape(null), false);
});
