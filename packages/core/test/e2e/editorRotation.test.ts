import { beforeAll, afterAll, beforeEach, expect, describe, it } from "vitest";
import { BrowserSession, captureScreenshotOnTestEnd } from "./utils";

// Text boxes are drawn screen-aligned (upright) whatever the view angle, so
// the edit overlay must be too - Ogma rotates overlays with the graph, around
// their top-left corner, which used to leave the editor tilted and off-center.
describe("Text editor on a rotated view", () => {
  const session = new BrowserSession();

  beforeAll(async () => {
    await session.start();
  });

  afterAll(async () => {
    await session.close();
  });

  beforeEach(async () => {
    captureScreenshotOnTestEnd(session, "editorRotation");
    await session.refresh();
    await session.page.evaluate(async () => {
      const ogma = createOgma({});
      await ogma.view.locateGraph();
      createEditor();
    });
  });

  async function startEditing(angle: number, zoom: number, fixedSize: boolean) {
    const point = await session.page.evaluate(
      async ({ angle, zoom, fixedSize }) => {
        await ogma.view.setZoom(zoom);
        await ogma.view.setAngle(angle);
        const text = createText(-100, -50, 200, 100, "rotated", {
          ...demoStyles.text,
          fixedSize
        });
        editor.add(text);
        editor.select([text.id]);
        return screenToPage({ x: 0, y: 0 });
      },
      { angle, zoom, fixedSize }
    );
    await session.page.mouse.click(point.x, point.y);
    expect(await session.page.locator("textarea").count()).toBe(1);
  }

  // Screen bounding boxes of the editor and of the rendered text box: equal
  // only if the editor is upright and centered on the box.
  async function getRects() {
    return session.page.evaluate(() => {
      const rect = (selector: string) => {
        const b = document.querySelector(selector)!.getBoundingClientRect();
        return [b.x, b.y, b.width, b.height];
      };
      return {
        editor: rect(".ogma-annotation-text-editor"),
        box: rect(".annotation-text rect")
      };
    });
  }

  function expectSameRect(a: number[], b: number[]) {
    a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 0));
  }

  for (const fixedSize of [false, true]) {
    it(`covers the text box (fixedSize: ${fixedSize})`, async () => {
      await startEditing(Math.PI / 6, 1.5, fixedSize);
      const { editor, box } = await getRects();
      expectSameRect(editor, box);
    }, 10000);

    it(`follows the view when it rotates while editing (fixedSize: ${fixedSize})`, async () => {
      await startEditing(0, 1, fixedSize);
      await session.page.evaluate(async () => {
        await ogma.view.setAngle(-2);
        await ogma.view.setZoom(0.7);
      });
      const { editor, box } = await getRects();
      expectSameRect(editor, box);
    }, 10000);
  }
});
