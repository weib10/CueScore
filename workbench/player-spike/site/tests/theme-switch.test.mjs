import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../app/ThemeSwitch.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});
const portableHtml = readFileSync(new URL("../../portable-src/index.html", import.meta.url), "utf8");

function browser({ systemDark = false, saved, blockedStorage = false } = {}) {
  const media = new EventTarget();
  media.matches = systemDark;
  const window = new EventTarget();
  const document = { documentElement: { dataset: {} } };
  window.matchMedia = (query) => {
    assert.equal(query, "(prefers-color-scheme: dark)");
    return media;
  };
  window.localStorage = {
    getItem(key) {
      assert.equal(key, "cuescore-theme");
      if (blockedStorage) throw new Error("Storage unavailable");
      return saved;
    },
    setItem(key, value) {
      assert.equal(key, "cuescore-theme");
      if (blockedStorage) throw new Error("Storage unavailable");
      saved = value;
    },
  };
  const exports = {};
  let unsubscribe;
  const context = vm.createContext({
    window, document, Event, exports,
    require(name) {
      if (name === "react") {
        return {
          useSyncExternalStore(subscribe, snapshot) {
            unsubscribe ??= subscribe(() => {});
            return snapshot();
          },
        };
      }
      assert.equal(name, "react/jsx-runtime");
      const element = (_, props) => props;
      return { jsx: element, jsxs: element };
    },
  });
  return {
    theme: () => document.documentElement.dataset.theme,
    saved: () => saved,
    openSwitch() {
      vm.runInContext(outputText, context);
      return exports.ThemeSwitch;
    },
    runBootScript(script) {
      vm.runInContext(script, context);
    },
    setSystemDark(dark) {
      media.matches = dark;
      media.dispatchEvent(new Event("change"));
    },
  };
}

test("the switch follows system appearance until the user chooses a theme", () => {
  const page = browser({ systemDark: true });
  const render = page.openSwitch();
  assert.equal(render()["aria-checked"], true);
  page.setSystemDark(false);
  assert.equal(page.theme(), "light");
  const control = render();
  assert.equal(control["aria-checked"], false);
  control.onClick();
  assert.equal(page.saved(), "dark");
  page.setSystemDark(false);
  assert.equal(render()["aria-checked"], true);
});

test("a stored theme wins over the system on reload", () => {
  const page = browser({ systemDark: true, saved: "light" });
  const render = page.openSwitch();
  assert.equal(render()["aria-checked"], false);
  assert.equal(page.theme(), "light");
});

test("unavailable storage leaves the switch usable for this page", () => {
  const page = browser({ systemDark: true, blockedStorage: true });
  const render = page.openSwitch();
  const control = render();
  assert.equal(control["aria-checked"], true);
  assert.equal(page.theme(), "dark");
  control.onClick();
  assert.equal(render()["aria-checked"], false);
  assert.equal(page.theme(), "light");
});

test("the portable entry sets the theme before loading the stylesheet", () => {
  const beforeStylesheet = portableHtml.split('<link rel="stylesheet"', 1)[0];
  const script = beforeStylesheet.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "expected a synchronous script before the stylesheet");
  const saved = browser({ systemDark: true, saved: "light" });
  saved.runBootScript(script);
  assert.equal(saved.theme(), "light");
  const blocked = browser({ systemDark: true, blockedStorage: true });
  blocked.runBootScript(script);
  assert.equal(blocked.theme(), "dark");
});
