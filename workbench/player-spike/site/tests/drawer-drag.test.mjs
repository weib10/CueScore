import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const appUrl = (file) => new URL(`../app/${file}`, import.meta.url);

/** drawerDrag.ts (it imports only a type) in a vm context. */
async function loadDrag() {
  const url = appUrl("drawerDrag.ts");
  const javascript = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: "drawerDrag.ts",
  }).outputText;
  const context = vm.createContext({ Math });
  const mod = new vm.SourceTextModule(javascript, { context, identifier: url.href });
  await mod.link(() => { throw new Error("drawerDrag.ts must not import anything at run time"); });
  await mod.evaluate();
  return mod.namespace;
}

test("drawerAxis: the side panel is tablet + landscape, every other touch layout is a bottom sheet, the desktop has none", async () => {
  const { drawerAxis } = await loadDrag();
  assert.equal(drawerAxis("tablet", true), "x");
  assert.equal(drawerAxis("tablet", false), "y");
  assert.equal(drawerAxis("mobile", false), "y");
  assert.equal(drawerAxis("mobile", true), "y");
  assert.equal(drawerAxis("desktop", true), null);
  assert.equal(drawerAxis("desktop", false), null);
});

test("exceedsTapSlop: under 8px in any direction is a tap", async () => {
  const { exceedsTapSlop, TAP_SLOP } = await loadDrag();
  assert.equal(TAP_SLOP, 8);
  assert.equal(exceedsTapSlop(0, 0), false);
  assert.equal(exceedsTapSlop(0, 7.9), false);
  assert.equal(exceedsTapSlop(-7.9, 0), false);
  assert.equal(exceedsTapSlop(5, 5), false);
  assert.equal(exceedsTapSlop(0, 8), true);
  assert.equal(exceedsTapSlop(-8, 0), true);
  assert.equal(exceedsTapSlop(6, 6), true);
});

test("dragOffset: follows the pointer toward closing only, along the drawer's own axis", async () => {
  const { dragOffset } = await loadDrag();
  assert.equal(dragOffset("y", 3, 120, 500), 120);
  assert.equal(dragOffset("x", 120, 3, 400), 120);
  // The other axis does not move it.
  assert.equal(dragOffset("y", 200, 0, 500), 0);
  assert.equal(dragOffset("x", 0, 200, 400), 0);
  // Up and left do nothing.
  assert.equal(dragOffset("y", 0, -90, 500), 0);
  assert.equal(dragOffset("x", -90, 0, 400), 0);
  // No farther than the closed position (the drawer's size plus 40px).
  assert.equal(dragOffset("y", 0, 5000, 500), 540);
});

test("shouldClose: past 25% of the drawer, or 80px with a flick faster than 0.5 px/ms", async () => {
  const { shouldClose, CLOSE_FRACTION, FLICK_MIN_DISTANCE, FLICK_VELOCITY } = await loadDrag();
  assert.equal(CLOSE_FRACTION, 0.25);
  assert.equal(FLICK_MIN_DISTANCE, 80);
  assert.equal(FLICK_VELOCITY, 0.5);
  // By distance, whatever the speed.
  assert.equal(shouldClose(125, 500, 0), true);
  assert.equal(shouldClose(124, 500, 0), false);
  assert.equal(shouldClose(108, 430, 0), true);
  assert.equal(shouldClose(106, 430, 0), false);
  // By flick: far enough and fast enough, both.
  assert.equal(shouldClose(80, 500, 0.51), true);
  assert.equal(shouldClose(80, 500, 0.5), false);
  assert.equal(shouldClose(79, 500, 3), false);
  assert.equal(shouldClose(20, 500, 3), false);
  // A flick away from closing (negative velocity) and no movement never close.
  assert.equal(shouldClose(100, 500, -2), false);
  assert.equal(shouldClose(0, 500, 5), false);
  assert.equal(shouldClose(0, 0, 0), false);
});

test("releaseVelocity: px per ms over the last 100ms, 0 for a pointer that rested before letting go", async () => {
  const { releaseVelocity } = await loadDrag();
  assert.equal(releaseVelocity([]), 0);
  assert.equal(releaseVelocity([{ time: 0, offset: 10 }]), 0);
  // 100px in 50ms.
  assert.equal(releaseVelocity([{ time: 0, offset: 0 }, { time: 25, offset: 40 }, { time: 50, offset: 100 }]), 2);
  // Only the last 100ms count: 300px in the first 100ms are history.
  assert.equal(releaseVelocity([
    { time: 0, offset: 0 }, { time: 100, offset: 300 }, { time: 150, offset: 310 }, { time: 200, offset: 320 },
  ]), 0.2);
  // The release itself is a sample: resting 500ms at the same place is no flick.
  assert.equal(releaseVelocity([{ time: 0, offset: 0 }, { time: 40, offset: 200 }, { time: 540, offset: 200 }]), 0);
  // Two samples at the same instant do not divide by zero.
  assert.equal(releaseVelocity([{ time: 7, offset: 0 }, { time: 7, offset: 50 }]), 0);
});

test("dragTransform: translateY for a sheet, translateX for the side panel", async () => {
  const { dragTransform } = await loadDrag();
  assert.equal(dragTransform("y", 12.5), "translateY(12.5px)");
  assert.equal(dragTransform("x", 80), "translateX(80px)");
});

test("PracticePlayer calls useDrawerDrag once, with the drawer, the layout, its open state and closeDrawer", async () => {
  const player = await readFile(appUrl("PracticePlayer.tsx"), "utf8");
  assert.equal(player.match(/useDrawerDrag\(/g).length, 1);
  assert.match(player, /useDrawerDrag\(\{ drawerRef, layoutMode, open: drawerOpen, onClose: closeDrawer \}\);/);
});

test("the drag zone is only the head on the touch layouts: touch-action none there, not on the scrolling panel", async () => {
  const css = await readFile(appUrl("styles/touch.css"), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /touch-action:\s*none/.test(body));
  assert.equal(rules.length, 1);
  assert.match(rules[0][1].trim(), /^\.practice-app:not\(\[data-layout="desktop"\]\) \.drawer-head$/);
  assert.doesNotMatch(css, /\.control-panel[^{]*\{[^}]*touch-action/);
});
