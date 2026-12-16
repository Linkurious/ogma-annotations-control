import { beforeAll, afterAll, beforeEach, expect, describe, it } from "vitest";
import { BrowserSession, captureScreenshotOnTestEnd } from "./utils";

// While an annotation is selected, its handler runs handle detection on every
// mousemove. It used to reset the hovered annotation (and the cursor) whenever
// the pointer wasn't over the selected one - right after
// InteractionController had set them for the annotation actually under the
// pointer - so no other annotation could show its hover state.
describe("Hovering while an annotation is selected", () => {
  const session = new BrowserSession();

  beforeAll(async () => {
    await session.start();
  });

  afterAll(async () => {
    await session.close();
  });

  beforeEach(async () => {
    captureScreenshotOnTestEnd(session, "hoverWhileSelected");
    await session.refresh();
    await session.page.evaluate(async () => {
      const ogma = createOgma({});
      await ogma.view.locateGraph();
      createEditor();
      await ogma.view.setZoom(1);
      await ogma.view.setCenter({ x: 0, y: 0 });
    });
  });

  for (const type of ["text", "box", "arrow", "polygon"] as const) {
    it(`shows the hover state of another annotation while a ${type} is selected`, async () => {
      const point = await session.page.evaluate((type) => {
        // The selected annotation sits left of the origin, the other text
        // right of it.
        const selected =
          type === "text"
            ? createText(-220, -40, 120, 80, "selected")
            : type === "box"
              ? createBox(-220, -40, 120, 80)
              : type === "arrow"
                ? createArrow(-220, 0, -100, 0)
                : createPolygon([
                    [
                      [-220, -40],
                      [-100, -40],
                      [-100, 40],
                      [-220, 40],
                      [-220, -40]
                    ]
                  ]);
        const other = createText(100, -40, 120, 80, "other");
        editor.add(selected);
        editor.add(other);
        editor.select(selected.id);
        return {
          selected: screenToPage({ x: -160, y: 0 }),
          other: screenToPage({ x: 160, y: 0 }),
          id: other.id
        };
      }, type);

      // Over the selected annotation first, then onto the other one.
      await session.page.mouse.move(point.selected.x, point.selected.y);
      await session.page.mouse.move(point.other.x, point.other.y, {
        steps: 5
      });
      // Let the shapes layer re-render the hover classes.
      await session.page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve))
      );

      const hover = await session.page.evaluate(() => ({
        hovered: (
          editor as unknown as {
            store: { getState: () => { hoveredFeature: unknown } };
          }
        ).store.getState().hoveredFeature,
        cursor: (ogma.getContainer()!.firstChild as HTMLElement).style.cursor,
        // Hovered before, so this checks the class isn't left behind.
        withHoverClass: Array.from(
          document.querySelectorAll(".annotation-hovered"),
          (el) => el.getAttribute("data-annotation")
        )
      }));
      expect(hover.hovered).toBe(point.id);
      expect(hover.cursor).toBe("pointer");
      expect(hover.withHoverClass).toEqual([String(point.id)]);
    }, 10000);
  }
});
