import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { libraryPartFiles } from "./libraryParts.mjs";

// LibraryApp owns every piece of state; the components it is split into only render
// props. That keeps one element tree whatever the layout (nothing remounts when the
// iPad rotates) and lets the vm harnesses expand them in place.
test("the pieces LibraryApp is split into hold no state and use no hooks", async () => {
  for (const file of libraryPartFiles) {
    const source = await readFile(new URL(`../../portable-src/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^import\s+(?!type\b)[^;]*from\s+["']react["']/m, `${file} imports values from react`);
    assert.doesNotMatch(source, /\buse[A-Z]\w*\s*\(/, `${file} calls a hook`);
    assert.doesNotMatch(source, /^"use client"/m, `${file} needs no client directive`);
  }
});

test("LibraryApp, or another of its pieces, imports and renders every split piece", async () => {
  const library = await readFile(new URL("../../portable-src/LibraryApp.tsx", import.meta.url), "utf8");
  for (const file of libraryPartFiles) {
    const name = file.replace(/\.tsx$/, "");
    const source = await readFile(new URL(`../../portable-src/${file}`, import.meta.url), "utf8");
    const exported = [...source.matchAll(/^export function ([A-Z]\w*)/gm)].map((match) => match[1]);
    assert.ok(exported.length > 0, `${file} exports a component`);
    // Every exported component is rendered by LibraryApp or by another piece.
    const everything = library + (await Promise.all(libraryPartFiles.map((other) => (
      readFile(new URL(`../../portable-src/${other}`, import.meta.url), "utf8")
    )))).join("\n");
    assert.match(everything, new RegExp(`import \\{[^}]+\\} from "\\./${name}";`), `${name} import`);
    for (const component of exported) assert.match(everything, new RegExp(`<${component}\\b`), `${component} rendered`);
  }
});
