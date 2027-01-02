import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

/**
 * The stateless pieces LibraryApp is split into (portable-src), in dependency order.
 * LibraryApp owns all their state, so the vm harnesses compile the real modules and
 * expand them in place (see jsxRuntime's `inline` set): the tree a test inspects is the
 * same one LibraryApp rendered before the split.
 */
export const libraryPartFiles = [
  "LibraryErrorNotice.tsx",
  "LibraryDialogs.tsx",
  "LibraryHeader.tsx",
  "LibraryFolderBar.tsx",
  "LibraryFilterBar.tsx",
  "LibrarySongScene.tsx",
  "LibrarySongCard.tsx",
  "LibrarySongSheet.tsx",
  "LibraryEmptyCard.tsx",
  "LibraryManageFolders.tsx",
  "LibraryToast.tsx",
];

const partUrl = (file) => new URL(`../../portable-src/${file}`, import.meta.url);
const appUrl = (file) => new URL(`../app/${file}`, import.meta.url);

async function compile(url, fileName, context, resolve) {
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName,
  }).outputText;
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link((specifier) => {
    const dependency = resolve(specifier);
    if (!dependency) throw new Error(`Unexpected import in ${fileName}: ${specifier}`);
    return dependency;
  });
  await mod.evaluate();
  return mod;
}

/**
 * Compile site/app/instruments.ts, appBrand.tsx, DevBuildStamp.tsx, libraryFilter.ts and the split pieces into `context`
 * and add them to `modules` under the specifiers LibraryApp imports ("../site/app/libraryFilter",
 * "./LibraryHeader"). `modules` must already hold "../site/app/practiceStatus" and
 * "../site/app/ThemeSwitch" (real or fake); the pieces' own "../site/app/…" imports resolve
 * through the same map, and libraryFilter's "./practiceStatus" and "./instruments" to the same modules.
 * Every exported component goes into `inline`.
 */
export async function linkLibraryParts(context, modules, inline) {
  const instruments = await compile(appUrl("instruments.ts"), "instruments.ts", context, () => undefined);
  modules.set("../site/app/instruments", instruments);
  for (const name of ["appBrand", "DevBuildStamp"]) {
    const shared = await compile(appUrl(`${name}.tsx`), `${name}.tsx`, context, (specifier) => modules.get(specifier));
    modules.set(`../site/app/${name}`, shared);
    for (const value of Object.values(shared.namespace)) {
      if (typeof value === "function" && /^[A-Z]/.test(value.name)) inline.add(value);
    }
  }
  const filter = await compile(appUrl("libraryFilter.ts"), "libraryFilter.ts", context, (specifier) => (
    specifier === "./practiceStatus" || specifier === "./instruments" ? modules.get(`../site/app/${specifier.slice(2)}`) : undefined
  ));
  modules.set("../site/app/libraryFilter", filter);
  modules.set("../site/app/practicePlace", await compile(appUrl("practicePlace.ts"), "practicePlace.ts", context, () => undefined));
  for (const file of libraryPartFiles) {
    const mod = await compile(partUrl(file), file, context, (specifier) => modules.get(specifier));
    modules.set(`./${file.replace(/\.tsx?$/, "")}`, mod);
    for (const value of Object.values(mod.namespace)) {
      if (typeof value === "function" && /^[A-Z]/.test(value.name)) inline.add(value);
    }
  }
}

/** LibraryApp.tsx and its split pieces as one text, for tests that check the source. */
export async function readLibrarySources() {
  const files = [new URL("../../portable-src/LibraryApp.tsx", import.meta.url), ...libraryPartFiles.map(partUrl)];
  return (await Promise.all(files.map((url) => readFile(url, "utf8")))).join("\n");
}
