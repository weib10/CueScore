import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { playerPartFiles } from "./playerParts.mjs";

// PracticePlayer owns every piece of state; the components it is split into only
// render props. That keeps the element tree identical whatever the layout (nothing
// remounts on rotation) and lets the vm harnesses expand them in place. The one hook
// they may use reads the playhead, which moves on every frame (see playheadBeat.ts).
test("the pieces PracticePlayer is split into hold no state and use no hook but the playhead's", async () => {
  for (const file of playerPartFiles) {
    const source = await readFile(new URL(`../app/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^import\s+(?!type\b)[^;]*from\s+["']react["']/m, `${file} imports values from react`);
    assert.doesNotMatch(source.replaceAll("usePlayheadBeat(", ""), /\buse[A-Z]\w*\s*\(/, `${file} calls a hook`);
    assert.doesNotMatch(source, /^"use client"/m, `${file} needs no client directive`);
  }
});

test("PracticePlayer imports every split piece it renders", async () => {
  const player = await readFile(new URL("../app/PracticePlayer.tsx", import.meta.url), "utf8");
  for (const file of playerPartFiles.filter((name) => name.endsWith(".tsx"))) {
    const name = file.replace(/\.tsx$/, "");
    assert.match(player, new RegExp(`import \\{ ${name}(?:, \\w+)* \\} from "\\./${name}";`), `${name} import`);
    assert.match(player, new RegExp(`<${name}\\b`), `${name} rendered`);
  }
});
