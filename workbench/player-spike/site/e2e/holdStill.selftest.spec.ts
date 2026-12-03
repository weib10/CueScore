import type { Page } from "@playwright/test";
import { expect, expectHoldsStill, test } from "./fixtures";

// Self-test of expectHoldsStill (holdStill.ts) on a tiny static page, so the helper itself is checked:
// it pairs controls by identity (not by DOM position), looks at every kind of tap target, and notices a
// control that lands under where another one was. Pure DOM, no server needed; one project is enough.

// eslint-disable-next-line no-empty-pattern -- Playwright needs the destructured first argument
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "a check of the helper itself, not of the product: one project is enough");
});

const STYLE = `<style>
  body { margin: 0; font: 12px sans-serif; }
  #c { display: flex; gap: 10px; align-items: flex-start; position: relative; padding: 5px; }
  button, a, input, select, [role=button] { box-sizing: border-box; height: 30px; margin: 0; padding: 0; border: 0; }
  .w40 { width: 40px } .w60 { width: 60px } .w80 { width: 80px }
</style>`;

async function render(page: Page, inner: string): Promise<void> {
  await page.setContent(`${STYLE}<div id="c">${inner}</div>`);
}

/** The failure message of expectHoldsStill, or "" when it passed. */
async function failureOf(run: Promise<void>): Promise<string> {
  try {
    await run;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const insertAt = (page: Page, selector: string, html: string) =>
  page.evaluate(([where, markup]) => document.querySelector(where)!.insertAdjacentHTML("beforebegin", markup), [selector, html]);

test("a control inserted among others: the ones after it are reported by name, with no mix-up of who is who", async ({ page }) => {
  await render(page, '<button class="btn-a w40">A</button><button class="btn-b w60">B</button><button class="btn-c w80">C</button>');
  const message = await failureOf(expectHoldsStill(page.locator("#c"), () => insertAt(page, ".btn-b", '<button class="btn-new w40">N</button>'), {
    message: "inserting a control",
  }));
  // B and C slid right by the new button's width plus the gap; none of them changed size; A did not move.
  expect(message).toMatch(/B \.btn-b \[[^\]]*\]: left \+50/);
  expect(message).toMatch(/C \.btn-c \[[^\]]*\]: left \+50/);
  expect(message).not.toMatch(/width/);
  expect(message).not.toMatch(/A \.btn-a \[/);
  // And the new control sits where B was.
  expect(message).toMatch(/N \.btn-new.*B \.btn-b/);
});

test("a control that appears where another one was is a failure, even when the old one is gone", async ({ page }) => {
  await render(page, '<button class="btn-x w60">X</button><button class="btn-y w60">Y</button>');
  const swap = () => page.evaluate(() => {
    document.querySelector(".btn-y")!.outerHTML = '<button class="btn-z w60">Z</button>';
  });
  const message = await failureOf(expectHoldsStill(page.locator("#c"), swap, { message: "swapping Y for Z", allowDisappear: true }));
  expect(message).toMatch(/Z \.btn-z.*Y \.btn-y/);
  expect(message).toMatch(/lands? on/);
});

test("a control that appears on top of one that stays is a failure", async ({ page }) => {
  await render(page, '<button class="btn-x w60">X</button>');
  const cover = () => page.evaluate(() => {
    document.querySelector("#c")!.insertAdjacentHTML("beforeend", '<button class="btn-over w40" style="position:absolute;left:10px;top:5px">O</button>');
  });
  const message = await failureOf(expectHoldsStill(page.locator("#c"), cover, { message: "covering X" }));
  expect(message).toMatch(/O \.btn-over.*X \.btn-x/);
});

test("a control that appears somewhere free, with nothing moved, passes", async ({ page }) => {
  await render(page, '<button class="btn-x w60">X</button>');
  const add = () => page.evaluate(() => {
    document.querySelector("#c")!.insertAdjacentHTML("beforeend", '<button class="btn-far w40" style="margin-left:100px">F</button>');
  });
  expect(await failureOf(expectHoldsStill(page.locator("#c"), add, { message: "adding a far control" }))).toBe("");
});

test("a state change that moves nothing passes, however the labels and state classes change", async ({ page }) => {
  await render(page, '<button class="btn-a w40" aria-label="A off">A</button><button class="btn-b w60">B</button>');
  const toggle = () => page.evaluate(() => {
    const a = document.querySelector(".btn-a")!;
    a.setAttribute("aria-label", "A on");
    a.classList.add("marked", "is-set");
  });
  expect(await failureOf(expectHoldsStill(page.locator("#c"), toggle, { message: "toggling A" }))).toBe("");
});

test("links, role=button, inputs, selects and sliders count as tap targets, not only <button>", async ({ page }) => {
  await render(page, [
    '<a href="#x" class="lnk w40">link</a>',
    '<span role="button" class="rb w40" style="display:inline-block;height:30px">rb</span>',
    '<input class="fld w60" aria-label="field">',
    '<select class="sel w60" aria-label="choice"><option>1</option></select>',
    '<div role="slider" class="sld w60" style="height:30px" aria-label="slide"></div>',
    '<input type="hidden" class="hid">',
  ].join(""));
  const shove = () => page.evaluate(() => document.querySelector(".lnk")!.insertAdjacentHTML("beforebegin", '<div class="spacer" style="width:25px"></div>'));
  const message = await failureOf(expectHoldsStill(page.locator("#c"), shove, { message: "shoving everything" }));
  for (const label of ["link", "rb", "field", "choice", "slide"]) expect(message, label).toContain(label);
  expect(message).not.toContain("hid");
});

test("a container with no tap target at all fails instead of passing vacuously", async ({ page }) => {
  await render(page, "<p>nothing to tap</p>");
  const message = await failureOf(expectHoldsStill(page.locator("#c"), async () => {}, { message: "an empty container" }));
  expect(message).toMatch(/buttons found in the container|tap targets found/);
});
