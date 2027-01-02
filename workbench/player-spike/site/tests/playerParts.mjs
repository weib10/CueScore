import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

/**
 * The stateless pieces PracticePlayer is split into, in dependency order.
 * PracticePlayer owns all their state, so the vm harnesses compile the real
 * modules and expand them in place (see jsxRuntime's `inline` set): the tree a
 * test inspects is then the same one PracticePlayer rendered before the split.
 * PlayheadLine and two pieces of LocalTransportCard read the playhead's store (playheadBeat.ts);
 * the harnesses read a store again at every render, so these can be expanded in place too.
 */
export const playerPartFiles = [
  "formatTime.ts",
  "drawer.ts",
  "scoreZoom.ts",
  "scoreFit.ts",
  "playerShortcuts.ts",
  "measureBoxes.ts",
  "measureCompare.ts",
  "heardMeasures.ts",
  "practicePlace.ts",
  "PlayheadLine.tsx",
  "PlayerTopBar.tsx",
  "PlayerBarControls.tsx",
  "ScreenAwakeTip.tsx",
  "DevBuildStamp.tsx",
  "DevComparePanel.tsx",
  "ColumnRail.tsx",
  "DrawerTabs.tsx",
  "PracticeScorePanel.tsx",
  "ScoreHeader.tsx",
  "ScoreViewMenu.tsx",
  "playbackTempo.ts",
  "TempoCard.tsx",
  "TempoPopover.tsx",
  "ScoreToolbar.tsx",
  "LocalTransportCard.tsx",
  "MixCard.tsx",
  "LoopCard.tsx",
  "YouTubeSection.tsx",
];

/**
 * Hooks PracticePlayer calls that the fake React of the harnesses can run for real
 * (they use only useRef and useEffect). They sit after the parts they import.
 */
export const playerHookFiles = ["usePlayerShortcuts.ts", "drawerDrag.ts", "useDrawerDrag.ts"];

const appUrl = (file) => new URL(`../app/${file}`, import.meta.url);

/**
 * Compile the split pieces into `context` and add them to `modules` under the
 * specifiers PracticePlayer imports ("./PlayerTopBar"), after appBrand, the instrument
 * registry, youtubeTypes and the playhead's store (which the pieces and PracticePlayer import). Their own imports resolve
 * through the same map, so they see the harness's fakes (ThemeSwitch, YouTubePlayer).
 * Every exported component goes into `inline`. The hooks in playerHookFiles are compiled
 * the same way (but not inlined); the three a vm cannot run (the column collapse and the
 * orientation need a real window, the help dialog needs a real <dialog>) get inert stand-ins unless
 * the harness already put its own into `modules`.
 */
export async function linkPlayerParts(context, modules, inline) {
  const playbackOrderUrl = new URL("../../portable-src/playbackOrder.ts", import.meta.url);
  const playbackOrderJs = ts.transpileModule(await readFile(playbackOrderUrl, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "playbackOrder.ts",
  }).outputText;
  const playbackOrderMod = new vm.SourceTextModule(playbackOrderJs, { context, identifier: playbackOrderUrl.href });
  await playbackOrderMod.link(() => { throw new Error("playbackOrder.ts must not import anything at run time"); });
  await playbackOrderMod.evaluate();
  modules.set("../../portable-src/playbackOrder", playbackOrderMod);

  for (const file of ["appBrand.tsx", "instruments.ts", "youtubeTypes.ts", "playheadBeat.ts", ...playerPartFiles, ...playerHookFiles]) {
    const url = appUrl(file);
    const javascript = ts.transpileModule(await readFile(url, "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: file,
    }).outputText;
    const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
    await mod.link((specifier) => {
      const dependency = modules.get(specifier);
      if (!dependency) throw new Error(`Unexpected import in ${file}: ${specifier}`);
      return dependency;
    });
    await mod.evaluate();
    modules.set(`./${file.replace(/\.tsx?$/, "")}`, mod);
    if (playerHookFiles.includes(file)) continue;
    for (const value of Object.values(mod.namespace)) {
      if (typeof value === "function" && /^[A-Z]/.test(value.name)) inline.add(value);
    }
  }
  const practiceStatusMod = modules.get("./practiceStatus");
  if (!modules.has("./libraryFilter")) {
    const filterUrl = appUrl("libraryFilter.ts");
    const filterJs = ts.transpileModule(await readFile(filterUrl, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: "libraryFilter.ts",
    }).outputText;
    const filterMod = new vm.SourceTextModule(filterJs, { context, identifier: filterUrl.href });
    await filterMod.link((specifier) => {
      const dependency = specifier === "./practiceStatus" ? practiceStatusMod : modules.get(specifier);
      if (!dependency) throw new Error(`Unexpected import in libraryFilter.ts: ${specifier}`);
      return dependency;
    });
    await filterMod.evaluate();
    modules.set("./libraryFilter", filterMod);
  }
  const standIns = {
    "./useColumnCollapse": { useColumnCollapse: () => ({ collapsible: false, collapsed: false, toggle() {}, collapseRef: { current: null }, expandRef: { current: null } }) },
    // The vm window has no matchMedia: it is taken to be upright (portrait).
    "./useLandscape": { useLandscape: () => false },
    "./ShortcutHelp": { ShortcutHelp: function FakeShortcutHelp() {} },
  };
  for (const [specifier, exports] of Object.entries(standIns)) {
    if (modules.has(specifier)) continue;
    modules.set(specifier, new vm.SyntheticModule(Object.keys(exports), function initialize() {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context }));
  }
}

/** PracticePlayer.tsx and its split pieces as one text, for tests that check the source. */
export async function readPlayerSources() {
  const files = ["PracticePlayer.tsx", ...playerPartFiles];
  return (await Promise.all(files.map((file) => readFile(appUrl(file), "utf8")))).join("\n");
}

/** scoreZoom.ts (it imports nothing at run time) compiled into `context`, for the harnesses that load PdfScore alone. */
export async function compileScoreZoom(context) {
  const url = appUrl("scoreZoom.ts");
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "scoreZoom.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link(() => { throw new Error("scoreZoom.ts must not import anything at run time"); });
  await mod.evaluate();
  return mod;
}

/** pageTurn.ts (it imports nothing at run time) compiled into `context`, for the harnesses that load PdfScore alone. */
export async function compilePageTurn(context) {
  const url = appUrl("pageTurn.ts");
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "pageTurn.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link(() => { throw new Error("pageTurn.ts must not import anything at run time"); });
  await mod.evaluate();
  return mod;
}

/** measureBoxes.ts (it imports nothing at run time) compiled into `context`, for the harnesses that load PdfScore alone. */
export async function compileMeasureBoxes(context) {
  const url = appUrl("measureBoxes.ts");
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "measureBoxes.ts",
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link(() => { throw new Error("measureBoxes.ts must not import anything at run time"); });
  await mod.evaluate();
  return mod;
}
