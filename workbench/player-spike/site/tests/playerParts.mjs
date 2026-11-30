import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

/**
 * The stateless pieces PracticePlayer is split into, in dependency order.
 * PracticePlayer owns all their state, so the vm harnesses compile the real
 * modules and expand them in place (see jsxRuntime's `inline` set): the tree a
 * test inspects is then the same one PracticePlayer rendered before the split.
 */
export const playerPartFiles = [
  "formatTime.ts",
  "drawer.ts",
  "scoreZoom.ts",
  "PlayerTopBar.tsx",
  "PlayerBarControls.tsx",
  "DrawerTabs.tsx",
  "PracticeScorePanel.tsx",
  "ScoreToolbar.tsx",
  "LocalTransportCard.tsx",
  "TempoCard.tsx",
  "MixCard.tsx",
  "LoopCard.tsx",
  "YouTubeSection.tsx",
];

const appUrl = (file) => new URL(`../app/${file}`, import.meta.url);

/**
 * Compile the split pieces into `context` and add them to `modules` under the
 * specifiers PracticePlayer imports ("./PlayerTopBar"). Their own imports resolve
 * through the same map, so they see the harness's fakes (ThemeSwitch, YouTubePlayer).
 * Every exported component goes into `inline`.
 */
export async function linkPlayerParts(context, modules, inline) {
  for (const file of playerPartFiles) {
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
    for (const value of Object.values(mod.namespace)) {
      if (typeof value === "function" && /^[A-Z]/.test(value.name)) inline.add(value);
    }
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
