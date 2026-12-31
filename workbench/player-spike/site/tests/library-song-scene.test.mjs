import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { findElement, jsxRuntime } from "./hookRuntime.mjs";

const sceneUrl = new URL("../../portable-src/LibrarySongScene.tsx", import.meta.url);

async function loadSceneModule() {
  const source = await readFile(sceneUrl, "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "LibrarySongScene.tsx",
  }).outputText;
  const context = vm.createContext({ Math, Object, Array, Set });
  const runtime = jsxRuntime();
  const jsxMod = new vm.SyntheticModule(Object.keys(runtime), function init() {
    for (const [name, value] of Object.entries(runtime)) this.setExport(name, value);
  }, { context });
  const mod = new vm.SourceTextModule(javascript, { context, identifier: sceneUrl.href });
  await mod.link((specifier) => {
    if (specifier === "react/jsx-runtime") return jsxMod;
    throw new Error(`Unexpected import: ${specifier}`);
  });
  await mod.evaluate();
  return mod.namespace;
}

test("unseen openingUrl renders lazy/async, then eager/sync after onLoad on remount", async () => {
  const { LibrarySongScene } = await loadSceneModule();
  const urlV1 = "/api/songs/s1/opening?v=1";
  const urlV2 = "/api/songs/s1/opening?v=2";

  const first = LibrarySongScene({ place: 0, openingUrl: urlV1 });
  const firstImg = findElement(first, (el) => el.type === "img");
  assert.ok(firstImg);
  assert.equal(firstImg.props.src, urlV1);
  assert.equal(firstImg.props.loading, "lazy");
  assert.equal(firstImg.props.decoding, "async");

  // Simulate browser finishing the load.
  firstImg.props.onLoad();

  // Simulate returning from the player (fresh render/mount with same URL).
  const second = LibrarySongScene({ place: 0, openingUrl: urlV1 });
  const secondImg = findElement(second, (el) => el.type === "img");
  assert.ok(secondImg);
  assert.equal(secondImg.props.loading, "eager");
  assert.equal(secondImg.props.decoding, "sync");

  // A new versioned URL must not hit the old cache entry.
  const updated = LibrarySongScene({ place: 0, openingUrl: urlV2 });
  const updatedImg = findElement(updated, (el) => el.type === "img");
  assert.ok(updatedImg);
  assert.equal(updatedImg.props.loading, "lazy");
  assert.equal(updatedImg.props.decoding, "async");
});

test("ref callback records already-complete images and ignores incomplete or null refs", async () => {
  const { LibrarySongScene } = await loadSceneModule();
  const url = "/api/songs/s2/opening?v=1";

  const tree = LibrarySongScene({ place: 1, openingUrl: url });
  const img = findElement(tree, (el) => el.type === "img");
  assert.ok(img);
  assert.equal(img.props.loading, "lazy");
  assert.equal(img.props.decoding, "async");

  // Unmount (null) and broken/incomplete images must not mark the URL loaded.
  img.props.ref(null);
  img.props.ref({ complete: false, naturalWidth: 1000 });
  img.props.ref({ complete: true, naturalWidth: 0 });
  const stillLazy = findElement(LibrarySongScene({ place: 1, openingUrl: url }), (el) => el.type === "img");
  assert.equal(stillLazy.props.loading, "lazy");
  assert.equal(stillLazy.props.decoding, "async");

  // Already decoded image in cache is recorded immediately.
  img.props.ref({ complete: true, naturalWidth: 1000 });
  const eager = findElement(LibrarySongScene({ place: 1, openingUrl: url }), (el) => el.type === "img");
  assert.equal(eager.props.loading, "eager");
  assert.equal(eager.props.decoding, "sync");
});

test("onError hides the broken image and does not leave the URL marked loaded", async () => {
  const { LibrarySongScene } = await loadSceneModule();
  const url = "/api/songs/s3/opening?v=broken";

  const first = findElement(LibrarySongScene({ place: 2, openingUrl: url }), (el) => el.type === "img");
  assert.ok(first);
  first.props.onLoad();

  const second = findElement(LibrarySongScene({ place: 2, openingUrl: url }), (el) => el.type === "img");
  assert.equal(second.props.loading, "eager");

  const fakeImg = { style: { visibility: "" } };
  second.props.onError({ currentTarget: fakeImg });
  assert.equal(fakeImg.style.visibility, "hidden");

  const afterError = findElement(LibrarySongScene({ place: 2, openingUrl: url }), (el) => el.type === "img");
  assert.equal(afterError.props.loading, "lazy");
  assert.equal(afterError.props.decoding, "async");
});

test("null openingUrl renders no notes layer or image", async () => {
  const { LibrarySongScene } = await loadSceneModule();
  const tree = LibrarySongScene({ place: 3, openingUrl: null });
  assert.equal(findElement(tree, (el) => el.props?.className === "song-scene-notes"), null);
  assert.equal(findElement(tree, (el) => el.type === "img"), null);
});
