import { beforeAll, afterAll, beforeEach, expect, describe, it } from "vitest";
import { BrowserSession, captureScreenshotOnTestEnd } from "./utils";

// A click on an unselected text only selects it; editing takes a further
// click. The press that selects it used to also reach TextHandler as a
// click on an already-selected text - through the same gesture's `click`,
// or through onDragEnd when a pixel of pointer jitter started a "drag"
// shorter than one graph unit (so mostly when zoomed in).
describe("Clicking a text annotation", () => {
  const session = new BrowserSession();

  beforeAll(async () => {
    await session.start();
  });

  afterAll(async () => {
    await session.close();
  });

  beforeEach(async () => {
    captureScreenshotOnTestEnd(session, "textClickToEdit");
    await session.refresh();
    await session.page.evaluate(async () => {
      const ogma = createOgma({});
      await ogma.view.locateGraph();
      createEditor();
    });
  });

  async function addText(zoom: number) {
    return session.page.evaluate(async (zoom) => {
      await ogma.view.setZoom(zoom);
      await ogma.view.setCenter({ x: 0, y: 0 });
      editor.add(createText(-100, -50, 200, 100, "hello"));
      return screenToPage({ x: 0, y: 0 });
    }, zoom);
  }

  async function click(point: { x: number; y: number }, jitter: number) {
    await session.page.mouse.move(point.x, point.y);
    await session.page.mouse.down();
    if (jitter) {
      await session.page.mouse.move(point.x + jitter, point.y + jitter, {
        steps: 2
      });
    }
    await session.page.mouse.up();
    // Clear of the click-suppression window a drag end sets (see
    // InteractionController.suppressClicksTemporarily).
    await session.page.waitForTimeout(150);
  }

  const state = () =>
    session.page.evaluate(() => ({
      selected: editor.getSelectedAnnotations().features.length,
      editing: !!document.querySelector("textarea")
    }));

  for (const jitter of [0, 1, 2]) {
    it(`selects on the first click and edits on the second (jitter: ${jitter}px)`, async () => {
      const point = await addText(3);

      await click(point, jitter);
      expect(await state()).toEqual({ selected: 1, editing: false });

      await click(point, jitter);
      expect(await state()).toEqual({ selected: 1, editing: true });
    }, 10000);
  }
});
